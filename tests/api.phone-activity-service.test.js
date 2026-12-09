'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('./fixtures/phone-activity-request');
const createPhoneActivityRouter = require('../lib/api/phone-activity');
const { createPhoneActivity } = require('../lib/server/phone-activity');
const { buildTimeline } = require('../lib/server/phone-activity/timeline');
const summarize = require('../lib/server/phone-activity/summary');

const START = 1800000000000;
const SESSION = '00000000-0000-4000-8000-000000000001';
const NEW_SESSION = '00000000-0000-4000-8000-000000000002';

function activity(start, options = {}) {
  const { phone = 'old', id = SESSION, seq = 1, age = 2000,
    sessionReason = 'observation_start', status = 'available',
    rms = 0.03, magnitude = 9.81, still = false, nativeKind } = options;
  const end = start + 20000;
  const reportedAt = end + age;
  const telemetry = {
    schemaVersion: 4, algorithmVersion: 'phone-motion-features-v4',
    method: status === 'disabled' ? 'none' : 'signal_features',
    source: 'aaps-phone', sessionId: id, sessionSequence: seq,
    sessionReason, status, reportIntervalMs: 20000, reportedAt
  };
  if (status !== 'disabled') {
    const slots = Array.from({ length: 4 }, (_, i) => {
      const from = start + i * 5000;
      const to = from + 5000;
      const measuredAt = to - 40;
      const accel = {
        sampleCount: 125, firstAt: from, lastAt: measuredAt, spanMs: 4960,
        maxGapMs: 40, targetHz: 25, occupiedBins: 125, coverageRatio: 1,
        features: {
          centeredRmsMps2: Array.isArray(rms) ? rms[i] : rms,
          magnitudeMeanMps2: magnitude,
          magnitudeVarianceMps4: 0.001, magnitudeMadMps2: 0.01,
          periodicity: null
        }
      };
      const available = status === 'available';
      const kind = Array.isArray(nativeKind) ? nativeKind[i] :
        nativeKind ?? (still ? 'still' : undefined);
      const native = available && kind ? [{
        measuredAt, source: 'update',
        candidates: [{
          kind, type: { vehicle: 0, bicycle: 1, on_foot: 2, still: 3, walk: 7,
            run: 8 }[kind], score: 95
        }]
      }] : [];
      return {
        start: from, end: to, quality: available ? 'complete' : 'missing',
        accelerometer: available ? accel : null, steps: null,
        native, nativeDroppedCount: 0,
        ...(available ? { measuredAt } : {})
      };
    });
    Object.assign(telemetry, {
      windowStart: start, windowEnd: end, samplePeriodMs: 5000, windowMs: 20000,
      lateNativeDroppedCount: 0, lateRawDroppedCount: 0,
      lateStepsDroppedCount: 0,
      slots, current: { ...slots.at(-1), maxAgeMs: 30000 }
    });
  }
  return {
    _id: `motion:${phone}:${start}:${id}`, device: `aaps-activity://${phone}`,
    date: reportedAt, srvCreated: reportedAt, srvModified: reportedAt,
    aapsActivity: telemetry
  };
}

function location(at, phone, latitude, options = {}) {
  const reportedAt = at + 1000;
  return {
    _id: `gps:${phone}:${at}`, device: `aaps-location://${phone}`,
    date: reportedAt, srvCreated: reportedAt, srvModified: reportedAt,
    aapsLocation: {
      schemaVersion: 2, source: 'aaps-phone', status: 'available',
      reportIntervalMs: 20000, maxAgeMs: 120000, reportedAt, measuredAt: at,
      latitude, longitude: 0, accuracyM: 15, altitudeM: 15,
      ...options
    }
  };
}

function fixture(rows, now) {
  const queries = [];
  const state = { now, rows };
  const collection = {
    find(filter, options) {
      queries.push({ filter, options });
      state.onFind?.(filter);
      let limit;
      let descendingDate;
      return {
        limit(count) { limit = count; return this; },
        sort(order) { descendingDate = order.date === -1; return this; },
        async toArray() {
          if (state.error) throw state.error;
          const matching = state.rows.filter((row) => row.isValid !== false &&
            row.date >= filter.date.$gte && row.date <= filter.date.$lte &&
            filter.device.test(row.device) &&
            (!filter['aapsActivity.status'] ||
              row.aapsActivity?.status === filter['aapsActivity.status']) &&
            (!filter['aapsLocation.status'] ||
              row.aapsLocation?.status === filter['aapsLocation.status']) &&
            (!filter._id || filter._id.$in.includes(row._id)));
          if (descendingDate) matching.sort((a, b) => b.date - a.date);
          return matching.slice(0, limit).map((row) => {
            const projected = { _id: row._id };
            for (const key of Object.keys(options.projection)) {
              if (Object.hasOwn(row, key)) projected[key] = row[key];
            }
            return projected;
          });
        }
      };
    }
  };
  return { state, queries,
    api: createPhoneActivity(() => collection, () => state.now) };
}

