'use strict';

const { latestNativeAt } = require('./core/activity-native');
const { currentVehicleMotionAt } = require('./core/travel-evidence');
const { MOVEMENT_ALGORITHM, CONNECTION_MS } = require('./core/movement');
const { smoothMovement, movementWeight, carrySupported, HISTORY_LAG_MS,
  TRAVEL_KINDS, hasCurrentMovementFence } =
  require('./core/movement-continuity');

const {
  ACTIVITY_ALGORITHM, analyseCurrentActivity, CURRENT_ACTIVITY_POLICY, factKey
} = require('./core');
const { buildTimeline, createLedger, GPS_SOURCE } = require('./timeline');
const {
  createReader, readDisabled, HISTORY_MS, HISTORY_LOOKBACK_MS, GPS_LOOKBACK_MS
} = require('./storage');
const { parseActivity, parseLocation } = require('./reports');
const summarize = require('./summary');
const { signalSlot, summarizeSignal } = require('./signal');

const REFRESH_MS = 5000;
const VERDICT_MS = 30000;
const ARCHIVE_REFRESH_MS = 60000;
const ARCHIVE_CACHE_SIZE = HISTORY_LOOKBACK_MS / HISTORY_MS + 1;
const ARCHIVE_CONCURRENCY = 4;
const SCHEMA_VERSION = 1;
const CURRENT_ALGORITHM = 'weighted-current-v1';
const ACTIVE_MOTION_HISTORY = 'iphone-feature-temporal-v3';
const SIGNAL_SLOT_MS = 5000;
const SIGNAL_FRESH_MS = 60000;
const SIGNAL_BIN_MS = 36000;
const SIGNAL_BIN_COUNT = 5;

function isMovementProfile(profile) {
  return profile === 'movement' || profile === 'breakdown';
}

function publicSlot(slot, profile = false, inference) {
  const strong = profile === true && slot.strongMotion;
  const movement = isMovementProfile(profile);
  const kind = movement ? inference?.kind ?? slot.movementKind :
    strong ? 'active_motion' : slot.context;
  let reason = strong ? 'strong_phone_motion' : slot.reason;
  if (movement && inference) reason = 'classified';
  if (movement && kind.startsWith('motion_')) reason = 'device_motion_band';
  if (movement && TRAVEL_KINDS.includes(kind)) {
    reason = 'transport';
  }
  if (movement && kind === 'unknown' &&
      ['classified', 'transport'].includes(reason)) {
    reason = 'unresolved_motion';
  }
  return {
    start: slot.start, end: slot.end, measuredAt: slot.measuredAt,
    kind: profile === 'breakdown' && kind === 'unknown' ? null : kind,
    activity: slot.activity, reason,
    ...(movement && inference ? { inference: {
      method: inference.method, evidenceAt: inference.evidenceAt,
      ...(inference.confirmedAt === undefined ? {} :
        { confirmedAt: inference.confirmedAt }),
      ...(inference.weight === undefined ? {} : { weight: inference.weight })
    } } : {})
  };
}

function publicHistorySlot(slot, profile) {
  const inference = slot.movementBridge && {
    ...slot.movementBridge, method: 'fixed_lag'
  };
  return publicSlot(slot, profile, inference);
}

function publicMovementCurrent(slot, segment, now, profile) {
  const { currentMovementCarry: carry, movementTravel: travel } = slot;
  if (travel) {
    const gps = currentVehicleMotionAt(segment.motion, GPS_SOURCE, now + 1,
      slot.measuredAt + 1);
    // GPS and native age are checked at classification time. A source
    // replacement or a confirmed later stop can invalidate the result.
    if (gps && (travel.epoch !== gps.epoch ||
        Number.isFinite(gps.stoppedAt))) {
      return publicSlot({ ...slot, movementKind: 'unknown' }, profile);
    }
  }
  const continued = carry && carrySupported(now, carry.evidenceAt) &&
    !hasCurrentMovementFence(segment.motion, GPS_SOURCE, carry.evidenceAt,
      now + 1);
  const inference = continued ? { ...carry, method: 'continuity',
    weight: movementWeight(now, carry.evidenceAt) } : undefined;
  return publicSlot(slot, profile, inference);
}

function historyAlgorithm(profile) {
  if (isMovementProfile(profile)) return MOVEMENT_ALGORITHM;
  return profile ? ACTIVE_MOTION_HISTORY : ACTIVITY_ALGORITHM;
}