describe('Phone activity from devicestatus', () => {
  it('serves a single current RMS observation and its five history bins',
    async () => {
      const report = activity(START, { rms: [0, 0, 0, 0], nativeKind: 'walk' });
      const { api, state } = fixture([report], START + 23000);
      const initial = await api.currentSignal();
      const measuredAt = START + 19960;
      assert.equal(initial.serverTime, state.now);
      assert.equal(initial.measuredAt, measuredAt);
      const edges = Array.from({ length: 6 },
        (_, index) => measuredAt - (5 - index) * 36000);
      assert.deepEqual(initial.bins, (await api.signal(edges, true)).bins);
      assert.equal(initial.bins.at(-1).meanRmsMps2, 0);
      assert.equal(initial.bins.at(-1).measuredMs, 19960);
      const modified = structuredClone(report);
      modified._id += ':conflict';
      modified.aapsActivity.slots.at(-1).accelerometer.features
        .centeredRmsMps2 = 2;
      state.rows.push(modified);
      state.now += 5000;
      assert.equal((await api.currentSignal()).measuredAt, START + 14960);
      state.now = START + 74960;
      assert.deepEqual(await api.currentSignal(), {
        schemaVersion: 1, unit: 'm/s²', serverTime: state.now,
        measuredAt: null, bins: []
      });
    });

  it('clears current RMS when sharing is disabled across a history page',
    async () => {
      const pageWidth = 3 * 3600000;
      const page = START - START % pageWidth;
      const { api, state } = fixture([activity(page - 40000)], page + 1000);
      assert.equal((await api.currentSignal()).measuredAt, page - 20040);
      state.rows.push(activity(page - 20000, { status: 'disabled' }));
      state.now = page + 6000;
      assert.deepEqual((await api.currentSignal()).bins, []);
    });

  it('serves the same measured RMS over HTTP during walking and transport',
    async () => {
      for (const kind of ['walk', 'vehicle']) {
        const rows = [0, 20000, 40000, 60000].map((time) =>
          activity(START + time, { nativeKind: kind, rms: 0.75 }));
        if (kind === 'vehicle') {
          rows.push(location(START + 59000, 'gps', 0, { speedMps: 12 }),
            location(START + 78000, 'gps', 0.001, { speedMps: 12 }));
        }
        const { api } = fixture(rows, START + 83000);
        const app = express();
        app.use(createPhoneActivityRouter({
          phoneActivity: api,
          authorization: {
            resolveWithRequest(req, done) { done(null, { defaults: false }); },
            checkMultiple(permission) {
              return permission === 'api:devicestatus:read';
            }
          }
        }));
        const range = 'from=' + (START + 75000) + '&to=' + (START + 80000);
        const history = await request(app, '/history?movement=1&' + range);
        assert.equal(history.status, 200);
        assert.equal(JSON.parse(history.body).slots[0].kind, kind);
        assert.ok(!Object.hasOwn(JSON.parse(history.body).slots[0], 'signal'));
        const signal = await request(app, '/signal?' + range);
        assert.equal(signal.status, 200);
        assert.deepEqual(JSON.parse(signal.body).slots, [{
          start: START + 75000, end: START + 80000,
          measuredAt: START + 79960, rmsMps2: 0.75, sampleCoverage: 1
        }]);
      }
    });

  it('plots only valid unique RMS slots at the original accelerometer time',
    async () => {
      const report = activity(START,
        { rms: [0, 0.5, 1, 2], nativeKind: 'still' });
      const [zero, partial, lowCoverage] = report.aapsActivity.slots;
      // An Android event after the last accelerometer sample changes only the
      // slot timestamp, and a strong measurement may disagree with STILL.
      zero.native[0].measuredAt = zero.measuredAt = zero.end - 1;
      partial.quality = 'partial';
      Object.assign(partial.accelerometer, {
        sampleCount: 80, occupiedBins: 80, coverageRatio: 80 / 125,
        maxGapMs: 100, features: null
      });
      Object.assign(lowCoverage.accelerometer, {
        sampleCount: 90, occupiedBins: 90, coverageRatio: 90 / 125, maxGapMs: 80
      });
      const copy = structuredClone(report);
      copy._id += ':retry';
      const conflicting = structuredClone(report);
      conflicting._id += ':conflict';
      conflicting.aapsActivity.slots[3].accelerometer.features.centeredRmsMps2 =
        3;
      const unavailable = activity(START + 20000, { status: 'unavailable' });
      const { api } = fixture([report, copy, conflicting, unavailable],
        START + 45000);
      const end = START + 45000;
      const detailed = await api.signal([START, end], false);
      assert.deepEqual(detailed, {
        schemaVersion: 1, unit: 'm/s²', coverage: { from: START, to: end },
        from: START, to: end,
        slots: [
          { start: START, end: START + 5000, measuredAt: START + 4960,
            rmsMps2: 0, sampleCoverage: 1 },
          { start: START + 10000, end: START + 15000,
            measuredAt: START + 14960, rmsMps2: 1, sampleCoverage: 90 / 125 }
        ],
        gaps: [
          { from: START + 5000, to: START + 10000 },
          { from: START + 15000, to: end }
        ]
      });
      const partialBin = (await api.signal([START, end], true)).bins[0];
      assert.equal(partialBin.measuredMs, 10000);
      assert.equal(partialBin.missingMs, 35000);
      assert.equal(partialBin.meanRmsMps2, 0.5);
      assert.equal(partialBin.maxRmsMps2, 1);
    });

  it('weighs RMS by time and clips uneven edges at the history horizon',
    async () => {
      const hour = 3600000;
      const page = START - START % (3 * hour);
      const now = page + 48 * hour - 7500;
      const { api } = fixture([
        activity(page - 20000, { rms: [1, 1, 2, 2] }),
        activity(page, { rms: [6, 6, 6, 6] })
      ], now);
      const edges = [page - 11000, page - 3000, page + 3000, page + 13000,
        page + 24000, page + 30000];
      const { coverage, bins } = await api.signal(edges, true);
      assert.deepEqual(coverage, { from: page - 7500, to: edges.at(-1) });
      assert.deepEqual(bins.map(({ meanRmsMps2, maxRmsMps2, measuredMs,
        missingMs }) => [meanRmsMps2, maxRmsMps2, measuredMs, missingMs]), [
        [2, 2, 4500, 3500], [4, 6, 6000, 0], [6, 6, 10000, 0],
        [6, 6, 7000, 4000], [null, null, 0, 6000]
      ]);
      assert.deepEqual(await api.signal([now + 5000, now + 10000], false), {
        schemaVersion: 1, unit: 'm/s²', coverage: null,
        from: now + 5000, to: now + 10000, slots: [], gaps: []
      });
    });

  it('withdraws cached signal after disable and resumes at the next full slot',
    async () => {
      const hour = 3600000;
      const restart = START + 8 * hour;
      const { api, state } = fixture([activity(START)], restart);
      assert.equal((await api.signal([START, START + 20000], false))
        .slots.length, 4);
      // The disable is in the past relative to the new report but leaves
      // the first slot of the restarted session straddling the fence.
      state.rows.push(activity(restart - 18000,
        { status: 'disabled', age: 1000 }),
      activity(restart, { id: NEW_SESSION, seq: 2, rms: 7 }));
      state.now = restart + 23000;
      const { slots, gaps } = await api.signal([START, START + 20000], false);
      assert.deepEqual(slots, []);
      assert.deepEqual(gaps, [{ from: START, to: START + 20000 }]);
      const { bins } = await api.signal([START, restart + 20000], true);
      assert.equal(bins[0].measuredMs, 15000);
      assert.equal(bins[0].meanRmsMps2, 7);
    });

  it('keeps the aggregated mean finite for finite raw features', async () => {
    const { api } = fixture([activity(START, {
      rms: [0, Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE]
    })], START + 23000);
    const { bins } = await api.signal([START, START + 20000], true);
    assert.ok(Number.isFinite(bins[0].meanRmsMps2));
    assert.equal(bins[0].maxRmsMps2, Number.MAX_VALUE);
  });

  it('keeps a fresh receipt without assigning an unresolved movement kind',
    async () => {
      const report = activity(START, { rms: [0.03, 0.03, 0.03, 8] });
      const { api, state } = fixture([report], START + 23000);
      const standard = await api.current('movement');
      const detailed = await api.current('breakdown');
      assert.equal(standard.status, 'unknown');
      assert.equal(standard.current.kind, 'unknown');
      assert.deepEqual(detailed, { ...standard,
        current: { ...standard.current, kind: null } });

      const end = START + 20000;
      const history = await api.history(START, end, 'breakdown');
      assert.deepEqual(history.slots.map(({ kind }) => kind),
        ['stationary', 'stationary', 'stationary', null]);
      assert.deepEqual(history.slots.at(-1), {
        start: START + 15000, end, measuredAt: end - 40,
        kind: null, activity: 'unknown', reason: 'unresolved_motion'
      });
      const { bins } = await api.summary([START, end], undefined, 'breakdown');
      assert.deepEqual(bins[0], { start: START, end, kind: 'stationary',
        missingMs: 0, unknownMs: 5000, kindMs: { stationary: 15000 },
        movementMs: { low: 0, moderate: 0, high: 0 } });
      const original = await api.summary([START, end], undefined, 'movement');
      assert.equal(Object.hasOwn(original.bins[0], 'kindMs'), false);

      state.now = report.srvCreated + 180000;
      const stale = await api.current('breakdown');
      assert.equal(stale.status, 'stale');
      assert.equal(stale.current, null);
    });

  it('uses the same movement bands for observed state and history',
    async () => {
      for (const [rms, kind, level] of [
        [0.45, 'motion_low', 'low'], [2.5, 'motion_moderate', 'moderate'],
        [8, 'motion_high', 'high']
      ]) {
        const { api } = fixture([activity(START, { rms })], START + 23000);
        const { current } = await api.current('movement');
        const { slots } = await api.history(START, START + 20000, 'movement');
        assert.equal(current.kind, kind);
        assert.equal(current.reason, 'device_motion_band');
        assert.deepEqual(slots.map(({ kind }) => kind),
          ['unknown', 'unknown', 'unknown', kind]);
        const summary = await api.summary([START, START + 20000],
          undefined, 'movement');
        assert.equal(summary.bins[0].movementMs[level], 5000);
        assert.equal(summary.bins[0].unknownMs, 15000);
      }
    });

  it('requires measured bouts and a pause for variable walking and running',
    async () => {
      for (const family of ['walk', 'run']) {
        const { api } = fixture([
          activity(START, { nativeKind: [family, family, undefined, undefined],
            rms: [1, 1, 0.03, 0.03] }),
          activity(START + 20000, { nativeKind: family, rms: 1 })
        ], START + 43000);
        const { slots } = await api.history(START, START + 40000, 'movement');
        assert.equal(slots[1].kind, family);
        assert.equal(slots[2].kind, 'stationary');
        assert.equal(slots.at(-1).kind, family + '_irregular');
        assert.equal((await api.current('movement')).current.kind,
          family + '_irregular');
      }
    });

  it('reports quiet device movement without implying a posture',
    async () => {
      const rows = Array.from({ length: 6 }, (_, i) =>
        activity(START + i * 20000, { still: true }));
      const { api } = fixture(rows, START + 123000);
      const { slots } = await api.history(START, START + 120000, 'movement');
      assert.equal(slots[0].kind, 'stationary');
      assert.equal(slots.at(-1).kind, 'phone_resting');
    });

  it('distinguishes bike and vehicle only with independent recent GPS',
    async () => {
      for (const [mode, speed] of [['bicycle', 4], ['vehicle', 12]]) {
        const rows = [0, 20000, 40000, 60000].map((time) =>
          activity(START + time, { nativeKind: mode, rms: 0.6 }));
        const fixes = [59000, 78000].map((time, i) =>
          location(START + time, 'gps', i * 0.001, { speedMps: speed }));
        for (const [data, expected] of [
          [rows, 'unknown'], [rows.concat(fixes), mode],
          [rows.concat(location(START + 1000, 'gps', 0, { speedMps: speed })),
            'unknown']
        ]) {
          const { api } = fixture(data, START + 83000);
          assert.equal((await api.current('movement')).current.kind, expected);
          const { slots } = await api.history(START, START + 80000, 'movement');
          assert.equal(slots.at(-1).kind, expected);
        }
      }
    });

  it('disconnects only after three minutes from the first valid receipt',
    async () => {
      const report = activity(START, { rms: 8 });
      const { api, state } = fixture([report], START + 23000);
      const observed = await api.current('movement');
      assert.equal(observed.schemaVersion, 2);
      assert.equal(observed.current.measuredAt, START + 19960);
      assert.equal(observed.current.receivedAt, report.srvCreated);
      assert.ok(!Object.hasOwn(observed.current, 'validUntil'));

      state.now = report.srvCreated + 130000;
      state.rows.push({ ...report, _id: 'duplicate', srvCreated: state.now,
        srvModified: state.now });
      assert.deepEqual((await api.current('movement')).current,
        observed.current);
      state.now = report.srvCreated + 179999;
      assert.equal((await api.current('movement')).current.kind, 'motion_high');
      state.now++;
      assert.equal((await api.current('movement')).status, 'stale');
      assert.equal((await api.current('movement')).current, null);
      const reloaded = fixture(state.rows, state.now);
      assert.equal((await reloaded.api.current('movement')).status, 'stale');
    });

  it('decays continued walking without renewing its supporting observation',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const weak = activity(START + 20000, { rms: 0.15 });
      const { api, state } = fixture([walk, weak], START + 43000);
      const { status, current } = await api.current('movement');
      assert.equal(status, 'available');
      assert.equal(current.kind, 'walk');
      assert.equal(current.measuredAt, START + 39960);
      assert.equal(current.receivedAt, weak.srvCreated);
      assert.equal(current.inference.method, 'continuity');
      assert.equal(current.inference.evidenceAt, START + 19960);
      assert.ok(current.inference.weight > 0.76 &&
        current.inference.weight < 0.77);
      assert.deepEqual(await api.current('breakdown'),
        await api.current('movement'));
      const history = await api.history(START, START + 40000, 'movement');
      assert.equal(history.slots.at(-1).kind, 'unknown');

      state.rows.push({ ...weak, _id: 'weak-copy',
        srvCreated: START + 48000, srvModified: START + 48000 });
      state.now = START + 50000;
      const lower = (await api.current('movement')).current;
      assert.equal(lower.inference.evidenceAt, current.inference.evidenceAt);
      assert.equal(lower.receivedAt, current.receivedAt);
      assert.ok(lower.inference.weight < current.inference.weight);
      state.now = current.inference.evidenceAt + 60_000;
      const continued = (await api.current('movement')).current;
      assert.equal(continued.kind, 'walk');
      assert.equal(continued.receivedAt, current.receivedAt);
      assert.ok(continued.inference.weight < lower.inference.weight);

      state.now = current.inference.evidenceAt + 90_001;
      const aged = await api.current('movement');
      assert.equal(aged.status, 'unknown');
      assert.equal(aged.current.inference, undefined);
      assert.deepEqual(await api.current('breakdown'), {
        ...aged, current: { ...aged.current, kind: null }
      });
    });

  it('tolerates one STILL conflict and decays from the direct measurement',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const conflict = activity(START + 20000, {
        rms: [0.15, 0.15, 0.15, 0.9],
        nativeKind: [undefined, undefined, undefined, 'still']
      });
      const { api, state } = fixture([walk, conflict], START + 43000);
      const first = (await api.current('breakdown')).current;
      assert.equal(first.kind, 'walk');
      assert.equal(first.measuredAt, START + 39960);
      assert.equal(first.receivedAt, conflict.srvCreated);
      assert.equal(first.inference.evidenceAt, START + 19960);

      const history = await api.history(START, START + 40000, 'breakdown');
      assert.equal(history.slots.at(-1).kind, null);
      assert.equal(history.slots.at(-1).reason, 'conflict');
      assert.equal(history.slots.at(-1).inference, undefined);

      state.now = first.inference.evidenceAt + 90_000;
      const atThreshold = (await api.current('breakdown')).current;
      assert.equal(atThreshold.kind, 'walk');
      assert.equal(atThreshold.inference.weight, 0.35);
      state.now++;
      const expired = await api.current('breakdown');
      assert.equal(expired.status, 'unknown');
      assert.equal(expired.current.kind, null);
      assert.equal(expired.current.measuredAt, first.measuredAt);
      assert.equal(expired.current.receivedAt, first.receivedAt);
      assert.equal(expired.current.inference, undefined);
    });

  it('keeps the connection for real measurements after repeated conflicts',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const conflicts = Array.from({ length: 12 }, (_, index) =>
        activity(START + (index + 1) * 20000, {
          rms: 0.9, nativeKind: 'still'
        }));
      const { api, state } = fixture([walk, conflicts[0]], START + 43000);
      const early = await api.current('breakdown');
      assert.equal(early.current.kind, null);
      assert.equal(early.current.inference, undefined);
      state.rows.push(...conflicts.slice(1));
      state.now = START + 263000;
      const recent = await api.current('breakdown');
      assert.equal(recent.status, 'unknown');
      assert.equal(recent.current.kind, null);
      assert.equal(recent.current.receivedAt, conflicts.at(-1).srvCreated);
    });

  it('carries across a missing packet until the original support expires',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const weak = activity(START + 80000, { rms: 0.15 });
      const { api, state } = fixture([walk, weak], START + 103000);
      const current = (await api.current('breakdown')).current;
      assert.equal(current.kind, 'walk');
      assert.equal(current.inference.evidenceAt, START + 19960);
      assert.equal(current.receivedAt, weak.srvCreated);
      const history = await api.history(START, START + 100000, 'breakdown');
      assert.deepEqual(history.gaps, [
        { from: START + 20000, to: START + 80000 }
      ]);
      assert.equal(history.slots.at(-1).kind, null);
      state.now = current.inference.evidenceAt + 90_001;
      assert.equal((await api.current('breakdown')).current.kind, null);
    });

  it('retains the old receipt through an explicit gap across UTC pages',
    async () => {
      const page = 3 * 60 * 60 * 1000;
      const boundary = Math.ceil(START / page) * page;
      const walk = activity(boundary - 20000, { rms: 1, nativeKind: 'walk' });
      const gap = activity(boundary, { status: 'unavailable' });
      const { api, state } = fixture([walk, gap], boundary + 23000);
      const current = (await api.current('breakdown')).current;
      assert.equal(current.kind, 'walk');
      assert.equal(current.measuredAt, boundary - 40);
      assert.equal(current.receivedAt, walk.srvCreated);
      assert.equal(current.inference.method, 'continuity');
      const history = await api.history(boundary, boundary + 20000, 'breakdown');
      assert.ok(history.slots.every(({ kind, reason, inference }) =>
        kind === null && reason === 'missing' && inference === undefined));
      state.now = current.inference.evidenceAt + 90_001;
      const expiredClass = await api.current('breakdown');
      assert.equal(expiredClass.current.kind, null);
      assert.equal(expiredClass.current.receivedAt, walk.srvCreated);
      state.now = walk.srvCreated + 180000;
      assert.equal((await api.current('breakdown')).status, 'stale');
    });

  it('rejects contradictory copies of a slot as activity or a new receipt',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const rows = [walk, activity(START + 20000, { rms: 0.15 }),
        activity(START + 20000, { rms: 0.9, nativeKind: 'still' })];
      rows[2]._id += ':conflict';
      rows[2].srvCreated += 5000;
      rows[2].srvModified = rows[2].srvCreated;
      const { api } = fixture(rows, START + 49000);
      const { current } = await api.current('breakdown');
      assert.equal(current.kind, null);
      assert.equal(current.reason, 'conflict');
      assert.equal(current.measuredAt, START + 19960);
      assert.equal(current.receivedAt, walk.srvCreated);
    });

  it('revokes continued activity on GPS replacement without a speed cue',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const weak = activity(START + 20000, { rms: 0.15 });
      const fix = location(START + 10000, 'gps', 0, { speedMps: 0 });
      const { api, state } = fixture([walk, weak, fix], START + 43000);
      assert.equal((await api.current('breakdown')).current.kind, 'walk');
      state.rows.push(location(START + 45000, 'replacement', 0,
        { speedMps: 0 }));
      state.now = START + 49000;
      const { current } = await api.current('breakdown');
      assert.equal(current.kind, null);
      assert.equal(current.receivedAt, weak.srvCreated);
    });

  it('bridges observed ambiguity between matching gait observations',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const weak = activity(START + 20000, {
        rms: [0.15, 0.15, 1, 1],
        nativeKind: ['on_foot', 'on_foot', 'walk', 'walk']
      });
      const { api } = fixture([walk, weak], START + 43000);
      const from = START + 20000;
      const to = START + 40000;
      const history = await api.history(from, to, 'movement');
      assert.deepEqual(history.slots.map(({ kind }) => kind),
        ['walk', 'walk', 'walk', 'walk']);
      for (const slot of history.slots.slice(0, 3)) {
        assert.deepEqual(slot.inference, {
          method: 'fixed_lag', evidenceAt: START + 19960,
          confirmedAt: START + 39960
        });
      }
      assert.equal(history.slots.at(-1).inference, undefined);
      assert.deepEqual(await api.history(from, to, 'breakdown'), history);
      const summary = await api.summary([from, to], undefined, 'movement');
      assert.equal(summary.bins[0].kind, 'walk');
      const detailed = await api.summary([from, to], undefined, 'breakdown');
      assert.deepEqual(detailed.bins, [
        { ...summary.bins[0], kindMs: { walk: 20000 } }
      ]);
      const old = await api.history(from, to);
      assert.ok(old.slots.every((slot) => slot.inference === undefined));
    });

  it('revises a historical gait bridge when conflicting GPS arrives late',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const weak = activity(START + 20000, {
        rms: [0.15, 0.15, 1, 1],
        nativeKind: ['on_foot', 'on_foot', 'walk', 'walk']
      });
      const { api, state } = fixture([walk, weak], START + 43000);
      const from = START + 20000;
      const to = START + 40000;
      const first = await api.history(from, to, 'movement');
      assert.equal(first.slots[1].inference?.method, 'fixed_lag');
      const late = location(START + 27000, 'gps', 0, { speedMps: 12 });
      late.srvCreated = START + 47000;
      state.rows.push(late);
      state.now = START + 49000;
      const revised = await api.history(from, to, 'movement');
      assert.equal(revised.slots[1].kind, 'unknown');
      assert.ok(revised.slots.every((slot) => slot.inference === undefined));
      const detailed = await api.history(from, to, 'breakdown');
      assert.equal(detailed.slots[1].kind, null);
      assert.equal(detailed.slots[1].measuredAt, revised.slots[1].measuredAt);
      assert.ok(detailed.slots.every((slot) => slot.inference === undefined));
    });

  it('switches on a fresh stop and leaves the transition unfilled',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const stop = activity(START + 20000,
        { rms: [0.15, 0.15, 0.03, 0.03] });
      const { api } = fixture([walk, stop], START + 43000);
      assert.equal((await api.current('movement')).current.kind, 'stationary');
      const history = await api.history(START + 20000, START + 40000,
        'movement');
      assert.deepEqual(history.slots.map(({ kind }) => kind),
        ['unknown', 'unknown', 'stationary', 'stationary']);
    });

  it('leaves missing and incompatible observed slots out of smoothing',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      for (const missing of [false, true]) {
        const next = activity(START + 20000, {
          rms: [0.15, 0.15, 1, 1],
          nativeKind: ['on_foot', 'on_foot', 'walk', 'walk']
        });
        const [boundary] = next.aapsActivity.slots;
        if (missing) {
          boundary.quality = 'missing';
          boundary.accelerometer = null;
          boundary.native = [];
          delete boundary.measuredAt;
        } else {
          boundary.native[0].candidates = [{ kind: 'vehicle', type: 0,
            score: 95 }];
        }
        const { api } = fixture([walk, next], START + 43000);
        const { slots } = await api.history(START + 20000, START + 40000,
          'movement');
        assert.equal(slots[0].kind, 'unknown');
        assert.equal(slots[1].kind, 'unknown');
        assert.ok(slots.every((slot) => slot.inference === undefined));
      }
    });

  it('withdraws carried gait when a new GPS fix follows the anchor',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const weak = activity(START + 20000, { rms: 0.15 });
      const { api, state } = fixture([walk, weak], START + 43000);
      assert.equal((await api.current('movement')).current.kind, 'walk');
      state.rows.push(location(START + 44000, 'gps', 0, { speedMps: 12 }));
      state.now = START + 49000;
      const { current } = await api.current('movement');
      assert.equal(current.kind, 'unknown');
      assert.equal(current.measuredAt, START + 39960);
    });

  it('does not resume gait after a later coarse GPS fix obscures travel',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const weak = activity(START + 20000, { rms: 0.15 });
      const { api, state } = fixture([walk, weak], START + 43000);
      assert.equal((await api.current('movement')).current.kind, 'walk');
      state.rows.push(location(START + 44000, 'gps', 0, { speedMps: 12 }));
      state.now = START + 49000;
      assert.equal((await api.current('movement')).current.kind, 'unknown');
      state.rows.push(location(START + 52000, 'gps', 0,
        { speedMps: 0, accuracyM: 100 }));
      state.now = START + 54000;
      assert.equal((await api.current('movement')).current.kind, 'unknown');
      const restarted = fixture(state.rows, state.now).api;
      assert.equal((await restarted.current('movement')).current.kind,
        'unknown');
    });

  it('withholds carried walking after an incompatible movement burst',
    async () => {
      const walk = activity(START, { rms: 1, nativeKind: 'walk' });
      const burst = activity(START + 20000, { rms: [0.15, 0.15, 0.15, 8] });
      const { api } = fixture([walk, burst], START + 43000);
      const { current } = await api.current('movement');
      assert.equal(current.kind, 'unknown');
      assert.equal(current.inference, undefined);
    });

  it('keeps a confirmed stop until the contradicted vehicle slot expires',
    async () => {
      const rows = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { rms: 0.6, nativeKind: 'vehicle' }));
      const fixes = [37000, 59000].map((offset, i) =>
        location(START + offset, 'gps', i * 0.001, { speedMps: 13 }));
      const { api, state } = fixture(rows.concat(fixes), START + 63000);
      const first = (await api.current('movement')).current;
      assert.equal(first.kind, 'vehicle');
      state.rows.push(location(START + 62000, 'gps', 0.001, { speedMps: 0.1 }));
      state.now = START + 68000;
      assert.equal((await api.current('movement')).current.kind, 'vehicle');
      state.rows.push(location(START + 73000, 'gps', 0.001, { speedMps: 0.1 }));
      state.now = START + 76000;
      assert.equal((await api.current('movement')).current.kind, 'unknown');
      const detailed = await api.current('breakdown');
      assert.equal(detailed.status, 'unknown');
      assert.equal(detailed.current.kind, null);
      assert.equal(detailed.current.receivedAt, first.receivedAt);
      state.now = first.receivedAt + 175000;
      const after = await api.current('movement');
      assert.equal(after.current.kind, 'unknown');
      assert.equal(after.current.measuredAt, first.measuredAt);
      state.now = first.receivedAt + 180000;
      assert.equal((await api.current('movement')).status, 'stale');
    });

  it('withdraws directly classified travel when the GPS source changes',
    async () => {
      const rows = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { rms: 0.6, nativeKind: 'vehicle' }));
      const fixes = [37000, 59000].map((offset, i) =>
        location(START + offset, 'gps', i * 0.001, { speedMps: 13 }));
      const { api, state } = fixture(rows.concat(fixes), START + 63000);
      assert.equal((await api.current('movement')).current.kind, 'vehicle');
      state.rows.push(location(START + 65000, 'replacement', 40,
        { speedMps: 0.1 }));
      state.now = START + 69000;
      assert.equal((await api.current('movement')).current.kind, 'unknown');
    });

  it('keeps the measured vehicle slot when its inputs age after classification',
    async () => {
      const reports = [0, 20000, 40000, 60000].map((offset) =>
        activity(START + offset, { rms: 0.6, nativeKind: 'vehicle' }));
      const early = location(START + 19000, 'gps', 0, { speedMps: 13 });
      const gps = fixture(reports.concat(early), START + 83000);
      const first = (await gps.api.current('movement')).current;
      assert.equal(first.kind, 'vehicle');
      gps.state.now = START + 95000;
      assert.deepEqual((await gps.api.current('movement')).current, first);

      const recent = location(START + 79000, 'gps', 0, { speedMps: 13 });
      const native = fixture(reports.concat(recent), START + 83000);
      const original = (await native.api.current('movement')).current;
      assert.equal(original.kind, 'vehicle');
      native.state.now = START + 110000;
      assert.deepEqual((await native.api.current('movement')).current,
        original);
      native.state.now = original.receivedAt + 180000;
      const expired = await native.api.current('movement');
      assert.equal(expired.status, 'stale');
      assert.equal(expired.current, null);
    });

  it('revises an observed gap across a UTC page boundary', async () => {
    const page = 3 * 60 * 60 * 1000;
    const boundary = Math.ceil(START / page) * page;
    const prior = activity(boundary - 20000, {
      rms: [1, 1, 0.15, 0.15],
      nativeKind: ['walk', 'walk', 'on_foot', 'on_foot']
    });
    const { api, state } = fixture([prior], boundary + 3000);
    const early = await api.history(boundary - 10000, boundary, 'movement');
    assert.ok(early.slots.every(({ kind }) => kind === 'unknown'));
    state.rows.push(activity(boundary, { rms: 1, nativeKind: 'walk' }));
    state.now = boundary + 23000;
    const later = await api.history(boundary - 10000, boundary, 'movement');
    assert.ok(later.slots.every((slot) =>
      slot.kind === 'walk' && slot.inference?.method === 'fixed_lag'));
  });

  it('uses a fresh unresolved observation and rejects an old backlog',
    async () => {
      const older = activity(START, { rms: 8 });
      const fresh = activity(START + 20000, { rms: [0.03, 0.03, 0.03, 8] });
      const late = activity(START + 40000, { rms: 8 });
      const { api, state } = fixture([older], START + 23000);
      assert.equal((await api.current('movement')).current.kind, 'motion_high');
      state.rows.push(fresh);
      state.now = START + 43000;
      const observed = await api.current('movement');
      assert.equal(observed.status, 'unknown');
      assert.equal(observed.current.measuredAt, START + 39960);
      late.srvCreated = START + 245000;
      late.srvModified = late.srvCreated;
      state.rows.push(late);
      state.now = START + 246000;
      assert.equal((await api.current('movement')).status, 'stale');
    });

  it('keeps the new phone current when old source reports arrive late',
    async () => {
      const original = activity(START, { rms: 8 });
      const replacement = activity(START + 40000, { phone: 'replacement' });
      const { api, state } = fixture([original, replacement], START + 63000);
      const before = (await api.current('movement')).current;
      assert.equal(before.receivedAt, replacement.srvCreated);
      assert.equal(before.kind, 'stationary');

      const late = activity(START + 20000, { rms: 8 });
      const duplicate = { ...structuredClone(original), _id: 'old-retry' };
      for (const row of [late, duplicate]) {
        row.date = row.srvCreated = row.srvModified = START + 67000;
        row.aapsActivity.reportedAt = row.date;
      }
      state.rows.push(late, duplicate);
      state.now = START + 68000;
      assert.deepEqual((await api.current('movement')).current, before);
      const restarted = fixture(state.rows, state.now).api;
      assert.deepEqual((await restarted.current('movement')).current, before);
      const { slots } = await restarted.history(START, START + 60000,
        'movement');
      assert.deepEqual(slots.map(({ start }) => start),
        Array.from({ length: 12 }, (_, i) => START + i * 5000));
      assert.equal(slots[7].kind, 'motion_high');
      assert.equal(slots.at(-1).kind, before.kind);
    });

  it('uses the history page for movement on both sides of a UTC boundary',
    async () => {
      const pageMs = 3 * 3600000;
      const page = START - START % pageMs;
      for (const at of [page + 3600000, page + pageMs - 20000]) {
        const rows = [
          activity(page + 600000, { rms: 0.10, nativeKind: 'still' }),
          activity(at, { rms: 0.11 })
        ];
        const { api } = fixture(rows, at + 23000);
        const { current } = await api.current('movement');
        const { slots } = await api.history(at, at + 20000, 'movement');
        const { receivedAt, ...observation } = current;
        assert.equal(receivedAt, rows[1].srvCreated);
        assert.equal(observation.kind, 'stationary');
        assert.deepEqual(observation, slots.at(-1));
      }
    });

  it('refreshes the previous page for a late but current observation',
    async () => {
      const pageMs = 3 * 3600000;
      const boundary = START - START % pageMs;
      const initial = activity(boundary - 40000);
      const late = activity(boundary - 20000, { rms: 8, age: 6000 });
      const { api, state } = fixture([initial], boundary + 3000);
      const before = await api.current('movement');
      assert.equal(before.current.kind, 'stationary');
      state.rows.push(late);
      state.now = boundary + 8000;
      const { current } = await api.current('movement');
      assert.equal(current.kind, 'motion_high');
      assert.equal(current.receivedAt, late.srvCreated);
      const { slots } = await api.history(boundary - 20000, boundary,
        'movement');
      assert.equal(slots.at(-1).kind, current.kind);
    });

  it('accepts a new receipt after the same phone corrects its clock',
    async () => {
      const original = activity(START + 20000, { seq: 8, rms: 8 });
      const next = activity(START, { id: NEW_SESSION, seq: 9,
        sessionReason: 'clock_correction' });
      next.srvCreated = next.srvModified = START + 63000;
      const { api, state } = fixture([original], START + 43000);
      assert.equal((await api.current('movement')).current.kind, 'motion_high');
      state.rows.push(next);
      state.now = START + 64000;
      const { current } = await api.current('movement');
      assert.equal(current.kind, 'stationary');
      assert.equal(current.measuredAt, START + 19960);
      assert.equal(current.receivedAt, START + 63000);
    });

  it('keeps one source per slot if the replacement phone rewinds its clock',
    async () => {
      const original = activity(START, { rms: 8 });
      const replacement = activity(START + 20000,
        { phone: 'replacement', seq: 8, rms: 8 });
      const corrected = activity(START, { phone: 'replacement',
        id: NEW_SESSION, seq: 9, sessionReason: 'clock_correction' });
      corrected.srvCreated = corrected.srvModified = START + 63000;
      const { api } = fixture([original, replacement, corrected],
        START + 64000);
      const { current } = await api.current('movement');
      assert.equal(current.kind, 'stationary');
      assert.equal(current.receivedAt, corrected.srvCreated);
      const { slots } = await api.history(START, START + 40000, 'movement');
      assert.deepEqual(slots.map(({ start }) => start),
        [START, START + 5000, START + 10000, START + 15000]);
      assert.equal(slots.at(-1).kind, current.kind);
    });

  it('withholds a receipt in the future after a server clock correction',
    async () => {
      const report = activity(START, { rms: 8 });
      report.srvCreated = START + 34000;
      const { api, state } = fixture([report], START + 34001);
      assert.equal((await api.current('movement')).status, 'available');
      state.now = START + 33000;
      const result = await api.current('movement');
      assert.equal(result.status, 'unavailable');
      assert.equal(result.current, null);
      state.now = START + 35000;
      assert.equal((await api.current('movement')).current.receivedAt,
        report.srvCreated);
    });

  it('requires independent motion for repeated native vehicle votes',
    async () => {
      const reports = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      const stationary = [14000, 34000, 54000].map((offset) =>
        location(START + offset, 'gps', 0, { speedMps: 0.1 }));
      for (const gps of [[], stationary]) {
        const { api } = fixture(reports.concat(gps), START + 63000);
        assert.notEqual((await api.current()).current?.kind, 'transport');
      }
      const coarse = location(START + 19000, 'gps', 0,
        { speedMps: 12, accuracyM: 100 });
      const { api } = fixture(reports.concat(coarse), START + 63000);
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('holds corroborated transport without renewing the original GPS time',
    async () => {
      const reports = [0, 20000, 40000, 60000, 80000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      const fix = location(START + 19000, 'gps', 0, { speedMps: 13 });
      const { api, state } = fixture(reports.concat(fix), START + 63000);
      const first = await api.current();
      assert.equal(first.current.kind, 'transport');
      assert.equal(first.current.activity, 'unknown');
      state.now = START + 83000;
      const continued = await api.current();
      assert.equal(continued.current.kind, 'transport');
      assert.equal(continued.current.validUntil, START + 94000);
      state.now = START + 94001;
      assert.notEqual((await api.current()).current?.kind, 'transport');
      state.now = START + 103000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('keeps independent GPS transport through the GPS expiry with votes',
    async () => {
      const reports = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      const last = reports.at(-1).aapsActivity.current.native[0];
      last.measuredAt = START + 55001;
      const fixes = [39000, 59800].map((offset) =>
        location(START + offset, 'gps', 0, { speedMps: 13 }));
      const { api, state } = fixture(reports.concat(fixes), START + 63000);
      assert.equal((await api.current()).current.validUntil, START + 89800);
      state.now = START + 86000;
      assert.equal((await api.current()).current.kind, 'transport');
      state.now = START + 89800;
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('can corroborate vehicle votes with speedless GPS displacement',
    async () => {
      const rows = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      rows.push(location(START + 14000, 'gps', 0, { accuracyM: 45 }),
        location(START + 34000, 'gps', 0.003, { accuracyM: 45 }));
      const { api } = fixture(rows, START + 63000);
      assert.equal((await api.current()).current.kind, 'transport');
    });

  it('does not retain fused transport across a GPS source change',
    async () => {
      const rows = [0, 20000, 40000, 60000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      rows.push(location(START + 19000, 'gps', 0, { speedMps: 13 }));
      const { api, state } = fixture(rows, START + 63000);
      assert.equal((await api.current()).current.kind, 'transport');
      state.rows.push(location(START + 74000, 'replacement', 0,
        { accuracyM: 100 }));
      state.now = START + 83000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('retracts fused transport when its GPS observation becomes ambiguous',
    async () => {
      const rows = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      rows.push(location(START + 19000, 'gps', 0, { speedMps: 13 }));
      const { api, state } = fixture(rows, START + 63000);
      assert.equal((await api.current()).current.kind, 'transport');
      const alternate = location(START + 19000, 'gps', 0.001);
      state.rows.push({ ...alternate, _id: 'conflicting-original-fix' });
      state.now = START + 68000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('retracts transport for a delayed stop before the current AAPS anchor',
    async () => {
      const reports = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      const fix = location(START + 19000, 'gps', 0, { speedMps: 13 });
      const { api, state } = fixture(reports.concat(fix), START + 63000);
      assert.equal((await api.current()).current.kind, 'transport');
      state.rows.push(...[34000, 54000].map((offset) =>
        location(START + offset, 'gps', 0.001, { speedMps: 0.1 })));
      state.now = START + 68000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('withholds transport after a GPS source change before new AAPS slots',
    async () => {
      const reports = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      const fix = location(START + 39000, 'gps', 0, { speedMps: 13 });
      const { api, state } = fixture(reports.concat(fix), START + 63000);
      assert.equal((await api.current()).current.kind, 'transport');
      state.rows.push(location(START + 65000, 'replacement', 0,
        { accuracyM: 100 }));
      state.now = START + 68000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
      const restarted = fixture(state.rows, state.now);
      assert.notEqual((await restarted.api.current()).current?.kind,
        'transport');
    });

  it('does not revive the old AAPS anchor with GPS after a stop',
    async () => {
      const reports = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      const fix = location(START + 39000, 'gps', 0, { speedMps: 13 });
      const { api, state } = fixture(reports.concat(fix), START + 63000);
      assert.equal((await api.current()).current.kind, 'transport');
      state.rows.push(...[64000, 74000].map((offset) =>
        location(START + offset, 'gps', 0.001, { speedMps: 0.1 })));
      state.now = START + 76000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
      state.rows.push(location(START + 81000, 'gps', 0.002, { speedMps: 13 }));
      state.now = START + 87000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('drops a published transport verdict when new gait arrives',
    async () => {
      const rows = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      rows.push(location(START + 19000, 'gps', 0, { speedMps: 13 }));
      const { api, state } = fixture(rows, START + 63000);
      assert.equal((await api.current()).current.kind, 'transport');
      state.rows.push(activity(START + 60000,
        { nativeKind: 'walk', rms: 1 }));
      state.now = START + 83000;
      assert.notEqual((await api.current()).current?.kind, 'transport');
    });

  it('requires new GPS support after a conflicting AAPS slot',
    async () => {
      const reports = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle' }));
      const fix = (offset) =>
        location(START + offset, 'gps', (offset - 39000) * 0.00000012,
          { speedMps: 13 });
      const fixes = [39000, 59800].map(fix);
      const gait = activity(START + 60000, { nativeKind: 'walk', rms: 1 });
      const { slots, current } = gait.aapsActivity;
      for (const slot of slots.slice(1)) slot.native = [];
      current.native = [];
      const ambiguous = structuredClone(gait);
      ambiguous._id += ':conflict';
      ambiguous.aapsActivity.slots[0].native = [];

      for (const sawGait of [true, false]) {
        const { api, state } = fixture(reports.concat(fixes), START + 63000);
        assert.equal((await api.current()).current.kind, 'transport');
        state.rows.push(gait);
        if (sawGait) {
          state.now = START + 82000;
          assert.notEqual((await api.current()).current?.kind, 'transport');
        }
        state.rows.push(ambiguous);
        state.now = START + 87000;
        assert.equal((await api.current()).current?.kind, 'static_activity');
        const restarted = fixture(state.rows, state.now);
        assert.notEqual((await restarted.api.current()).current?.kind,
          'transport');

        state.rows.push(...[69000, 79000].map(fix));
        state.now = START + 92000;
        assert.equal((await api.current()).current?.kind, 'static_activity');
        state.now = START + 93000;
        assert.equal((await api.current()).current.kind, 'transport');
      }
    });

  it('adds strong motion to opted-in history without inferring gait',
    async () => {
      const { api } = fixture([
        activity(START, { rms: [3, 2.5, 0.6, 4], magnitude: 15 })
      ], START + 23000);
      const { status, current } = await api.current();
      assert.equal(status, 'available');
      assert.equal(current.kind, 'active_motion');
      assert.equal(current.activity, 'unknown');
      assert.equal(current.reason, 'strong_phone_motion');
      const historical = await api.history(START, START + 20000);
      assert.ok(historical.slots.every(({ kind }) => kind === 'unknown'));

      const from = START + 15000;
      const to = START + 20000;
      const enhanced = await api.history(from, to, true);
      assert.deepEqual(enhanced.slots, [{
        start: from, end: to, measuredAt: to - 40,
        kind: 'active_motion', activity: 'unknown',
        reason: 'strong_phone_motion'
      }]);
      const summary = await api.summary([from, to], undefined, true);
      assert.deepEqual(summary.bins, [{
        start: from, end: to, kind: 'active_motion',
        missingMs: 0, unknownMs: 0
      }]);
      assert.equal((await api.summary([from, to])).bins[0].kind, 'unknown');
    });

  it('withholds historical strong motion across gaps and vehicle evidence',
    async () => {
      const rows = [
        activity(START, { rms: 5, magnitude: 15 }),
        activity(START + 40000, { rms: 5, magnitude: 15 }),
        activity(START + 60000,
          { rms: 5, magnitude: 15, nativeKind: 'vehicle' })
      ];
      const { api } = fixture(rows, START + 83000);
      const history = await api.history(START, START + 80000, true);
      const motionStarts = history.slots
        .filter(({ kind }) => kind === 'active_motion')
        .map(({ start }) => start - START);
      assert.deepEqual(motionStarts, [15000, 55000]);
      assert.deepEqual(history.gaps,
        [{ from: START + 20000, to: START + 40000 }]);
    });

  it('withholds fallback after transport until a corroborated GPS stop',
    async () => {
      const rows = [0, 20000, 40000, 60000, 80000, 100000]
        .map((offset) => activity(START + offset, offset < 60000
          ? { nativeKind: 'vehicle', rms: 1 }
          : { rms: 5, magnitude: 15 }));
      rows.push(location(START + 18000, 'gps', 0, { speedMps: 13 }),
        location(START + 38000, 'gps', 0.003, { speedMps: 13 }),
        location(START + 58000, 'gps', 0.006, { speedMps: 13 }),
        location(START + 90000, 'gps', 0.0065, { speedMps: 0 }),
        location(START + 105000, 'gps', 0.0065, { speedMps: 0 }));
      const { api } = fixture(rows, START + 123000);
      const { slots } = await api.history(START, START + 120000, true);
      assert.equal(slots.find((slot) => slot.end === START + 60000).kind,
        'transport');
      assert.equal(slots.find((slot) => slot.end === START + 90000).kind,
        'unknown');
      assert.equal(slots.find((slot) => slot.end === START + 115000).kind,
        'active_motion');
    });

  it('uses transport evidence time when a stop precedes the slot end',
    async () => {
      const reports = [0, 20000, 40000].map((offset) =>
        activity(START + offset, { nativeKind: 'vehicle', rms: 1 }));
      const last = reports.at(-1).aapsActivity;
      for (const slot of last.slots.slice(2)) slot.native = [];
      last.current.native = [];
      const motion = [60000, 80000].map((offset) =>
        activity(START + offset, { rms: 5, magnitude: 15 }));
      motion[0].aapsActivity.slots[0].native = [{
        measuredAt: START + 60001, source: 'transition', transition: 'exit',
        candidates: [{ kind: 'vehicle', type: 0 }]
      }];
      const travel = [[18000, 0, 13], [38000, 0.003, 13],
        [47000, 0.0031, 0], [59000, 0.0031, 0]].map(
        ([at, latitude, speedMps]) =>
          location(START + at, 'gps', latitude, { speedMps }));
      const { api } = fixture(reports.concat(motion, travel), START + 103000);
      const from = START + 40000;
      const to = START + 100000;
      const old = await api.history(from, to);
      const next = await api.history(from, to, true);
      const at = (result, offset) =>
        result.slots.find((slot) => slot.start === START + offset);
      assert.equal(at(old, 55000).kind, 'transport');
      assert.equal(at(next, 55000).kind, 'transport');
      assert.equal(at(old, 80000).kind, 'unknown');
      assert.equal(at(next, 80000).kind, 'active_motion');
    });

  it('does not turn two brief peaks into a strong movement verdict',
    async () => {
      const { api } = fixture([
        activity(START, { rms: [3, 0.2, 0.6, 4], magnitude: 15 })
      ], START + 23000);
      assert.equal((await api.current()).current.kind, 'unknown');
    });

  it('publishes supported motion without waiting after an unknown result',
    async () => {
      const rows = [
        activity(START, { rms: [0.6, 0.6, 0.6, 3] }),
        activity(START + 20000, { rms: 3 })
      ];
      const { api, state } = fixture(rows, START + 23000);
      const unknown = await api.current();
      assert.equal(unknown.status, 'unknown');
      assert.equal(unknown.current.reason, 'unresolved_motion');

      state.now = START + 43000;
      const moving = await api.current();
      assert.equal(moving.status, 'available');
      assert.equal(moving.current.kind, 'active_motion');
      assert.equal(moving.current.measuredAt, START + 39960);
      assert.equal(moving.current.validUntil, START + 69960);

      state.now = moving.current.validUntil;
      const expired = await api.current();
      assert.equal(expired.status, 'stale');
      assert.equal(expired.current, null);
    });

  it('publishes supported motion as soon as the previous verdict expires',
    async () => {
      const rows = [activity(START), activity(START + 20000, { rms: 3 })];
      const { api, state } = fixture(rows, START + 40000);
      const resting = await api.current();
      assert.equal(resting.current.kind, 'stationary');

      state.now = START + 46000;
      assert.equal((await api.current()).current.kind, 'stationary');

      state.now = resting.current.validUntil;
      const moving = await api.current();
      assert.equal(moving.status, 'available');
      assert.equal(moving.current.kind, 'active_motion');
      assert.equal(moving.current.measuredAt, START + 39960);
    });

  it('shares one bounded load between concurrent readers', async () => {
    const { api, queries, state } = fixture([
      activity(START), activity(START + 20000), activity(START + 40000)
    ], START + 63000);
    const [left, right, series] = await Promise.all([
      api.current(), api.current(), api.history(START, START + 63000)
    ]);
    assert.deepEqual(left, right);
    assert.equal(left.current.measuredAt, START + 59960);
    assert.ok(left.current.validUntil <= START + 89960);
    assert.equal(series.slots.length, 12);
    assert.deepEqual(series.gaps, [{ from: START + 60000, to: START + 63000 }]);
    assert.equal(queries.length, 2);
    assert.deepEqual(queries[0].options.projection, { srvModified: 1 });
    assert.equal(queries[0].filter.isValid.$ne, false);
    state.now += 5000;
    assert.deepEqual(await api.current(), left);
    assert.equal(queries.length, 3);
  });

  it('recalculates after amendment and does not re-age a stale anchor',
    async () => {
      const first = activity(START);
      const { api, state, queries } = fixture([first], START + 23000);
      assert.equal((await api.current()).current.measuredAt, START + 19960);
      state.now += 5000;
      state.rows = [{ ...first, srvModified: state.now,
        aapsActivity: { ...first.aapsActivity, method: 'invalid' } }];
      assert.equal((await api.current()).status, 'unavailable');
      assert.deepEqual(queries.at(-1).filter._id.$in, [first._id]);
      state.now = START + 50000;
      state.rows = [first];
      const result = await api.current();
      assert.equal(result.status, 'stale');
      assert.equal(result.current, null);
    });

  it('retains valid pre-replacement history across a new device or session',
    async () => {
      for (const phone of ['new', 'old']) {
        const rows = [activity(START, { seq: 8 }),
          activity(START + 40000, { phone, id: NEW_SESSION })];
        const { api } = fixture(rows.reverse(), START + 63000);
        const series = await api.history(START, START + 60000);
        assert.equal(series.slots.length, 8);
        assert.deepEqual(series.gaps, [
          { from: START + 20000, to: START + 40000 }
        ]);
        const { current } = await api.current();
        assert.equal(current.start, START + 55000);
        assert.equal(current.end, START + 60000);
      }
    });

  it('correlates GPS by measured time and prevents a replacement jump',
    async () => {
      const rows = [activity(START), activity(START + 20000),
        activity(START + 40000), location(START + 34000, 'one', 0),
        location(START + 54000, 'two', 1)];
      const { api } = fixture(rows, START + 63000);
      assert.notEqual((await api.current()).current.kind, 'transport');
      const continuous = rows.slice(0, 3).concat([
        location(START + 14000, 'gps-name', 0, { speedMps: 13 }),
        location(START + 34000, 'gps-name', 0.002, { speedMps: 13 }),
        location(START + 54000, 'gps-name', 0.004, { speedMps: 13 })
      ]);
      const withMotion = fixture(continuous, START + 63000).api;
      const current = await withMotion.current();
      assert.equal(current.current.kind, 'transport');
      assert.ok(current.current.validUntil <= START + 84000);
      const serialized = JSON.stringify(current);
      assert.doesNotMatch(serialized, /latitude|longitude|altitude|gps-name/);
      const history = await withMotion.history(START, START + 60000);
      assert.ok(history.slots.some(({ kind }) => kind === 'transport'));
      assert.ok(history.slots.filter(({ end }) => end <= START + 14000)
        .every(({ kind }) => kind !== 'transport'));
    });

  it('keeps optional altitude and withholds conflicting same-time heights',
    () => {
      const first = location(START + 10000, 'old', 0);
      const second = location(START + 15000, 'old', 0);
      const amended = location(START + 15000, 'old', 0, { altitudeM: 300 });
      const { segments } = buildTimeline([
        activity(START), first, second, amended
      ], START + 23000);
      const measured = segments[0].motion;
      assert.equal(measured[0].altitudeM, 15);
      assert.equal(measured[1].altitudeM, undefined);
      assert.equal(measured[2].altitudeM, undefined);
    });

  it('applies the disabled barrier and removes deleted reports', async () => {
    const first = activity(START);
    const { api, state } = fixture([first], START + 23000);
    assert.ok((await api.current()).current);
    state.rows.push(activity(START + 20000, { status: 'disabled' }));
    state.now = START + 43000;
    assert.deepEqual(await api.current(), {
      schemaVersion: 1, algorithm: 'weighted-current-v1',
      status: 'disabled', current: null
    });
    state.rows.push(activity(START + 40000, { id: NEW_SESSION, seq: 2 }));
    state.now = START + 63000;
    assert.ok((await api.current()).current);
    assert.deepEqual((await api.history(START, START + 60000)).slots
      .map(({ start }) => start), [45000, 50000, 55000]
      .map((offset) => START + offset));
    state.rows[2].isValid = false;
    state.now += 5000;
    assert.equal((await api.current()).status, 'disabled');
  });

  it('surfaces a read failure and retries without reusing broken data',
    async () => {
      const { api, state } = fixture([activity(START)], START + 23000);
      assert.ok((await api.current()).current);
      state.now += 5000;
      state.error = new Error('synthetic query failure');
      await assert.rejects(api.current(), /synthetic query failure/);
      state.error = null;
      assert.ok((await api.current()).current);
    });

  it('serves older windows on fixed pages and clips the 48-hour boundary',
    async () => {
      const hours = 60 * 60 * 1000;
      const page = START - START % (3 * hours);
      const now = page + 47 * hours;
      const { api, queries } = fixture([
        activity(page - 20000), activity(page), activity(page + 20000)
      ], now);
      const from = page - 10000;
      const to = page + 10000;
      const result = await api.history(from, to);
      assert.deepEqual(result.slots.map((slot) => slot.start),
        [from, from + 5000, page, page + 5000]);
      assert.deepEqual(result.gaps, []);
      const count = queries.length;
      assert.deepEqual(await api.history(from, to), result);
      assert.equal(queries.length, count);
      const outside = await api.history(now - 49 * hours, now - 47 * hours);
      assert.equal(outside.coverage.from, now - 48 * hours);
    });

  it('withholds archive history before a later disable', async () => {
    const hour = 3600000;
    const { api } = fixture([activity(START),
      activity(START + 4 * hour, { status: 'disabled' })
    ], START + 8 * hour);
    const to = START + 20000;
    const result = await api.history(START, to);
    assert.deepEqual(result.slots, []);
    assert.deepEqual(result.gaps, [{ from: START, to }]);
    const { bins } = await api.summary([START, to]);
    assert.deepEqual(bins, [
      { start: START, end: to, kind: null, missingMs: 20000, unknownMs: 0 }
    ]);
  });

  it('aggregates across archive pages and clips the 48-hour lookback',
    async () => {
      const hour = 3600000;
      const page = START - START % (3 * hour);
      const now = page + 48 * hour - 7500;
      const rows = [activity(page - 20000), activity(page)];
      const { api, queries } = fixture(rows, now);
      const edges = [page - 11000, page - 3000, page + 2500, page + 13000];
      const result = await api.summary(edges);
      assert.deepEqual(result.coverage, {
        from: page - 7500, to: page + 13000
      });
      assert.deepEqual(result.bins.map((bin) => bin.missingMs), [3500, 0, 0]);
      assert.ok(result.bins.every((bin) => bin.kind === 'stationary'));
      const count = queries.length;
      const changed = await api.summary([edges[0], page + 1000, edges.at(-1)]);
      assert.equal(queries.length, count);
      assert.deepEqual(changed.bins.map((bin) => bin.end),
        [page + 1000, edges.at(-1)]);
    });

  it('stops loading further pages after a summary request is abandoned',
    async () => {
      const pageMs = 3 * 3600000;
      const page = START - START % pageMs;
      const { api, state, queries } = fixture([activity(page)],
        page + 3 * pageMs);
      const controller = new AbortController();
      const warmup = 10 * 60000;
      state.onFind = (filter) => {
        if (filter.date.$gte === page - warmup) controller.abort();
      };
      await assert.rejects(api.summary(
        [page, page + 2 * pageMs], controller.signal), { name: 'AbortError' });
      assert.ok(queries.some(({ filter }) =>
        filter.date.$gte === page - warmup));
      assert.ok(queries.every(({ filter }) =>
        filter.date.$gte !== page + pageMs - warmup));
    });

  it('does not promote an old report after a backwards clock correction',
    async () => {
      const prev = activity(START + 20000, { seq: 8 });
      const next = activity(START, { id: NEW_SESSION, seq: 9,
        sessionReason: 'clock_correction' });
      next.srvCreated = prev.srvCreated + 1000;
      const { api } = fixture([next, prev], START + 45000);
      const result = await api.current();
      assert.equal(result.current.end, START + 20000);
      const history = await api.history(START, START + 45000);
      assert.equal(history.slots.length, 4);
    });

  it('rejects first-seen queued reports from before a disabled barrier',
    async () => {
      const queued = activity(START + 20000, { seq: 8 });
      const disabled = activity(START, { id: NEW_SESSION, seq: 9,
        sessionReason: 'clock_correction', status: 'disabled' });
      disabled.srvCreated = START + 45000;
      queued.srvCreated = START + 46000;
      const { api, state } = fixture([queued, disabled], START + 47000);
      assert.equal((await api.current()).status, 'disabled');
      assert.deepEqual((await api.history(START, START + 47000)).slots, []);

      const replacement = activity(START + 60000, {
        id: '00000000-0000-4000-8000-000000000003'
      });
      state.rows.push(replacement);
      state.now = START + 83000;
      assert.ok((await api.current()).current);
    });

  it('keeps classification stable when a live page becomes archival',
    async () => {
      const threeHours = 10800000;
      const page = Math.floor(START / threeHours) * threeHours;
      const probe = page + 20000;
      const { api, state } = fixture([
        activity(probe - 1200000, { still: true, rms: 0.09 }),
        activity(probe, { rms: 0.15 })
      ], probe + 23000);
      const live = await api.history(probe, probe + 20000);
      assert.equal(live.slots.length, 4);
      state.now += threeHours;
      assert.deepEqual(await api.history(probe, probe + 20000), live);
    });

  it('keeps both history versions stable across live and archive pages',
    async () => {
      const pageMs = 3 * 3600000;
      const boundary = Math.floor(START / pageMs) * pageMs;
      const from = boundary - 20000;
      const to = boundary + 20000;
      const rows = [from, boundary].map((at) =>
        activity(at, { rms: 5, magnitude: 15 }));
      const { api, state } = fixture(rows, to + 3000);
      const legacy = await api.history(from, to);
      const enhanced = await api.history(from, to, true);
      const edges = [from, boundary, to];
      const detailed = await api.summary(edges, undefined, 'breakdown');
      assert.equal(legacy.algorithm, 'iphone-feature-temporal-v2');
      assert.equal(enhanced.algorithm, 'iphone-feature-temporal-v3');
      assert.ok(legacy.slots.every(({ kind }) => kind === 'unknown'));
      const active = enhanced.slots.filter(({ kind }) =>
        kind === 'active_motion').map(({ start }) => start);
      assert.deepEqual(active,
        [boundary - 5000, boundary, boundary + 5000,
          boundary + 10000, boundary + 15000]);

      state.now += pageMs;
      assert.deepEqual(await api.history(from, to, true), enhanced);
      assert.deepEqual(await api.history(from, to), legacy);
      assert.deepEqual(await api.summary(edges, undefined, 'breakdown'),
        detailed);
    });

  it('reads indexed MongoDB documents in the isolated CI database',
    async function () {
      const uri = process.env.CUSTOMCONNSTR_mongo;
      if (!uri) return this.skip();
      const url = new URL(uri);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
          !url.pathname.toLowerCase().includes('test')) return this.skip();

      const { MongoClient } = require('mongodb');
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 1000 });
      const name = `phone_activity_test_${randomUUID()}`;
      let collection;
      try {
        collection = await client.db().createCollection(name);
        const index = await collection.createIndex({ date: -1, device: 1 });
        const first = activity(START);
        await collection.insertOne(first);
        let now = START + 23000;
        const api = createPhoneActivity(() => collection, () => now);
        const report = await api.current();
        assert.equal(report.current.measuredAt, START + 19960);
        assert.equal((await api.history(START, START + 20000)).slots.length, 4);
        const signal = await api.signal([START, START + 20000], false);
        assert.deepEqual(signal.slots.map(({ rmsMps2 }) => rmsMps2),
          [0.03, 0.03, 0.03, 0.03]);
        const edges = [START, START + 15000, START + 23000];
        const { bins } = await api.summary(edges);
        assert.deepEqual(bins.map((bin) => [bin.kind, bin.missingMs]),
          [['stationary', 0], ['stationary', 3000]]);
        const movement = (await api.current('movement')).current;
        assert.equal(movement.receivedAt, first.srvCreated);
        assert.equal(movement.kind, 'stationary');
        const opts = await api.history(START, START + 20000, 'movement');
        assert.equal(opts.algorithm, 'phone-movement-v4');
        assert.equal(opts.slots.at(-1).kind, movement.kind);
        const detailed = await api.summary(edges, undefined, 'breakdown');
        assert.deepEqual(detailed.bins.map(({ kindMs }) => kindMs),
          [{ stationary: 15000 }, { stationary: 5000 }]);
        const plan = await collection.find({
          date: { $gte: START }, device: /^aaps-activity:\/\//
        }).hint(index).explain('executionStats');
        assert.equal(plan.executionStats.nReturned, 1);
        assert.equal(plan.executionStats.totalKeysExamined, 1);
        await collection.insertOne(activity(START + 20000, { rms: 0.11 }));
        now = START + 43000;
        const continued = (await api.current('movement')).current;
        assert.equal(continued.kind, 'stationary');
        assert.equal(continued.inference.method, 'continuity');
        assert.equal(continued.inference.evidenceAt, first.date - 2040);
      } finally {
        try {
          if (collection) await collection.drop();
        } finally {
          await client.close();
        }
      }
    });
});

describe('Phone activity summary bins', () => {
  it('returns exact classified durations without a mixed or unknown kind',
    () => {
      const slots = [
        { start: 0, end: 25000, kind: 'walk' },
        { start: 25000, end: 50000, kind: 'vehicle' },
        { start: 55000, end: 90000, kind: null },
        { start: 90000, end: 100000, kind: 'motion_high' },
        { start: 100000, end: 120000, kind: 'bicycle' }
      ];
      const bins = summarize([0, 50000, 95000, 120000, 130000],
        { from: 5000, to: 120000 }, slots, true, true);
      assert.deepEqual(bins.map(
        ({ kind, kindMs, missingMs, unknownMs, movementMs }) =>
          [kind, kindMs, missingMs, unknownMs, movementMs.high]), [
        [null, { walk: 20000, vehicle: 25000 }, 5000, 0, 0],
        [null, { motion_high: 5000 }, 5000, 35000, 5000],
        ['bicycle', { motion_high: 5000, bicycle: 20000 }, 0, 0, 5000],
        [null, {}, 10000, 0, 0]
      ]);
      const legacy = summarize([0, 50000], { from: 5000, to: 50000 },
        slots.slice(0, 2), true)[0];
      assert.equal(legacy.kind, 'mixed');
      assert.equal(Object.hasOwn(legacy, 'kindMs'), false);
    });

  it('keeps vehicle and generic travel in a shared transport bin', () => {
    const slots = [{ start: 0, end: 5000, kind: 'vehicle' },
      { start: 5000, end: 10000, kind: 'transport' }];
    const coverage = { from: 0, to: 15000 };
    assert.equal(summarize([0, 15000], coverage, slots, true)[0].kind,
      'transport');
    assert.equal(summarize([0, 15000], coverage, [
      { ...slots[0], kind: 'bicycle' }, slots[1]
    ], true)[0].kind, 'mixed');
  });

  it('weighs each kind against the entire interval including missing time',
    () => {
      const edges = [0, 60000, 70000, 80000, 90000, 100000];
      const coverage = { from: 0, to: 95000 };
      const slots = [
        { start: 0, end: 5000, kind: 'walk' },
        { start: 60000, end: 65000, kind: 'walk_irregular' },
        { start: 65000, end: 70000, kind: 'run' },
        { start: 70000, end: 75000, kind: 'unknown' },
        { start: 70000, end: 75000, kind: 'unknown' },
        { start: 75000, end: 80000, kind: 'unknown' },
        { start: 80000, end: 85000, kind: 'still_irregular' },
        { start: 85000, end: 90000, kind: 'still_irregular' },
        { start: 90000, end: 95000, kind: 'transport' }
      ];
      const bins = summarize(edges, coverage, slots.reverse());
      assert.deepEqual(bins.map((bin) =>
        [bin.kind, bin.missingMs, bin.unknownMs]), [
        [null, 55000, 0], ['mixed', 0, 0], ['unknown', 0, 10000],
        ['still_irregular', 0, 0], [null, 5000, 0]
      ]);
    });

  it('reuses slots across unequal time cells and recalculates for new edges',
    () => {
      const coverage = { from: 0, to: 10000 };
      const slots = [
        { start: 0, end: 5000, kind: 'walk' },
        { start: 5000, end: 10000, kind: 'run_irregular' }
      ];
      const sample = (edges) => summarize(edges, coverage, slots).map((bin) =>
        [bin.start, bin.end, bin.kind]);
      assert.deepEqual(sample([1000, 4000, 6000, 10000]), [
        [1000, 4000, 'walk'], [4000, 6000, 'mixed'],
        [6000, 10000, 'run_irregular']
      ]);
      assert.deepEqual(sample([1000, 7000, 10000]), [
        [1000, 7000, 'walk'], [7000, 10000, 'run_irregular']
      ]);
      assert.deepEqual(summarize([1, 2], null, slots), [
        { start: 1, end: 2, kind: null, missingMs: 1, unknownMs: 0 }
      ]);
    });
});