function movementReceipts(segment, now) {
  const received = new Map();
  const cutoff = now - GPS_LOOKBACK_MS;
  let reportedEnd = -Infinity;
  const reports = segment.reports.filter(({ slots }) =>
    slots.at(-1).end > cutoff);
  for (const report of reports) {
    if (!Number.isSafeInteger(report.receivedAt) || report.receivedAt > now) {
      continue;
    }
    const end = report.slots.at(-1).end;
    if (report.receivedAt - end < CONNECTION_MS) {
      reportedEnd = Math.max(reportedEnd, end);
    }
    for (const raw of report.slots) {
      if (raw.measuredAt === undefined || raw.start < segment.start ||
          raw.measuredAt - report.receivedAt > REFRESH_MS ||
          report.receivedAt - raw.measuredAt >= CONNECTION_MS) continue;
      const previous = received.get(raw.measuredAt) ?? Infinity;
      received.set(raw.measuredAt, Math.min(previous, report.receivedAt));
    }
  }
  return { received, reportedEnd };
}

function historyGaps(slots, coverage) {
  const gaps = [];
  if (!coverage) return gaps;
  let from = coverage.from;
  for (const slot of slots) {
    if (slot.start > from) gaps.push({ from, to: slot.start });
    from = Math.max(from, slot.end);
  }
  if (from < coverage.to) gaps.push({ from, to: coverage.to });
  return gaps;
}

function decideCurrent() {
  let lastReport;
  let nowBefore = -Infinity;
  let nextVerdict = -Infinity;
  let lastKind;
  let inputBefore;
  let pending;
  let published;

  return function decide(input, report, now) {
    const changedSession = report?.sessionId !== lastReport?.sessionId;
    if (now < nowBefore || report?.device !== lastReport?.device ||
        changedSession && report && lastReport &&
        (report.sessionReason !== 'observation_start' ||
          report.sessionSequence <= lastReport.sessionSequence)) {
      lastKind = undefined;
      nextVerdict = -Infinity;
      published = null;
      inputBefore = null;
    }
    const backwards = now < nowBefore;
    nowBefore = now;
    lastReport = report;
    if (!input || backwards) {
      published = null;
      pending = null;
      inputBefore = input;
      return null;
    }

    if (input !== inputBefore) {
      pending = analyseCurrentActivity({ ...input, now });
      inputBefore = input;
    }
    if (published && (now >= published.value.validUntil ||
        (published.input !== input && !isSupported(published, input)) ||
        transportEnded(published.value, input, now))) {
      published = null;
    }
    if (pending && now < pending.validUntil &&
        !transportEnded(pending, input, now)) {
      const kind = pending.slot.context;
      const hasKnownVerdict = published &&
        published.value.slot.context !== 'unknown';
      if (!hasKnownVerdict || kind === lastKind || now >= nextVerdict) {
        if (kind !== 'unknown' && kind !== lastKind) {
          // Filling a gap must not extend an existing cooldown.
          if (now >= nextVerdict) nextVerdict = now + VERDICT_MS;
          lastKind = kind;
        }
        published = { value: pending, input };
      } else if (['conflict', 'missing', 'raw_required']
        .includes(pending.slot.reason)) {
        published = null;
      }
    }
    return published?.value ?? null;
  };
}

function transportEnded({ slot }, input, now) {
  if (slot.context !== 'transport') return false;
  const { facts, motion, motionSource } = input;
  const supportAt = slot.provenance.vehicleGpsMeasuredAt ??
    slot.provenance.gpsMeasuredAt;
  const support = currentVehicleMotionAt(motion, motionSource, supportAt + 1);
  const live = currentVehicleMotionAt(motion, motionSource, now + 1);
  if (!support || live?.epoch !== support.epoch ||
      live.stoppedAt >= supportAt) return true;

  const newer = facts.filter(({ raw }) => raw.start >= slot.end);
  if (newer.some(({ conflict }) => conflict)) return true;
  const observations = newer.flatMap(({ raw }) => raw.native);
  const gaitAt = latestNativeAt(observations, ['walk', 'run', 'on_foot']);
  const exitAt = latestNativeAt(observations, ['vehicle', 'bicycle'], true);
  return Math.max(gaitAt, exitAt) >= slot.end;
}

function isSupported({ value, input: original }, current) {
  if (current.current.end < value.slot.end) return false;
  const latest = new Map(current.facts.map((fact) => [fact.raw.start, fact]));
  for (const fact of original.facts) {
    const ref = latest.get(fact.raw.start);
    if (ref && factKey(ref) !== factKey(fact)) return false;
    if (!ref && fact.raw.start >= current.current.end -
        CURRENT_ACTIVITY_POLICY.windowMs) return false;
  }

  const proof = value.slot.provenance;
  if (proof.gpsMeasuredAt !== undefined ||
      proof.vehicleGpsMeasuredAt !== undefined) {
    const group = (input) => {
      const points = new Map();
      for (const fix of input.motion) {
        if (fix.measuredAt >= value.slot.end || fix.measuredAt <
            value.windowStart - 600000) continue;
        const key = factKey(fix);
        const keys = points.get(fix.measuredAt) ?? new Set();
        keys.add(key);
        points.set(fix.measuredAt, keys);
      }
      return points;
    };
    const before = group(original);
    const after = group(current);
    for (const [at, keys] of before) {
      const actual = after.get(at);
      if (!actual || actual.size !== keys.size ||
          [...keys].some((key) => !actual.has(key))) return false;
    }
  }
  return true;
}

function createPhoneActivity(collection, clock = Date.now) {
  const read = createReader(collection);
  const decide = decideCurrent();
  let timeline = { segments: [], latest: undefined };
  let liveRows = [];
  let liveRevision = 0;
  let currentInput;
  let liveHistory;
  let lastRefresh = -Infinity;
  let loading;
  const archive = new Map();
  const archiveLoads = new Map();
  let barrierSnapshot;
  let barrierLoad;

  function refresh() {
    const now = clock();
    if (loading) return loading;
    if (now >= lastRefresh && now - lastRefresh < REFRESH_MS) {
      return Promise.resolve();
    }
    loading = read(now).then((rows) => {
      if (rows) {
        timeline = buildTimeline(rows, now);
        liveRows = rows;
        liveRevision++;
        currentInput = undefined;
        liveHistory = undefined;
      }
      lastRefresh = now;
    }).finally(() => { loading = null; });
    return loading;
  }

  function ledger(segment, now) {
    if (!segment.ledger) segment.ledger = createLedger(segment, now);
    return segment.ledger;
  }

  function historyPage(rows, start, now, barriers) {
    const page = buildTimeline(rows, now, barriers);
    const end = start + HISTORY_MS;
    const replayAt = Math.min(now, end);
    const lookahead = Math.min(Math.max(0, now - end), HISTORY_LAG_MS);
    return page.segments.flatMap((segment) => {
      const ledger = createLedger(segment, replayAt + lookahead, lookahead);
      const slots = smoothMovement(ledger.entries).filter((slot) =>
        slot.start >= start && slot.end <= end);
      return slots.map((slot) => ({
        ...slot, signal: signalSlot(ledger.slots.get(slot.start))
      }));
    });
  }

  function livePage(start, now) {
    if (liveHistory?.start !== start) {
      const lower = start - GPS_LOOKBACK_MS;
      const rows = liveRows.filter((row) => row.date >= lower);
      const barriers = {
        activity: timeline.disabledAt, location: timeline.gpsDisabledAt
      };
      liveHistory = { start, slots: historyPage(rows, start, now, barriers) };
    }
    return liveHistory.slots;
  }

  async function archiveBarriers(now) {
    if (!barrierSnapshot || now < barrierSnapshot.at ||
        now - barrierSnapshot.at >= ARCHIVE_REFRESH_MS) {
      barrierLoad ??= Promise.all([
        readDisabled(collection(), now, 'activity', 4),
        readDisabled(collection(), now, 'location', 2)
      ]).then(([activity, location]) => {
        function lastDisabled(rows, parse) {
          return rows.map((row) => parse(row, now))
            .find((report) => report?.status === 'disabled')?.reportedAt;
        }
        barrierSnapshot = {
          at: now, activity: lastDisabled(activity, parseActivity),
          location: lastDisabled(location, parseLocation)
        };
      }).finally(() => { barrierLoad = null; });
      await barrierLoad;
    }
    return {
      activity: Math.max(timeline.disabledAt ?? -Infinity,
        barrierSnapshot.activity ?? -Infinity),
      location: Math.max(timeline.gpsDisabledAt ?? -Infinity,
        barrierSnapshot.location ?? -Infinity)
    };
  }

  async function archivePage(start, now, barriers) {
    const end = start + HISTORY_MS;
    // A current observation can still come from the preceding page.
    const recent = now - end < 2 * CONNECTION_MS;
    const revision = recent ? liveRevision : 0;
    const cached = archive.get(start);
    if (cached?.revision === revision &&
        now >= cached.at && now - cached.at < ARCHIVE_REFRESH_MS &&
        cached.barriers.activity === barriers.activity &&
        cached.barriers.location === barriers.location) {
      archive.delete(start);
      archive.set(start, cached);
      return cached.slots;
    }
    if (end <= barriers.activity) return [];
    const key = `${start}:${barriers.activity}:${barriers.location}:${revision}`;
    if (archiveLoads.has(key)) return archiveLoads.get(key);
    if (archiveLoads.size >= ARCHIVE_CONCURRENCY) {
      throw new Error('Phone activity archive busy');
    }
    const to = Math.min(now, end + GPS_LOOKBACK_MS);
    const load = createReader(collection)(now, start, to).then((rows) => {
      const slots = historyPage(rows ?? [], start, now, barriers);
      if (!recent || revision === liveRevision) {
        archive.delete(start);
        archive.set(start, { at: now, barriers, slots, revision });
        if (archive.size > ARCHIVE_CACHE_SIZE) {
          archive.delete(archive.keys().next().value);
        }
      }
      return slots;
    }).finally(() => { archiveLoads.delete(key); });
    archiveLoads.set(key, load);
    return load;
  }

  async function readHistory(from, to, signal) {
    signal?.throwIfAborted();
    await refresh();
    signal?.throwIfAborted();
    const now = clock();
    const start = Math.max(now - HISTORY_LOOKBACK_MS, from);
    const end = Math.min(now, to);
    const coverage = start < end ? { from: start, to: end } : null;
    const slots = [];
    if (coverage) {
      const before = timeline;
      const liveStart = Math.floor(now / HISTORY_MS) * HISTORY_MS;
      const barriers = start < liveStart ? await archiveBarriers(now) : null;
      const first = Math.floor(start / HISTORY_MS) * HISTORY_MS;
      for (let base = first; base < end; base += HISTORY_MS) {
        signal?.throwIfAborted();
        const page = base === liveStart ? livePage(base, now)
          : await archivePage(base, now, barriers);
        signal?.throwIfAborted();
        for (const slot of page) {
          if (slot.end > start && slot.start < end) {
            slots.push(slot);
          }
        }
      }
      const archiveDisabled = barriers &&
        ((barrierSnapshot?.activity ?? -Infinity) > barriers.activity ||
          (barrierSnapshot?.location ?? -Infinity) > barriers.location);
      if (archiveDisabled || (timeline.disabledAt ?? -Infinity) >
            (before.disabledAt ?? -Infinity) ||
          (timeline.gpsDisabledAt ?? -Infinity) >
            (before.gpsDisabledAt ?? -Infinity)) {
        throw new Error('Phone activity sharing changed during history read');
      }
    }
    return { coverage, slots };
  }

  async function movementObservation(segment, now) {
    if (!segment) return null;
    const { received, reportedEnd } = movementReceipts(segment, now);
    if (!received.size) return null;
    // Use the same page and warm-up as historical reads, even across UTC pages.
    const start = Math.floor((reportedEnd - 1) / HISTORY_MS) * HISTORY_MS;
    const liveStart = Math.floor(now / HISTORY_MS) * HISTORY_MS;
    const readPage = (at) => at === liveStart ? livePage(at, now)
      : archiveBarriers(now).then((barriers) => archivePage(at, now, barriers));
    const before = timeline;
    const page = await readPage(start);
    const belongs = (slot) => slot.start >= segment.start &&
      slot.end <= reportedEnd;
    const eligible = (slot) => belongs(slot) && !slot.duplicateConflict &&
      received.has(slot.measuredAt);
    const slot = page.findLast((slot) => belongs(slot) &&
      (received.has(slot.measuredAt) ||
        slot.end === reportedEnd && slot.measuredAt === undefined));
    const observation = page.findLast(eligible) ??
      (start > now - 2 * CONNECTION_MS && start > segment.start
        ? (await readPage(start - HISTORY_MS)).findLast(eligible)
        : undefined);
    if ((timeline.disabledAt ?? -Infinity) > (before.disabledAt ?? -Infinity) ||
        (timeline.gpsDisabledAt ?? -Infinity) >
          (before.gpsDisabledAt ?? -Infinity)) {
      throw new Error('Phone activity sharing changed during current read');
    }
    return slot && observation &&
      { slot, observation, receivedAt: received.get(observation.measuredAt) };
  }

  return {
    async current(profile) {
      await refresh();
      const now = clock();
      const { latest, segments } = timeline;
      const segment = segments.at(-1);
      if (isMovementProfile(profile)) {
        const sample = latest?.status !== 'disabled'
          ? await movementObservation(segment, now) : null;
        const serverTime = clock();
        const observed = sample?.receivedAt <= serverTime &&
          sample.observation.measuredAt <= serverTime;
        const stale = observed
          ? serverTime - sample.receivedAt >= CONNECTION_MS
          : !sample && segment?.reports.some(({ status, receivedAt }) =>
            status === 'available' && receivedAt <= serverTime);
        const current = observed && !stale ?
          { ...publicMovementCurrent(sample.slot, segment, serverTime, profile),
            start: sample.observation.start, end: sample.observation.end,
            measuredAt: sample.observation.measuredAt,
            receivedAt: sample.receivedAt } : null;
        const unresolved = current?.kind === 'unknown' || current?.kind === null;
        const status = latest?.status === 'disabled' ? 'disabled'
          : stale ? 'stale' : current ? (unresolved
            ? 'unknown' : 'available') : 'unavailable';
        return { schemaVersion: 2, algorithm: MOVEMENT_ALGORITHM,
          serverTime, status, current };
      }
      const anchor = latest?.current;
      let status = latest?.status ?? 'unavailable';
      if (!currentInput && status === 'available' && segment && anchor) {
        currentInput = {
          source: latest.device, motionSource: GPS_SOURCE, current: anchor,
          facts: ledger(segment, now).factsFor(
            latest, CURRENT_ACTIVITY_POLICY.windowMs),
          motion: segment.motion, policy: CURRENT_ACTIVITY_POLICY
        };
      }
      const value = decide(currentInput, latest, now);
      if (status === 'available' && !value) {
        if (!anchor?.measuredAt) status = 'unknown';
        else if (now >= anchor.measuredAt + anchor.maxAgeMs) status = 'stale';
        else status = 'unknown';
      } else if (value?.slot.context === 'unknown') {
        status = 'unknown';
      }
      return {
        schemaVersion: SCHEMA_VERSION, algorithm: CURRENT_ALGORITHM, status,
        current: value && {
          ...publicSlot(value.slot), validUntil: value.validUntil
        }
      };
    },

    async history(from, to, profile) {
      const page = await readHistory(from, to);
      const slots = page.slots.map((slot) => publicHistorySlot(slot, profile));
      return {
        schemaVersion: SCHEMA_VERSION,
        algorithm: historyAlgorithm(profile),
        from, to, coverage: page.coverage, slots,
        gaps: historyGaps(slots, page.coverage)
      };
    },

    async summary(edges, signal, profile) {
      const { coverage, slots } = await readHistory(
        edges[0], edges.at(-1), signal);
      signal?.throwIfAborted();
      return {
        schemaVersion: SCHEMA_VERSION,
        algorithm: historyAlgorithm(profile),
        coverage, bins: summarize(edges, coverage,
          slots.map((slot) => publicHistorySlot(slot, profile)),
          isMovementProfile(profile), profile === 'breakdown')
      };
    },

    async signal(edges, aggregate, signal) {
      const from = edges[0];
      const to = edges.at(-1);
      const page = await readHistory(from, to, signal);
      signal?.throwIfAborted();
      const slots = page.slots.map((slot) => slot.signal).filter(Boolean);
      const result = { schemaVersion: 1, unit: 'm/s²', coverage: page.coverage };
      return aggregate
        ? { ...result, bins: summarizeSignal(edges, page.coverage, slots) }
        : { ...result, from, to, slots,
          gaps: historyGaps(slots, page.coverage) };
    },

    async currentSignal(signal) {
      const to = Math.floor(clock() / SIGNAL_SLOT_MS) * SIGNAL_SLOT_MS;
      const width = SIGNAL_BIN_COUNT * SIGNAL_BIN_MS;
      const page = await readHistory(to - SIGNAL_FRESH_MS - width,
        to, signal);
      signal?.throwIfAborted();
      const serverTime = clock();
      const slots = page.slots.map((slot) => slot.signal).filter(Boolean);
      const sample = slots.findLast(({ measuredAt }) =>
        measuredAt < to && measuredAt <= serverTime &&
        measuredAt > serverTime - SIGNAL_FRESH_MS);
      const result = { schemaVersion: SCHEMA_VERSION, unit: 'm/s²',
        serverTime, measuredAt: sample?.measuredAt ?? null };
      if (!sample) return { ...result, bins: [] };
      const start = sample.measuredAt - width;
      const edges = Array.from({ length: SIGNAL_BIN_COUNT + 1 },
        (_, index) => start + index * SIGNAL_BIN_MS);
      return { ...result, bins: summarizeSignal(edges, page.coverage, slots) };
    }
  };
}

module.exports = { createPhoneActivity };
