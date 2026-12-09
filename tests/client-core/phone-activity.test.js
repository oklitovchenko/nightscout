'use strict';

const assert = require('assert');
const { readFileSync } = require('fs');
const vm = require('vm');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const pluginBase = require('../../lib/plugins/pluginbase');
const { createFeed } = require('../../lib/client/phone-activity');
const { historyViewport, planCurrent, position, renderHistory, renderSignal } =
  require('../../lib/client/phone-activity-chart');

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const NOW = 1800000000000 + 10 * MINUTE;

function fakeRequests () {
  const sent = [];
  function request (url, headers, data) {
    const xhr = {
      url, headers, data, aborted: false,
      done (fn) { this.resolve = fn; return this; },
      fail (fn) { this.reject = fn; return this; },
      abort () { this.aborted = true; this.reject({ status: 0 }); }
    };
    sent.push(xhr);
    return xhr;
  }
  return { sent, request };
}

function respondHistory (xhr, kinds) {
  const edges = xhr.data.edges.split(',').map(Number);
  xhr.resolve({ schemaVersion: 1, coverage: { from: edges[0], to: edges.at(-1) },
    bins: kinds.map((kind, index) => ({ kind, start: edges[index],
      end: edges[index + 1] })) });
}

function signalResponse (edges, values) {
  const bins = values.map((signal, index) => {
    const start = edges[index], end = edges[index + 1];
    const { mean = null, peak = mean, measured = mean === null ? 0 : end - start } =
      signal || {};
    return { start, end, meanRmsMps2: mean, maxRmsMps2: peak,
      measuredMs: measured, missingMs: end - start - measured };
  });
  return { schemaVersion: 1, unit: 'm/s²',
    coverage: values.some(Boolean) ? { from: edges[0], to: edges.at(-1) } : null,
    bins };
}

function respondSignal (xhr, values) {
  xhr.resolve(signalResponse(xhr.data.edges.split(',').map(Number), values));
}

function respondCurrentSignal (xhr, serverTime, measuredAt, values) {
  const edges = Array.from({ length: 6 }, (_, i) =>
    measuredAt - 3 * MINUTE + i * 36000);
  xhr.resolve({ ...signalResponse(edges, values), serverTime, measuredAt });
}

const afterLayout = () => new Promise(resolve => setTimeout(resolve, 175));

describe('phone activity feed', function () {
  let now, visible, sent, feed;
  const credentials = { Authorization: 'Bearer synthetic-test-jwt' };
  const unavailable = {schemaVersion: 1, status: 'unavailable', current: null};
  const observed = (kind, measuredAt) => ({
    schemaVersion: 1,
    status: kind === 'unknown' ? 'unknown' : 'available',
    current: { kind, measuredAt, validUntil: measuredAt + 30000 }
  });

  beforeEach(function () {
    now = NOW;
    visible = true;
    const test = fakeRequests();
    sent = test.sent;
    feed = createFeed(test.request, () => {}, () => visible, () => now);
  });
  afterEach(function () { feed.sync(null); });

  it('accepts active movement for current and historical slots', async () => {
    feed.setHistoryWindow([now - HOUR, now]);
    feed.sync(credentials);
    sent[0].resolve({ schemaVersion: 1, status: 'available',
      current: { kind: 'active_motion', activity: 'unknown',
        reason: 'strong_phone_motion', measuredAt: now - 5000,
        validUntil: now + 25000 } });
    assert.equal(feed.current(), 'active_motion');

    await afterLayout();
    respondHistory(sent[1], ['active_motion']);
    assert.equal(feed.history()[0].kind, 'active_motion');
    assert.equal(feed.hasHistory(), true);
    assert.equal(feed.current(), 'active_motion');
  });

  it('requests server summaries for the exact visible cells', async () => {
    const edges = [now - 48 * HOUR, now - 3 * HOUR, now];
    feed.setHistoryWindow(edges);
    feed.sync(null);
    assert.equal(sent.length, 0);
    feed.sync(credentials);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].url.endsWith('/current'));
    assert.deepStrictEqual(sent[0].data, { movement: '1', breakdown: '1' });
    sent[0].resolve(unavailable);
    await afterLayout();
    assert.ok(sent[1].url.endsWith('/summary'));
    assert.equal(sent[1].headers, credentials);
    assert.deepStrictEqual(sent[1].data,
      { edges: edges.join(','), activeMotion: '1', movement: '1',
        breakdown: '1' });
    respondHistory(sent[1], [null, 'walk_irregular']);
    assert.deepStrictEqual(feed.history(), [{
      index: 1, start: edges[1], end: edges[2], kind: 'walk_irregular'
    }]);
    assert.equal(feed.hasHistory(), true);
    feed.setHistoryWindow([...edges]);
    await afterLayout();
    assert.equal(sent.length, 2);
  });

  it('discards a pending response when the visible cells change', async () => {
    feed.setHistoryWindow([now - HOUR, now]);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    await afterLayout();
    feed.setHistoryWindow([now - 2 * HOUR, now - HOUR, now]);
    assert.equal(sent[1].aborted, true);
    respondHistory(sent[1], ['walk']);
    assert.equal(feed.history(), null);
    feed.setHistoryWindow([now - 3 * HOUR, now - HOUR, now]);
    await afterLayout();
    assert.equal(sent.length, 3);
    respondHistory(sent[2], ['bicycle', null]);
    assert.deepStrictEqual(feed.history().map(bin => bin.kind), ['bicycle']);
  });

  it('loads RMS independently and clears old data on an empty reply', async () => {
    const edges = [now - 3 * MINUTE, now - 2 * MINUTE, now - MINUTE, now];
    feed.setHistoryWindow([edges[0], now]);
    feed.setSignalWindow(edges);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    await afterLayout();
    const rms = sent.find(xhr => xhr.url.endsWith('/signal'));
    const summary = sent.find(xhr => xhr.url.endsWith('/summary'));
    assert.equal(rms.headers, credentials);
    assert.deepStrictEqual(rms.data, { edges: edges.join(',') });
    respondHistory(summary, [null]);
    respondSignal(rms, [{ mean: 0 }, null,
      { mean: 1.25, peak: 3, measured: 10000 }]);
    assert.equal(feed.hasHistory(), false);
    assert.equal(feed.hasSignal(), true);
    assert.deepStrictEqual(feed.signal().map(bin =>
      [bin.meanRmsMps2, bin.maxRmsMps2, bin.measuredMs, bin.missingMs]),
    [[0, 0, MINUTE, 0], [null, null, 0, MINUTE], [1.25, 3, 10000, 50000]]);
    feed.setSignalWindow([edges[0] - HOUR, now]);
    assert.strictEqual(feed.signal(), null);
    await afterLayout();
    respondSignal(sent.at(-1), [null]);
    assert.equal(feed.hasSignal(), true);
    assert.equal(feed.signal()[0].measuredMs, 0);
  });

  it('keeps RMS available after an empty first reply and a temporary 404',
    async () => {
      feed.setSignalWindow([now - MINUTE, now]);
      feed.sync(credentials);
      sent[0].resolve(unavailable);
      await afterLayout();
      respondSignal(sent.at(-1), [null]);
      assert.equal(feed.hasSignal(), true);
      feed.setSignalWindow([now - 2 * MINUTE, now]);
      assert.equal(feed.hasSignal(), true);
      assert.equal(feed.signal(), null);
      await afterLayout();
      sent.at(-1).reject({ status: 404 });
      assert.equal(feed.hasSignal(), true);
      assert.equal(feed.signal(), null);
      feed.sync(null);
      assert.equal(feed.hasSignal(), false);
    });

  it('keeps RMS through a live refresh and cancels a different zoom', async () => {
    const live = () => [now - 3 * HOUR, now - HOUR, now];
    const requests = () => sent.filter(xhr => xhr.url.endsWith('/signal'));
    feed.setSignalWindow(live(), true);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    await afterLayout();
    respondSignal(requests()[0], [{ mean: 1 }, { mean: 2 }]);
    assert.equal(feed.isSignalUpdating(), false);
    const previous = feed.signal();
    now += 30000;
    feed.setSignalWindow(live(), true);
    await afterLayout();
    assert.strictEqual(feed.signal(), previous);
    assert.equal(feed.isSignalUpdating(), true);
    assert.equal(requests().length, 1);

    now += 30000;
    feed.setSignalWindow(live(), true);
    await afterLayout();
    const pending = requests()[1];
    now += 5000;
    feed.setSignalWindow(live(), true);
    assert.equal(pending.aborted, false);
    assert.strictEqual(feed.signal(), previous);
    respondSignal(pending, [{ mean: 3 }, { mean: 4 }]);
    assert.equal(feed.signal()[0].meanRmsMps2, 3);
    assert.equal(feed.signal().at(-1).end, now - 5000);

    now += MINUTE;
    feed.setSignalWindow(live(), true);
    await afterLayout();
    const obsolete = requests()[2];
    feed.setSignalWindow([now - 2 * HOUR, now], true);
    assert.equal(obsolete.aborted, true);
    respondSignal(obsolete, [{ mean: 5 }, { mean: 6 }]);
    assert.equal(feed.signal(), null);
    await afterLayout();
    respondSignal(requests()[3], [null]);
    assert.equal(feed.isSignalUpdating(), false);
    assert.equal(feed.signal()[0].measuredMs, 0);
  });

  it('updates activity history and RMS in a browser without Array.at', async () => {
    const browser = vm.createContext({
      module: { exports: {} }, setTimeout, clearTimeout
    });
    vm.runInContext('delete Array.prototype.at', browser);
    const copy = vm.runInContext('values => Array.from(values)', browser);
    assert.equal(typeof copy([]).at, 'undefined');
    vm.runInContext(readFileSync(require.resolve('../../lib/client/phone-activity'),
      'utf8'), browser);
    const requests = fakeRequests();
    sent = requests.sent;
    feed = browser.module.exports.createFeed(requests.request, () => {},
      () => visible, () => now);

    const liveEdges = () => copy([now - 2 * HOUR, now - HOUR, now]);
    const historicalSignal = () => sent.find(xhr => xhr.data.edges ===
      liveEdges().join(',') && xhr.url.endsWith('/signal'));
    feed.setHistoryWindow(liveEdges(), true);
    feed.setSignalWindow(liveEdges(), true);
    feed.setCurrentRmsVisible(true);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    await afterLayout();
    respondHistory(sent.find(xhr => xhr.url.endsWith('/summary')), ['walk', null]);
    respondSignal(historicalSignal(), [{ mean: 1 }, { mean: 2 }]);

    now += 5000;
    feed.setSignalWindow(liveEdges(), true);
    assert.equal(feed.history()[0].kind, 'walk');
    assert.equal(feed.signal()[1].meanRmsMps2, 2);
    respondCurrentSignal(sent.find(xhr => xhr.url.endsWith('/signal/current')),
      now, now - 40, [null, null, null, null, { mean: 1 }]);
    assert.equal(feed.currentRms().bins[4].meanRmsMps2, 1);

    now += MINUTE;
    feed.setSignalWindow(liveEdges(), true);
    await afterLayout();
    const pending = historicalSignal();
    now += 5000;
    feed.setSignalWindow(liveEdges(), true);
    assert.equal(pending.aborted, false);
    respondSignal(pending, [{ mean: 3 }, { mean: 4 }]);
    assert.equal(feed.signal()[1].meanRmsMps2, 4);
  });

  it('requests five server averages ending at the latest fresh RMS', () => {
    feed.setCurrentRmsVisible(true);
    feed.sync(credentials);
    sent[0].resolve(observed('walk', now - 40));
    assert.ok(sent[1].url.endsWith('/signal/current'));
    sent[1].reject({ status: 404 });
    const raw = sent[2];
    assert.ok(raw.url.endsWith('/signal'));
    const { from, to } = raw.data;
    assert.deepStrictEqual(raw.data, { from: now - MINUTE, to: now });
    raw.resolve({ from, to, schemaVersion: 1, unit: 'm/s²', slots: [
      { start: to - 5000, end: to, measuredAt: to - 40, rmsMps2: 0 },
      { start: to - 10000, end: to - 5000, measuredAt: to - 5030, rmsMps2: 8 },
      { start: to, end: to + 5000, measuredAt: to + 50, rmsMps2: 9 }
    ] });
    const summary = sent[3];
    assert.deepStrictEqual(summary.data, {
      edges: Array.from({ length: 6 }, (_, i) =>
        to - 40 - 3 * MINUTE + i * 36000).join(',')
    });
    respondSignal(summary, [{ mean: 0 }, null, { mean: 1 }, null,
      { mean: 3, peak: 8 }]);
    assert.equal(feed.currentRms().measuredAt, to - 40);
    assert.equal(feed.currentRms().start, to - 40 - 3 * MINUTE);
    assert.deepStrictEqual(feed.currentRms().bins.map(bin => bin.meanRmsMps2),
      [0, null, 1, null, 3]);
    now += MINUTE - 40;
    assert.equal(feed.currentRms(), null);

    feed.sync(credentials);
    const next = sent.findLast(xhr => xhr.url.endsWith('/signal'));
    assert.notEqual(next, raw);
    assert.equal(sent.filter(xhr => xhr.url.endsWith('/signal/current')).length, 1);
    next.resolve({ ...next.data, schemaVersion: 1, unit: 'm/s²', slots: [
      { start: next.data.to - 5000, end: next.data.to,
        measuredAt: next.data.to - 40, rmsMps2: 9 }
    ] });
    const pending = sent.at(-1);
    assert.ok(pending.data.edges);
    feed.sync(null);
    assert.equal(pending.aborted, true);
    respondSignal(pending, [{ mean: 1 }, null, null, null, { mean: 9 }]);
    assert.equal(feed.currentRms(), null);
  });

  it('keeps current RMS on server time when the browser clock changes', () => {
    let elapsed = 0;
    const serverTime = now;
    const fake = fakeRequests();
    feed = createFeed(fake.request, () => {}, () => true,
      () => now, () => elapsed);
    now += 90000;
    feed.setCurrentRmsVisible(true);
    feed.sync(credentials);
    fake.sent[0].resolve({ schemaVersion: 2, status: 'available', serverTime,
      current: { measuredAt: serverTime - 1000, receivedAt: serverTime,
        kind: 'walk' } });
    fake.sent[1].reject({ status: 405 });
    const raw = fake.sent[2];
    assert.deepStrictEqual(raw.data,
      { from: serverTime - MINUTE, to: serverTime });
    const last = { start: serverTime - 5000, end: serverTime,
      measuredAt: serverTime - 40, rmsMps2: 2 };
    raw.resolve({ ...raw.data, schemaVersion: 1, unit: 'm/s²', slots: [last] });
    const summary = fake.sent.at(-1);
    respondSignal(summary, Array(5).fill({ mean: 2 }));
    assert.equal(feed.currentRms().bins.at(-1).meanRmsMps2, 2);
    now = serverTime - 30000;
    elapsed = 20000;
    feed.sync(credentials);
    const retry = fake.sent.findLast(xhr => xhr.url.endsWith('/signal'));
    assert.equal(retry.data.to, serverTime + elapsed);
    retry.resolve({ ...retry.data, schemaVersion: 1, unit: 'm/s²',
      slots: [last] });
    assert.equal(fake.sent.filter(xhr => xhr.data.edges).length, 1);
    elapsed = MINUTE - 40;
    assert.equal(feed.currentRms(), null);
  });

  it('clears the mini chart if a bin response withdraws the anchor sample', () => {
    function resolveRaw () {
      const raw = sent.findLast(xhr => xhr.data.to !== undefined);
      const end = raw.data.to;
      raw.resolve({ ...raw.data, schemaVersion: 1, unit: 'm/s²', slots: [
        { start: end - 5000, end, measuredAt: end - 40, rmsMps2: 1 }
      ] });
    }
    feed.setCurrentRmsVisible(true);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    sent[1].reject({ status: 404 });
    resolveRaw();
    respondSignal(sent.at(-1), [null, null, null, null, { mean: 1 }]);
    assert.equal(feed.currentRms().measuredAt, now - 40);
    now += 20000;
    feed.sync(credentials);
    resolveRaw();
    const summary = sent.findLast(xhr => xhr.data.edges);
    assert.equal(feed.currentRms().measuredAt, now - 20040);
    respondSignal(summary, [null, null, { mean: 2 }, null, null]);
    assert.equal(feed.currentRms(), null);
  });

  it('uses one request for current RMS and clears an authoritative empty reply', () => {
    const newest = () => sent.findLast(xhr => xhr.url.endsWith('/signal/current'));
    feed.setCurrentRmsVisible(true);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    const initialTime = now;
    const measuredAt = now - 40000;
    respondCurrentSignal(newest(), now, measuredAt, [null, null, null, null, { mean: 4 }]);
    assert.equal(sent.length, 2);
    assert.equal(feed.currentRms().measuredAt, measuredAt);
    assert.equal(feed.currentRms().start, measuredAt - 3 * MINUTE);
    assert.equal(feed.currentRms().bins[4].meanRmsMps2, 4);
    now += 20000;
    feed.sync(credentials);
    respondCurrentSignal(newest(), initialTime, measuredAt,
      [null, null, null, null, { mean: 4 }]);
    assert.equal(feed.currentRms(), null);
    now += 20000;
    feed.sync(credentials);
    respondCurrentSignal(newest(), now, now - 100,
      [null, null, null, null, { mean: 1 }]);
    assert.equal(feed.currentRms().bins[4].meanRmsMps2, 1);
    now += 20000;
    feed.sync(credentials);
    newest().resolve({ schemaVersion: 1, unit: 'm/s²', serverTime: now,
      measuredAt: null, bins: [] });
    assert.equal(feed.currentRms(), null);
    assert.equal(sent.some(xhr => xhr.url.endsWith('/signal')), false);
  });

  it('does not restore a current RMS reply after access is revoked', () => {
    feed.setCurrentRmsVisible(true);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    const pending = sent[1];
    feed.sync(null);
    assert.equal(pending.aborted, true);
    respondCurrentSignal(pending, now, now - 100,
      [null, null, null, null, { mean: 1 }]);
    assert.equal(feed.currentRms(), null);
  });

  it('keeps the RMS deadline through malformed or delayed single replies', () => {
    feed.setCurrentRmsVisible(true);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    const requestedAt = now;
    const measuredAt = requestedAt - 1000;
    now += 10000;
    respondCurrentSignal(sent[1], requestedAt, measuredAt,
      [null, null, null, null, { mean: 1 }]);
    assert.equal(feed.currentRms().expires, requestedAt + MINUTE - 1000);
    const retained = feed.currentRms();
    now += 10000;
    feed.sync(credentials);
    respondCurrentSignal(sent[2], now, now - 100, Array(5).fill(null));
    assert.strictEqual(feed.currentRms(), retained);
    now = retained.expires;
    assert.equal(feed.currentRms(), null);
  });

  it('backs off absent RMS support independently of the icon row', async () => {
    feed.setHistoryWindow([now - HOUR, now]);
    feed.setSignalWindow([now - MINUTE, now]);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    await afterLayout();
    const all = () => sent.filter(xhr => xhr.url.endsWith('/signal'));
    all()[0].reject({ status: 404 });
    respondHistory(sent.find(xhr => xhr.url.endsWith('/summary')), ['walk']);
    feed.setSignalWindow([now - 2 * MINUTE, now]);
    await afterLayout();
    assert.equal(all().length, 1);
    assert.equal(feed.hasSignal(), false);
    assert.equal(feed.history()[0].kind, 'walk');
    now += 5 * MINUTE;
    feed.sync(credentials);
    await afterLayout();
    assert.equal(all().length, 2);
  });

  it('drops pending RMS after a zoom or credentials change', async () => {
    feed.setHistoryWindow([now - HOUR, now]);
    feed.setSignalWindow([now - MINUTE, now]);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    await afterLayout();
    const old = sent.find(xhr => xhr.url.endsWith('/signal'));
    const icons = sent.find(xhr => xhr.url.endsWith('/summary'));
    feed.setSignalWindow([now - 2 * MINUTE, now]);
    assert.equal(old.aborted, true);
    respondSignal(old, [{ mean: 2 }]);
    await afterLayout();
    const current = sent.at(-1);
    feed.sync(null);
    assert.equal(current.aborted, true);
    assert.equal(icons.aborted, true);
    respondSignal(current, [{ mean: 3 }]);
    respondHistory(icons, ['run']);
    assert.strictEqual(feed.signal(), null);
    assert.strictEqual(feed.history(), null);
  });

  it('keeps activity icons through a live refresh and clears them for a zoom',
    async () => {
      const start = now - HOUR;
      const end = now;
      const move = ms => feed.setHistoryWindow([start + ms, end + ms], true);
      const historyRequests = () => sent.filter(xhr => xhr.url.endsWith('/summary'));
      move(0);
      feed.sync(credentials);
      sent[0].resolve(unavailable);
      await afterLayout();
      respondHistory(sent[1], ['stationary']);
      now += 30000;
      move(30000);
      assert.deepStrictEqual(feed.history(), [{
        index: 0, start, end, kind: 'stationary'
      }]);
      await afterLayout();
      assert.equal(historyRequests().length, 1);

      now += 30000;
      move(MINUTE);
      await afterLayout();
      const pending = historyRequests()[1];
      now += 5000;
      move(MINUTE + 5000);
      assert.equal(pending.aborted, false);
      assert.equal(feed.history()[0].end, end);
      respondHistory(pending, ['walk']);
      assert.equal(feed.history()[0].end, end + MINUTE);
      assert.equal(feed.history()[0].kind, 'walk');

      feed.setHistoryWindow([start - HOUR, end], true);
      assert.equal(feed.history(), null);
    });

  it('keeps icons during resizes that change the number of history cells',
    async () => {
      const focusRange = 3 * HOUR;
      const scale = d3.scaleTime().domain([now - focusRange, now])
        .range([0, 712]);
      const first = historyViewport(scale, now).edges;
      feed.setHistoryWindow(first, true, focusRange);
      feed.sync(credentials);
      sent[0].resolve(unavailable);
      await afterLayout();
      respondHistory(sent[1], Array(first.length - 1).fill('walk'));
      const previous = feed.history();
      scale.range([0, 714]);
      const next = historyViewport(scale, now).edges;
      assert.equal(next.length, first.length + 1);
      assert.ok(first[0] - next[0] > MINUTE);
      feed.setHistoryWindow(next, true, focusRange);
      assert.strictEqual(feed.history(), previous);
      await afterLayout();
      assert.equal(sent[2].data.edges, next.join(','));
      respondHistory(sent[2], Array(next.length - 1).fill('bicycle'));
      assert.equal(feed.history()[0].start, next[0]);
      assert.equal(feed.history()[0].kind, 'bicycle');
    });

  it('clears movement and history immediately on access loss', async () => {
    feed.setHistoryWindow([now - HOUR, now]);
    feed.sync(credentials);
    sent[0].resolve(observed('phone_resting', now - 5000));
    assert.equal(feed.current(), 'phone_resting');
    await afterLayout();
    respondHistory(sent[1], ['walk']);
    feed.setHistoryWindow([now - 2 * HOUR, now]);
    await afterLayout();
    sent[2].reject({ status: 401 });
    assert.equal(feed.current(), null);
    assert.equal(feed.history(), null);
    assert.equal(feed.hasHistory(), false);
    respondHistory(sent[2], ['run']);
    assert.equal(feed.history(), null);
    feed.sync(credentials);
    assert.equal(sent.length, 3);
  });

  it('keeps activity until a minute has elapsed since the measurement', () => {
    const measuredAt = now - 5000;
    feed.sync(credentials);
    sent[0].resolve(observed('walk', measuredAt));
    now += 20000;
    feed.sync(credentials);
    sent[1].resolve({ schemaVersion: 1, status: 'stale', current: null });
    now += 20000;
    feed.sync(credentials);
    sent[2].resolve({ schemaVersion: 1, status: 'unknown', current: null });
    now = measuredAt + MINUTE - 1;
    assert.equal(feed.current(), 'walk');
    now++;
    assert.equal(feed.current(), 'disconnected');
    now += 5000;
    feed.sync(credentials);
    sent[3].resolve(observed('run', now - 1000));
    assert.equal(feed.current(), 'run');
  });

  it('disconnects three minutes after the original receipt',
    () => {
      const measuredAt = now - 8000;
      const receivedAt = now - 1000;
      const sample = { kind: 'motion_high', measuredAt, receivedAt };
      feed.sync(credentials);
      sent[0].resolve({ schemaVersion: 2, serverTime: now, status: 'available',
        current: sample });
      assert.equal(feed.current(), 'motion_high');
      now += 120000;
      feed.sync(credentials);
      sent[1].resolve({ schemaVersion: 2, serverTime: now, status: 'available',
        current: sample });
      now = receivedAt + 3 * MINUTE - 1;
      assert.equal(feed.current(), 'motion_high');
      now++;
      assert.equal(feed.current(), 'disconnected');
    });

  it('accepts fresh schema 1 after rollback without refreshing old samples',
    () => {
      const measuredAt = now - 50000;
      const current = { kind: 'motion_high', measuredAt,
        receivedAt: now - 1000 };
      const poll = response => {
        now += 20000;
        feed.sync(credentials);
        sent.at(-1).resolve(response);
      };
      feed.sync(credentials);
      sent[0].resolve({ schemaVersion: 2, serverTime: now,
        status: 'available', current });
      poll(observed('walk', measuredAt));
      assert.equal(feed.current(), 'motion_high');
      poll(observed('walk', measuredAt + 5000));
      assert.equal(feed.current(), 'motion_high');
      const freshAt = now + 15000;
      poll(observed('run', freshAt));
      assert.equal(feed.current(), 'run');
      poll(observed('run', freshAt));
      poll({ schemaVersion: 2, serverTime: now + 20000,
        status: 'stale', current: null });
      now = freshAt + MINUTE - 1;
      assert.equal(feed.current(), 'run');
      now++;
      assert.equal(feed.current(), 'disconnected');
    });

  it('accepts corrected measurement times by first receipt in schema 2', () => {
    const original = { kind: 'motion_high', measuredAt: now - 8000,
      receivedAt: now - 1000 };
    const poll = current => {
      feed.sync(credentials);
      sent.at(-1).resolve({ schemaVersion: 2, serverTime: now,
        status: 'available', current });
    };
    poll(original);
    now += 20000;
    const corrected = { kind: 'stationary',
      measuredAt: original.measuredAt - 40000, receivedAt: now - 1000 };
    poll(corrected);
    assert.equal(feed.current(), 'stationary');
    now += 20000;
    poll(original);
    assert.equal(feed.current(), 'stationary');
    now += 20000;
    poll({ ...corrected, receivedAt: now - 1000 });
    now = corrected.receivedAt + 3 * MINUTE - 1;
    assert.equal(feed.current(), 'stationary');
    now++;
    assert.equal(feed.current(), 'disconnected');
  });

  it('keeps a detailed unclassified observation connected until it expires',
    () => {
      feed.sync(credentials);
      sent[0].resolve({ schemaVersion: 2, serverTime: now, status: 'available',
        current: { kind: 'walk', measuredAt: now, receivedAt: now } });
      now += 20000;
      const sample = { kind: null, measuredAt: now - 5000, receivedAt: now };
      feed.sync(credentials);
      sent[1].resolve({ schemaVersion: 2, serverTime: now, status: 'unknown',
        current: sample });
      assert.strictEqual(feed.current(), null);
      now += 120000;
      feed.sync(credentials);
      sent[2].resolve({ schemaVersion: 2, serverTime: now, status: 'unknown',
        current: sample });
      now = sample.receivedAt + 3 * MINUTE - 1;
      assert.strictEqual(feed.current(), null);
      now++;
      assert.equal(feed.current(), 'disconnected');
    });

  it('uses server time for revisions without extending the same receipt',
    () => {
      const sample = { measuredAt: now - 4000, receivedAt: now - 1000 };
      const poll = (status, current, serverTime = now) => {
        feed.sync(credentials);
        sent.at(-1).resolve({ schemaVersion: 2, serverTime, status,
          current: current && { ...sample, ...current } });
      };
      poll('available', { kind: 'walk',
        inference: { method: 'continuity', evidenceAt: now - 25000 } });
      assert.equal(feed.current(), 'walk');
      now += 20000;
      poll('unknown', { kind: null, lastKnown: { kind: 'walk',
        measuredAt: now - 45000 } });
      assert.strictEqual(feed.current(), null);
      const withdrawnAt = now;
      for (const serverTime of [withdrawnAt - 1, withdrawnAt]) {
        now += 20000;
        poll('available', { kind: 'walk' }, serverTime);
        assert.strictEqual(feed.current(), null);
      }
      now += 20000;
      poll('available', { kind: 'run' });
      assert.equal(feed.current(), 'run');
      now += 20000;
      poll('stale', null, withdrawnAt);
      assert.equal(feed.current(), 'run');
      now = sample.receivedAt + 3 * MINUTE - 1;
      assert.equal(feed.current(), 'run');
      now = sample.receivedAt + 3 * MINUTE;
      assert.equal(feed.current(), 'disconnected');
    });

  it('withdraws on a newer conflict using the earlier trustworthy receipt',
    () => {
      const older = { measuredAt: now - 24000, receivedAt: now - 19000 };
      const known = { measuredAt: now - 4000, receivedAt: now - 1000 };
      const poll = (status, current, serverTime = now) => {
        feed.sync(credentials);
        sent.at(-1).resolve({ schemaVersion: 2, serverTime, status, current });
        now += 20000;
      };
      poll('available', { ...known, kind: 'walk' });
      const seenAt = now;
      poll('unknown', { ...older, kind: null, reason: 'unresolved_motion' });
      const conflict = { ...older, kind: null, reason: 'conflict' };
      poll('unknown', conflict, seenAt - 1);
      assert.equal(feed.current(), 'walk');
      const withdrawnAt = now;
      poll('unknown', conflict);
      assert.strictEqual(feed.current(), null);
      poll('available', { ...known, kind: 'walk' }, withdrawnAt);
      assert.strictEqual(feed.current(), null);
      poll('available', { ...known, kind: 'walk' });
      assert.strictEqual(feed.current(), null);
      poll('available', { ...older, kind: 'walk' });
      poll('unknown', { ...conflict, receivedAt: older.receivedAt + 10000 });
      assert.strictEqual(feed.current(), null);
      now = older.receivedAt + 3 * MINUTE - 1;
      assert.strictEqual(feed.current(), null);
      now++;
      assert.equal(feed.current(), 'disconnected');
      poll('available', {
        kind: 'run', measuredAt: now - 4000, receivedAt: now - 1000
      });
      assert.equal(feed.current(), 'run');
    });

  it('withdraws an invalid slot when the report receipt is shared', () => {
    const measuredAt = now - 6000;
    const receivedAt = now - 1000;
    feed.sync(credentials);
    sent[0].resolve({ schemaVersion: 2, serverTime: now, status: 'available',
      current: { measuredAt, receivedAt, kind: 'walk' } });
    assert.equal(feed.current(), 'walk');
    now += 20000;
    feed.sync(credentials);
    sent[1].resolve({ schemaVersion: 2, serverTime: now, status: 'unknown',
      current: { measuredAt: measuredAt - 5000, receivedAt,
        kind: null, reason: 'conflict' } });
    assert.strictEqual(feed.current(), null);
    now = receivedAt + 3 * MINUTE;
    assert.equal(feed.current(), 'disconnected');
  });

  it('rejects reordered observations around unavailable and disabled states',
    () => {
      const sample = { measuredAt: now - 4000, receivedAt: now - 1000 };
      const poll = (status, current, serverTime = now) => {
        feed.sync(credentials);
        sent.at(-1).resolve({ schemaVersion: 2, serverTime, status, current });
        now += 20000;
      };
      poll('available', { ...sample, kind: 'walk' });
      const unavailableAt = now;
      poll('unavailable', null);
      poll('available', { ...sample, kind: 'run' }, unavailableAt - 1);
      assert.equal(feed.current(), 'walk');
      const disabledAt = now;
      poll('disabled', null);
      poll('available', { ...sample, kind: 'walk' }, disabledAt - 1);
      assert.strictEqual(feed.current(), null);
      poll('available', { measuredAt: now - 4000, receivedAt: now - 1000,
        kind: 'stationary' });
      assert.equal(feed.current(), 'stationary');
    });

  it('keeps concrete history when an intensity band has the most time',
    async () => {
      const edges = Array.from({ length: 6 }, (_, i) => now - (5 - i) * MINUTE);
      feed.setHistoryWindow(edges);
      feed.sync(credentials);
      sent[0].resolve(unavailable);
      await afterLayout();
      const bins = [
        { kind: 'motion_high', kindMs: {
          walk: 14000, bicycle: 12000, motion_high: 34000
        } },
        { kind: 'transport', kindMs: { vehicle: 28000, transport: 16000 } },
        { kind: 'phone_resting', kindMs: { phone_resting: 47000, walk: 13000 } },
        { kind: null, kindMs: { mixed: 60001 },
          movementMs: { low: 0, moderate: 0, high: 15000 } },
        { kind: null, kindMs: {} }
      ].map((bin, index) => ({
        ...bin, start: edges[index], end: edges[index + 1]
      }));
      sent[1].resolve({ schemaVersion: 1, bins });
      assert.deepStrictEqual(feed.history().map(bin => ({
        index: bin.index, kind: bin.kind, classes: bin.kindDurations
      })), [
        { index: 0, kind: null,
          classes: [['walk', 14000], ['bicycle', 12000]] },
        { index: 1, kind: 'transport',
          classes: [['vehicle', 28000], ['transport', 16000]] },
        { index: 2, kind: null, classes: [['walk', 13000]] }
      ]);
    });

  it('keeps resting phones, intensity bands and unknown classes out of history',
    async () => {
      const start = now - HOUR;
      const kinds = ['unknown', 'mixed', null,
        'motion_low', 'motion_moderate', 'motion_high', 'phone_resting'];
      const edges = Array.from({ length: kinds.length + 1 },
        (_, i) => start + i * HOUR / kinds.length);
      feed.setHistoryWindow(edges);
      feed.sync(credentials);
      sent[0].resolve(unavailable);
      await afterLayout();
      const movementMs = { low: 0, moderate: 0, high: 15000 };
      const bins = kinds
        .map((kind, index) => ({ start: edges[index], end: edges[index + 1],
          kind, ...(index >= 2 ? { movementMs } : {}) }));
      sent[1].resolve({ schemaVersion: 1, bins });
      assert.deepStrictEqual(feed.history(), []);
      assert.equal(feed.hasHistory(), false);
    });

  it('rejects older evidence and keeps the deadline on a repeated sample',
    () => {
      const requests = fakeRequests();
      const measuredAt = now - 10000;
      let elapsed = 0;
      feed = createFeed(requests.request, () => {}, () => true, () => now,
        () => elapsed);
      feed.sync(credentials);
      requests.sent[0].resolve(observed('walk', measuredAt));
      now -= 2 * MINUTE;
      elapsed = 20000;
      feed.sync(credentials);
      requests.sent[1].resolve(observed('walk', measuredAt));
      elapsed = 40000;
      feed.sync(credentials);
      requests.sent[2].resolve(observed('run', measuredAt - 5000));
      elapsed = 49999;
      assert.equal(feed.current(), 'walk');
      elapsed++;
      assert.equal(feed.current(), 'disconnected');
    });

  it('keeps fresh unknown observations distinct from disconnection', () => {
    feed.sync(credentials);
    sent[0].resolve(observed('walk', now - 5000));
    now += 20000;
    feed.sync(credentials);
    const measuredAt = now - 1000;
    sent[1].resolve(observed('unknown', measuredAt));
    assert.strictEqual(feed.current(), null);
    now = measuredAt + MINUTE - 1;
    assert.strictEqual(feed.current(), null);
    now++;
    assert.equal(feed.current(), 'disconnected');
  });

  it('keeps the connection indicator hidden while the API is unavailable',
    () => {
    feed.sync(credentials);
    sent[0].reject({ status: 404 });
    now += 5 * MINUTE;
    assert.equal(feed.current(), null);
    feed.sync(credentials);
    sent[1].resolve(unavailable);
    now += 3 * MINUTE - 1;
    assert.equal(feed.current(), null);
    now++;
    assert.equal(feed.current(), 'disconnected');
    feed.sync(null);
    assert.equal(feed.current(), null);
  });

  it('signals lost connection during initial 503s and timeouts', () => {
    feed.sync(credentials);
    sent[0].reject({ status: 503 });
    now += 20000;
    feed.sync(credentials);
    sent[1].reject({ status: 0 });
    now += 159999;
    assert.equal(feed.current(), null);
    now++;
    assert.equal(feed.current(), 'disconnected');
    feed.sync(credentials);
    sent[2].resolve(observed('run', now - 1000));
    assert.equal(feed.current(), 'run');
  });

  it('redraws the disconnected glyph at expiry without another poll', () => {
    const setTimeout = global.setTimeout;
    const clearTimeout = global.clearTimeout;
    let timeout, calls = 0;
    global.setTimeout = (callback, ms) => { timeout = { callback, ms }; };
    global.clearTimeout = () => { timeout = null; };
    try {
      const requests = fakeRequests();
      feed = createFeed(requests.request, () => { calls++; }, () => true,
        () => now);
      feed.sync(credentials);
      const measuredAt = now - 15000;
      requests.sent[0].resolve(observed('walk', measuredAt));
      const before = calls;
      assert.equal(timeout.ms, 45000);
      now = measuredAt + MINUTE;
      timeout.callback();
      assert.equal(calls, before + 1);
      assert.equal(feed.current(), 'disconnected');
    } finally {
      feed.sync(null);
      global.setTimeout = setTimeout;
      global.clearTimeout = clearTimeout;
    }
  });

  it('waits for visibility and retries a temporarily failed summary', async () => {
    feed.setHistoryWindow([now - HOUR, now]);
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    visible = false;
    await afterLayout();
    assert.equal(sent.length, 1);
    visible = true;
    feed.sync(credentials);
    await afterLayout();
    assert.equal(sent.length, 2);
    sent[1].reject({ status: 503 });
    feed.sync(credentials);
    assert.equal(sent.length, 2);
    now += 20000;
    feed.sync(credentials);
    await afterLayout();
    assert.deepStrictEqual(sent[3].data, sent[1].data);
  });

  it('removes cached history as soon as reporting is disabled', async () => {
    feed.setHistoryWindow([now - HOUR, now]);
    feed.sync(credentials);
    sent[0].resolve(observed('walk', now - 5000));
    await afterLayout();
    respondHistory(sent[1], ['run']);
    assert.equal(feed.history().length, 1);
    now += 20000;
    feed.sync(credentials);
    sent[2].resolve({ schemaVersion: 1, status: 'disabled', current: null });
    assert.equal(feed.history(), null);
    assert.equal(feed.hasHistory(), false);
    assert.equal(feed.current(), null);
    feed.sync(credentials);
    assert.equal(sent.length, 3);
    now += MINUTE;
    assert.equal(feed.current(), null);
  });

  it('polls by elapsed time after the local clock moves backwards', () => {
    const requests = fakeRequests();
    let elapsed = 0;
    feed = createFeed(requests.request, () => {}, () => true, () => now,
      () => elapsed);
    feed.sync(credentials);
    requests.sent[0].resolve(unavailable);
    now -= 2 * MINUTE;
    elapsed = 19999;
    feed.sync(credentials);
    assert.equal(requests.sent.length, 1);
    elapsed = 24999;
    feed.sync(credentials);
    assert.ok(requests.sent[1].url.endsWith('/current'));
  });
});

describe('phone activity on the chart', function () {
  it('draws colored RMS bars, marks partial intervals and leaves gaps', () => {
    const env = createSecureDOM('<div><svg><g></g></svg>' +
      '<div class="details" hidden></div></div>');
    const layer = d3.select(env.document.querySelector('g'));
    const details = d3.select(env.document.querySelector('.details'));
    const scale = d3.scaleLinear().domain([0, 6 * MINUTE]).range([0, 180]);
    const bins = [0, 0.2, 2, 6, null, 1.25].map((mean, index) => {
      const measuredMs = mean === null ? 0 : index === 2 ? 30000 : MINUTE;
      return { start: index * MINUTE, end: (index + 1) * MINUTE,
        meanRmsMps2: mean, maxRmsMps2: mean === null ? null : mean + 1,
        measuredMs, missingMs: MINUTE - measuredMs };
    });
    const uk = require('../../translations/uk_UA.json');
    const draw = (data, awaitingWindow) => renderSignal(layer, data, scale,
      6 * MINUTE, 20, 50, label => uk[label] || label, 'uk', details,
      awaitingWindow);
    draw(bins);
    const marks = layer.selectAll('.activity-signal-bin').nodes();
    assert.deepStrictEqual(marks.map(node => node.getAttribute('data-intensity')),
      ['quiet', 'low', 'moderate', 'high', 'low']);
    const bars = layer.selectAll('.activity-signal-bar').nodes();
    assert.deepStrictEqual(bars.map(node => +node.getAttribute('x')),
      [1, 31, 61, 91, 151]);
    assert.equal(+bars[0].getAttribute('height'), 1);
    assert.ok(+bars[2].getAttribute('height') > +bars[1].getAttribute('height'));
    assert.ok(+bars[3].getAttribute('height') > +bars[2].getAttribute('height'));
    assert.equal(layer.selectAll('.activity-signal-partial').size(), 1);
    assert.match(marks[4].getAttribute('aria-label'), /1,25 м\/с²/);
    assert.match(marks[2].getAttribute('aria-label'), /50%/);
    marks[2].focus();
    assert.equal(details.attr('hidden'), null);
    draw(bins.slice(0, 3));
    assert.equal(marks[2].getAttribute('data-intensity'), 'moderate');
    draw([]);
    assert.equal(layer.select('.activity-signal-bar').empty(), true);
    assert.equal(layer.select('.activity-signal-bin').empty(), true);
    assert.match(layer.select('.activity-signal-label').text(), /Немає вимірів/);
    assert.notEqual(details.attr('hidden'), null);
    draw([], true);
    assert.match(layer.select('.activity-signal-label').text(), /Очікуємо виміри/);
  });

  it('keeps history icons and RMS visible when the chart shrinks',
    () => {
      const env = createSecureDOM('<!doctype html><html><body></body></html>');
      const state = installDomGlobals(env);
      try {
        const client = makeChart(d3, env.window, 'mg/dl', {
          width: 800, height: 190
        });
        const { chart } = client;
        const before = chart.context.attr('transform');
        let edges;
        let iconEdges;
        let hasHistory = false;
        let bins = [];
        const icon = () => env.document.querySelector('.focus-activity svg');
        client.phoneActivity = {
          current: () => null, hasHistory: () => hasHistory,
          history: () => hasHistory && iconEdges ? [{
            index: 1, start: iconEdges[1], end: iconEdges[2], kind: 'walk'
          }] : null,
          hasSignal: () => true, signal: () => bins,
          setHistoryWindow: next => { iconEdges = next; },
          setSignalWindow: next => { edges = next; }
        };
        chart.refreshActivity();
        const originalHeight = chart.signalHeight;
        assert.equal(originalHeight, 40);
        assert.ok(edges.length > 2 && edges.length <= 193);
        assert.equal(chart.activityHeight, 0);
        assert.notEqual(chart.context.attr('transform'), before);
        const label = () => env.document.querySelector('.focus-signal text');
        assert.match(label().textContent, /No accelerometer measurements/);
        assert.equal(env.document.querySelector('.chart-context .focus-signal'),
          null);
        hasHistory = true;
        chart.refreshActivity();
        assert.equal(chart.activityHeight, 40);
        assert.equal(chart.signalHeight, 39);
        assert.equal(+icon().getAttribute('height'), 40);
        const width = chart.xScale.range()[1];
        client.layout.width = 390;
        client.layout.height = 145;
        bins = null;
        chart.update(false);
        assert.ok(chart.xScale.range()[1] < width);
        assert.ok(chart.signalHeight > 0);
        assert.ok(edges.length > 2);
        assert.match(label().textContent, /Waiting for accelerometer/);
        assert.ok(chart.activityHeight > 0 && chart.activityHeight < 40);
        assert.equal(+icon().getAttribute('height'), chart.activityHeight);
        assert.equal(env.document.querySelector('.focus-signal .activity-signal-bar'),
          null);
        client.layout.height = 92;
        chart.update(false);
        assert.ok(chart.signalHeight > 0);
        assert.ok(chart.activityHeight > 0);
        assert.equal(+icon().getAttribute('height'), chart.activityHeight);
        assert.ok(env.document.querySelector('.focus-signal .activity-signal-baseline'));
        assert.equal(label().textContent, 'RMS');
      } finally {
        restoreDomGlobals(state);
      }
    });

  function mountPills (env, client) {
    const $ = env.window.$;
    const cloud = env.document.querySelector('.activity-cloud');
    const pills = $(cloud).find('.activity-cloud-pills');
    const plugins = pluginBase($('.majorPills'), $('.minorPills'), $(), $(),
      client.tooltip, null, value => value, pills);
    const iob = { name: 'iob', pluginType: 'pill-major' };
    const cob = { name: 'cob', pluginType: 'pill-minor' };
    const show = (plugin, value) => plugins.updatePillText(plugin, {
      label: plugin.name.toUpperCase(), value,
      info: [{ label: 'Amount', value }]
    });
    show(iob, '1.25U');
    show(cob, '16g');
    cloud.getBoundingClientRect = () => ({ width: 165, height: 68 });
    return { cloud, iob, pills, show };
  }

  it('clips the requested window to the visible historical cutoff', () => {
    const from = NOW;
    const split = d3.scaleTime()
      .domain([from, from + 4 * MINUTE, from + 2 * HOUR])
      .range([0, 168, 280]);
    assert.deepStrictEqual(historyViewport(split, from + 4 * MINUTE).edges,
      [from, from + MINUTE, from + 2 * MINUTE, from + 3 * MINUTE,
        from + 4 * MINUTE]);
    assert.deepStrictEqual(historyViewport(split, from + MINUTE).edges,
      [from, from + MINUTE]);
    const signal = historyViewport(split, from + MINUTE + 1000, 8);
    assert.equal(signal.left, 0);
    assert.equal(signal.edges[0], from);
    assert.equal(signal.edges.at(-1), from + MINUTE + 1000);
    assert.ok(signal.edges.every((edge, i, edges) => !i || edge > edges[i - 1]));
  });

  it('plots UTC intervals on the glucose scale in live and retro views', () => {
    const env = createSecureDOM('<!doctype html><html><body></body></html>');
    const state = installDomGlobals(env);
    try {
      const client = makeChart(d3, env.window, 'mg/dl', { width: 800 });
      const { chart } = client;
      client.settings.showForecast = 'test';
      client.sbx.pluginBase.forecastPoints.test = [0, 10, 20].map(minutes => ({
        mills: client.now + minutes * MINUTE, mgdl: 120, type: 'forecast',
        forecastType: 'test'
      }));
      let activityEdges, signalEdges;
      client.phoneActivity = {
        current: () => null, hasHistory: () => true, hasSignal: () => true,
        setHistoryWindow: edges => { activityEdges = edges; },
        setSignalWindow: edges => { signalEdges = edges; },
        history: () => activityEdges.slice(0, -1).map((start, i) => ({
          index: i, start, end: activityEdges[i + 1], kind: 'walk'
        })),
        signal: () => signalEdges.slice(0, -1).map((start, i) => ({
          start, end: signalEdges[i + 1], meanRmsMps2: 1, maxRmsMps2: 2,
          measuredMs: signalEdges[i + 1] - start, missingMs: 0
        }))
      };
      const check = () => {
        assert.equal(signalEdges.at(-1), activityEdges.at(-1));
        assert.equal(signalEdges[0], +chart.xScale.domain()[0]);
        const start = activityEdges[1];
        const end = activityEdges[2];
        const timestamp = Math.floor((start + end) / 2);
        client.entries = [{ mills: timestamp, mgdl: 120, type: 'sgv' }];
        client.renderer.addFocusCircles();
        const dotX = +chart.focus.select('.entry-dot').attr('cx');
        const icon = env.document.querySelectorAll('.focus-activity [role="img"]')[1];
        const iconX = +icon.getAttribute('transform').split(/[,(]/)[1];
        const i = signalEdges.findIndex(edge => edge > timestamp) - 1;
        const ruler = env.document.querySelectorAll(
          '.focus-signal .activity-history-hit')[i];
        const left = +ruler.getAttribute('x');
        const right = left + +ruler.getAttribute('width');
        assert.equal(dotX, chart.xScale(timestamp));
        assert.ok(Math.abs(dotX - iconX) < 0.001);
        assert.equal(left, chart.xScale(signalEdges[i]));
        assert.equal(right, chart.xScale(signalEdges[i + 1]));
        assert.ok(left <= dotX && dotX < right);
      };
      chart.update(false);
      assert.equal(chart.xScale.domain().length, 3);
      check();
      client.focusRangeMS = HOUR;
      client.layout.width = 390;
      chart.update(false);
      check();
      const end = client.now - 4 * HOUR;
      chart.theBrush.call(chart.brush.move,
        [end - HOUR, end].map(chart.xScale2));
      chart.update(false);
      assert.equal(chart.inRetroMode(), true);
      assert.ok(Math.abs(activityEdges.at(-1) - end) <= 5000);
      check();
    } finally {
      restoreDomGlobals(state);
    }
  });

  it('keeps two visual pixels between marks as each time window changes', () => {
    const end = NOW;
    const scale = d3.scaleTime().range([0, 649]);
    for (const hours of [1, 3, 48]) {
      scale.domain([end - hours * HOUR, end]);
      const { edges, left } = historyViewport(scale, end);
      assert.equal(edges.length, 16);
      assert.equal(left, 19);
      assert.equal(edges.at(-1), end);
      assert.ok(Math.abs(edges[1] - edges[0] - hours * HOUR * 42 / 649) < 2);
    }
    scale.domain([end - 56 * HOUR, end]).range([0, 16000]);
    const wide = historyViewport(scale, end);
    assert.equal(wide.edges.length, 193);
    assert.ok(end - wide.edges[0] <= 48 * HOUR);
  });

  it('uses the gap between forecasts when the pills fit', () => {
    const forecast = (a, b) => [{ x: 100, y: a }, { x: 340, y: b }];
    const spot = position([forecast(70, 85), forecast(150, 132)],
      360, 200, 100, 110);
    assert.ok(spot.x > 110);
    assert.ok(spot.y > 90 && spot.y < 127);
    const crowded = [17, 39, 61, 83].map(y =>
      [{ x: 0, y }, { x: 400, y }]);
    assert.equal(position(crowded, 400, 100, 100, 10), null);
  });

  it('keeps forecast mark edges clear of the badge', () => {
    const spot = position([[{ x: 149, y: 169 }]],
      300, 200, 40, 100, 40, true);
    assert.equal(spot.x, 108);
    assert.ok(spot.y + 20 < 166);
  });

  it('uses a single row above the forecast before allowing overlap', () => {
    const chart = {
      xScale: d3.scaleTime().domain([0, 100, 200]),
      yScale: value => value,
      focusHeight: 154
    };
    const client = { sbx: { scaleEntry: point => point.y } };
    const layouts = [{ row: false, width: 120, height: 70 },
      { row: true, width: 220, height: 40 }];
    const forecast = levels => () => levels.flatMap(y =>
      [100, 200].map(mills => ({ mills, y, forecastType: y })));
    chart.getForecastData = forecast([65, 99, 130]);
    const row = planCurrent(layouts, chart, client, 100, 400, true);
    assert.equal(row.layout.row, true);
    assert.equal(row.forecastWidth, 261);
    assert.ok(row.placement.y + row.layout.height / 2 < 65);

    chart.focusHeight = 230;
    const column = planCurrent(layouts, chart, client, 100, 400, true);
    assert.equal(column.layout.row, false);
    assert.equal(column.forecastWidth, 170);

    chart.focusHeight = 100;
    chart.getForecastData = forecast([17, 39, 61, 83]);
    const fallback = planCurrent(layouts, chart, client, 100, 400, true);
    assert.equal(fallback.overlaps, true);
    assert.equal(fallback.layout.row, true);
    assert.ok(fallback.placement.y - fallback.layout.height / 2 >= 0);
    assert.ok(fallback.placement.y + fallback.layout.height / 2 <= 100);
  });

  it('lifts a tall icon when its pills clear the forecast independently',
    () => {
      const chart = {
        xScale: d3.scaleTime().domain([0, 100, 200]),
        yScale: value => value,
        focusHeight: 150,
        getForecastData: () => [
          { mills: 100, y: 98, forecastType: 'test' },
          { mills: 200, y: 60, forecastType: 'test' }
        ]
      };
      const client = { sbx: { scaleEntry: point => point.y } };
      const layouts = [{
        row: true, width: 280, height: 80,
        parts: [{ left: 0, right: 80, top: 0, bottom: 80 },
          { left: 84, right: 280, top: 24, bottom: 56 }]
      }];
      const plan = planCurrent(layouts, chart, client, 100, 400, true);
      assert.equal(plan.overlaps, false);
      assert.ok(plan.placement.y - 40 >= 0);
      assert.ok(plan.placement.y + 16 <= 58);
    });
  it('anchors the divider and keeps the pills in view on small screens', () => {
    const env = createSecureDOM('<!doctype html><html><body></body></html>');
    const state = installDomGlobals(env);
    try {
      const client = makeChart(d3, env.window, 'mg/dl', { width: 900 });
      const { chart } = client;
      client.settings.showForecast = 'test';
      client.sbx.pluginBase.forecastPoints.test = ['IOB', 'COB']
        .flatMap((forecastType, i) => Array.from({ length: 7 }, (_, j) => ({
          mills: client.now + j * 10 * MINUTE,
          mgdl: i ? 140 + j : 140 - j, type: 'forecast', forecastType
        })));
      client.phoneActivity = {
        current: () => 'walk', hasHistory: () => false,
        history: () => null, setHistoryWindow: () => {}
      };
      const { cloud, pills } = mountPills(env, client);
      env.document.body.insertAdjacentHTML('beforeend',
        '<div class="primary">' +
        '<span class="pill delta" ' +
        'style="font-size: 24px; line-height: 29px"></span>' +
        '<span class="pill timeago" ' +
        'style="font-size: 20px; line-height: 23px"></span></div>');
      const detail = env.document.querySelector('.primary .delta');
      const iob = pills.find('.iob')[0];
      const cob = pills.find('.cob')[0];
      const overview = chart.xScale2(client.now - HOUR);
      const future = client.now + 30 * MINUTE;
      for (const hours of [2, 12, 48]) {
        client.focusRangeMS = hours * HOUR;
        chart.update(false);
        const divider = +chart.focus.select('.now-line').attr('x1');
        assert.equal(divider, 694);
        assert.equal(chart.xScale2(client.now - HOUR), overview);
        assert.equal(+chart.xScale.invert(chart.xScale(future)), future);
        assert.equal(chart.xScaleBasals(future), chart.xScale(future));
        const ticks = chart.xAxis.tickValues();
        assert.ok(ticks.some(tick => +tick > client.now));
        assert.ok(ticks.every(tick =>
          chart.xScale(tick) >= 30 && chart.xScale(tick) <= 870));
      }

      client.entries = [
        { mills: client.now - MINUTE, mgdl: 110, type: 'sgv', color: 'grey' },
        { mills: client.now, mgdl: 120, type: 'sgv', color: 'grey' }
      ];
      client.renderer.addFocusCircles();
      assert.equal(chart.focus.select('clipPath.plot-clip rect').attr('width'),
        '900');
      assert.ok(chart.focus.selectAll('.forecast-dot').nodes().some(node =>
        +node.getAttribute('cx') > 694));

      assert.equal(cloud.hidden, false);
      assert.equal(iob.style.fontSize, '24px');
      assert.equal(iob.style.lineHeight, '29px');
      assert.equal(cob.style.fontSize, '20px');
      assert.equal(cob.style.lineHeight, '23px');
      client.layout.width = 390;
      detail.style.fontSize = '14px';
      detail.style.lineHeight = '17px';
      chart.update(false);
      assert.equal(iob.style.fontSize, '14px');
      assert.equal(iob.style.lineHeight, '17px');
      assert.ok(parseFloat(cloud.style.left) + 165 <= 390);
      assert.ok(parseFloat(cloud.style.top) + 68 <= chart.focusHeight);
      assert.equal(pills.find('.iob em').text(), '1.25U');
      assert.equal(+chart.focus.select('.now-line').attr('x1'), 184);
    } finally {
      restoreDomGlobals(state);
    }
  });

  it('shows up to two concrete activities and keeps their durations', () => {
    const env = createSecureDOM('<svg><g></g></svg>');
    const layer = d3.select(env.document.querySelector('g'));
    const scale = d3.scaleLinear().domain([0, 5 * MINUTE]).range([0, 210]);
    const bins = [{ index: 1, start: MINUTE, end: 2 * MINUTE, kind: null,
      kindDurations: [['bicycle', 27000], ['walk', 27000], ['run', 1]] }];
    const draw = () => renderHistory(layer, bins, scale, 5 * MINUTE, 30,
      label => label);
    const mark = () => layer.select('[role="img"]').node();
    const images = () => Array.from(mark().querySelectorAll('image, use'))
      .flatMap(node => {
        const href = node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
        return href ? [[href.split('/').pop(),
          Number(node.parentNode.getAttribute('x')),
          Number(node.parentNode.getAttribute('width'))]] : [];
      });
    const label = 'Cycling · 27 sec, Walking · 27 sec, Running · 0.001 sec';
    draw();
    assert.deepStrictEqual(images(),
      [['bicycle.svg', -20, 19], ['walk.svg', 1, 19]]);
    assert.equal(mark().getAttribute('aria-label'), label);
    assert.equal(mark().querySelector('title').textContent, label);
    scale.range([0, 180]);
    draw();
    assert.deepStrictEqual(images(), [['bicycle.svg', -17, 34]]);
    assert.equal(mark().getAttribute('aria-label'), label);
    scale.range([0, 210]);
    draw();
    assert.equal(images().length, 2);
    bins[0].kind = 'bicycle';
    bins[0].kindDurations[0][1] = 31000;
    draw();
    assert.deepStrictEqual(images(), [['bicycle.svg', -20, 40]]);
    assert.match(mark().getAttribute('aria-label'), /Cycling · 31 sec/);
    bins[0].kind = null;
    bins[0].kindDurations = [['walk', 24000], ['walk_irregular', 18000],
      ['bicycle', 16000]];
    draw();
    assert.deepStrictEqual(images(),
      [['walk.svg', -20, 19], ['bicycle.svg', 1, 19]]);
    assert.match(mark().getAttribute('aria-label'), /Irregular walking · 18 sec/);

    bins[0].kind = 'bicycle';
    draw();
    assert.deepStrictEqual(images(), [['bicycle.svg', -20, 40]]);
  });

  it('keeps live activity separate from the history and forecast pills', () => {
    const env = createSecureDOM('<!doctype html><html><body></body></html>');
    const state = installDomGlobals(env);
    try {
      const client = makeChart(d3, env.window);
      const { chart } = client;
      const overview = env.document.querySelector('.chart-context');
      const before = chart.contextHeight;
      const initialNow = client.now;
      let overviewEnd = initialNow;
      client.dataExtent = () => [new Date(overviewEnd - 48 * HOUR),
        new Date(overviewEnd)];
      let kind = 'walk';
      const old = initialNow - 3 * MINUTE;
      const averages = [0, null, null, null, 6];
      let rms = { start: old, measuredAt: initialNow,
        bins: averages.map((meanRmsMps2, index) => ({
          start: old + index * 36000, end: old + (index + 1) * 36000,
          meanRmsMps2, measuredMs: meanRmsMps2 === null ? 0 : 36000,
          missingMs: meanRmsMps2 === null ? 36000 : 0
        })) };
      let bins = [];
      client.phoneActivity = {
        current: () => kind, hasHistory: () => true, history: () => bins,
        currentRms: () => rms,
        setHistoryWindow: edges => {
          bins = (edges || []).slice(0, -1).map((start, index) => ({
            index, start, end: edges[index + 1],
            kind: start < initialNow - 8 * HOUR ? 'run' :
              start >= initialNow ? 'transport' : 'walk'
          }));
        }
      };
      const { cloud, iob, pills, show } = mountPills(env, client);
      const panel = env.document.querySelector('.current-activity-panel');
      const frame = panel.querySelector('.current-activity-body');
      const glyph = panel.querySelector('.activity-cloud-icon');
      chart.refreshActivity();
      assert.ok(chart.contextHeight < before);
      assert.ok(overview.getAttribute('transform').includes(
        String(chart.focusHeight + 60 + chart.activityPanelHeight)));
      assert.equal(+chart.xScale2.domain()[1] - +chart.xScale2.domain()[0],
        48 * HOUR);
      const labels = selector => [...env.document.querySelectorAll(selector)]
        .map(mark => mark.getAttribute('aria-label'));
      const focus = '.focus-activity [role="img"]';
      assert.ok(labels(focus).length);
      assert.ok(labels(focus).every(label => label === 'Walking'));
      const historyIcons = env.document.querySelectorAll(focus + ' image');
      assert.ok(Array.from(historyIcons).every(image =>
        image.parentNode.getAttribute('height') === '40'));
      const centers = Array.from(env.document.querySelectorAll(focus), node =>
        Number(node.getAttribute('transform').match(/^translate\(([^,]+)/)[1]));
      assert.equal(centers[1] - centers[0] - 40, 2);
      assert.match(historyIcons[0].getAttributeNS(
        'http://www.w3.org/1999/xlink', 'href'), /\/walk\.svg$/);
      bins = bins.map(bin => ({ ...bin, kind: 'active_motion' }));
      const originalWindow = client.phoneActivity.setHistoryWindow;
      client.phoneActivity.setHistoryWindow = () => {};
      chart.refreshActivity();
      assert.ok(labels(focus).length);
      assert.ok(labels(focus).every(label =>
        label.startsWith('Active movement')));
      assert.match(env.document.querySelector(focus + ' image')
        .getAttributeNS('http://www.w3.org/1999/xlink', 'href'),
      /\/static_activity\.svg$/);
      assert.equal(glyph.alt, 'Walking');
      const originalTranslate = client.translate;
      client.settings.language = 'uk';
      const uk = require('../../translations/uk_UA.json');
      client.translate = label => uk[label] || label;
      bins = [{ ...bins[0], kind: 'walk', kindDurations: [['walk', 15001]] },
        { ...bins[1], kind: 'bicycle', kindDurations: [['bicycle', 15000]] }];
      chart.refreshActivity();
      const [partial, low] = env.document.querySelectorAll(focus);
      const partialLabel = partial.getAttribute('aria-label');
      assert.equal(partialLabel, client.translate('Walking') + ' · 15,001 с');
      const details = env.document.querySelector('.activity-history-details');
      const key = name => new env.window.KeyboardEvent('keydown', {
        key: name, bubbles: true
      });
      assert.equal(partial.getAttribute('tabindex'), '0');
      assert.equal(low.getAttribute('tabindex'), '-1');
      partial.focus();
      assert.equal(details.textContent, partialLabel);
      assert.equal(details.hidden, false);
      partial.dispatchEvent(key('Escape'));
      assert.equal(details.hidden, true);
      partial.dispatchEvent(key('Enter'));
      assert.equal(details.hidden, false);
      partial.dispatchEvent(key('ArrowRight'));
      assert.equal(env.document.activeElement, low);
      assert.equal(details.textContent, low.getAttribute('aria-label'));
      partial.dispatchEvent(new env.window.MouseEvent('click', { bubbles: true }));
      assert.equal(details.textContent, partialLabel);
      partial.blur();
      assert.equal(details.hidden, true);
      assert.equal(low.getAttribute('aria-label'),
        client.translate('Cycling') + ' · 15 ' + client.translate('sec'));
      assert.equal(env.document.querySelector('.focus-activity use'), null);
      client.translate = originalTranslate;
      client.settings.language = 'en';
      client.phoneActivity.setHistoryWindow = originalWindow;
      assert.deepStrictEqual(labels('.context-activity g'), []);
      assert.equal(overview.querySelector('[role="img"]'), null);
      kind = 'active_motion';
      chart.renderActivity();
      assert.equal(glyph.hidden, false);
      assert.equal(glyph.alt, 'Active movement');
      assert.equal(glyph.title, 'Active movement');
      assert.match(glyph.getAttribute('src'), /\/static_activity\.svg$/);
      assert.equal(panel.querySelector('.current-activity-heading').textContent,
        'Current activity');
      assert.equal(panel.lastElementChild.id, panel.getAttribute('aria-labelledby'));
      assert.equal(frame.nextElementSibling, panel.lastElementChild);
      const trace = panel.querySelector('.activity-cloud-rms-chart');
      assert.equal(cloud.querySelector('.activity-cloud-rms-chart'), null);
      assert.equal(trace.hasAttribute('hidden'), false);
      assert.equal(glyph.nextElementSibling, trace);
      assert.equal(trace.getAttribute('aria-label'),
        'RMS over the last 3 minutes · Mean RMS 6 m/s²');
      assert.equal(trace.querySelector('title').textContent,
        'RMS over the last 3 minutes');
      const [first, latest] = trace.querySelectorAll('.activity-cloud-rms-bar');
      assert.equal(trace.querySelectorAll('.activity-cloud-rms-bar').length, 2);
      assert.equal(+first.getAttribute('height'), 1);
      assert.equal(+first.getAttribute('x'), 1.5);
      assert.ok(+first.getAttribute('width') > 15);
      assert.ok(+latest.getAttribute('x') > 75);
      assert.ok(+latest.getAttribute('x') + +latest.getAttribute('width') < 96);
      assert.equal(latest.dataset.intensity, 'high');
      assert.equal(frame.dataset.intensity, 'high');
      for (const [mean, intensity] of [[2, 'moderate'], [0.2, 'low'], [0, 'quiet']]) {
        rms.bins[4].meanRmsMps2 = mean;
        chart.renderActivity();
        assert.equal(frame.dataset.intensity, intensity);
      }
      rms.bins[4].measuredMs = 0;
      chart.renderActivity();
      assert.equal(trace.hasAttribute('hidden'), false);
      assert.equal(frame.hasAttribute('data-intensity'), false);
      assert.equal(trace.getAttribute('aria-label'), 'RMS over the last 3 minutes');
      rms.bins[4].measuredMs = 36000;
      const sharedTraceWidth = parseFloat(trace.style.width);
      for (const motion of ['motion_low', 'motion_moderate', 'motion_high']) {
        kind = motion;
        chart.renderActivity();
        assert.equal(glyph.hidden, true);
        assert.equal(panel.querySelector('svg.activity-cloud-icon'), null);
        assert.equal(trace.hasAttribute('hidden'), false);
        assert.ok(parseFloat(trace.style.width) > sharedTraceWidth);
      }
      for (const [motion, icon, title] of [
        ['walk', 'walk.svg', 'Walking'],
        ['run', 'run.svg', 'Running'],
        ['walk_irregular', 'walk_irregular.svg', 'Irregular walking'],
        ['phone_resting', 'phone_resting.svg', 'Phone resting'],
        ['bicycle', 'bicycle.svg', 'Cycling'],
        ['vehicle', 'transport.svg', 'Phone in a vehicle']
      ]) {
        kind = motion;
        chart.renderActivity();
        assert.equal(trace.hasAttribute('hidden'), false);
        assert.equal(glyph.getAttribute('src'),
          '/images/phone-activity/' + icon);
        assert.equal(glyph.title, title);
      }
      const iobNode = pills.find('.iob')[0];
      rms = null;
      chart.renderActivity();
      assert.equal(trace.hasAttribute('hidden'), true);
      assert.equal(frame.hasAttribute('data-intensity'), false);
      for (const motion of [null, 'unknown', 'disconnected']) {
        kind = motion;
        chart.renderActivity();
        assert.equal(cloud.hidden, false);
        assert.equal(glyph.hidden, motion !== 'disconnected');
        if (glyph.hidden) {
          assert.equal(glyph.getAttribute('src'), null);
          assert.equal(glyph.getAttribute('title'), null);
          assert.equal(glyph.alt, '');
        }
        assert.equal(pills.find('.iob')[0], iobNode);
        assert.equal(env.document.querySelectorAll('.pill.iob').length, 1);
        assert.equal(env.document.querySelectorAll('.pill.cob').length, 1);
      }
      assert.equal(glyph.title, 'No activity connection');
      assert.match(glyph.getAttribute('src'), /\/disconnected\.svg$/);
      show(iob, '2U');
      const hover = env.window.$.Event('mouseover', { pageX: 400, pageY: 200 });
      pills.find('.iob').trigger(hover);
      assert.equal(client.tooltip.text(), 'Amount 2U');
      assert.equal(client.tooltip.style('display'), 'block');
      pills.find('.iob').trigger('mouseout');
      assert.equal(client.tooltip.style('display'), 'none');
      const range = [client.now - 18 * HOUR, client.now - 15 * HOUR];
      chart.theBrush.call(chart.brush.move, range.map(chart.xScale2));
      chart.update(false);
      assert.equal(glyph.hidden, true);
      assert.equal(panel.hidden, true);
      assert.equal(glyph.getAttribute('src'), null);
      assert.equal(cloud.hidden, false);
      assert.ok(labels(focus).length);
      assert.ok(labels(focus).every(label => label.startsWith('Running')));

      overviewEnd += 2 * HOUR;
      chart.refreshActivity(true);
      assert.equal(+chart.xScale2.domain()[1], overviewEnd);
      assert.ok(Math.abs(+chart.createBrushedRange()[1] - range[1]) < 2);
      const live = [overviewEnd - client.focusRangeMS, overviewEnd];
      client.now = overviewEnd;
      chart.theBrush.call(chart.brush.move, live.map(chart.xScale2));
      chart.update(false);
      assert.equal(panel.hidden, false);
      assert.equal(glyph.title, 'No activity connection');
      assert.ok(labels(focus).some(label => label.startsWith('In transport')));
      assert.deepStrictEqual(labels('.context-activity g'), []);
    } finally {
      restoreDomGlobals(state);
    }
  });

  it('lays out the current panel beneath the forecast even before history arrives',
    () => {
      const env = createSecureDOM('<!doctype html><html><body></body></html>');
      const state = installDomGlobals(env);
      try {
        const client = makeChart(d3, env.window, 'mg/dl', { width: 900, height: 385 });
        const { chart } = client;
        client.settings.showForecast = 'test';
        client.sbx.pluginBase.forecastPoints.test = [0, 10, 20].map(minutes => ({
          mills: client.now + minutes * MINUTE, mgdl: 105, type: 'forecast',
          forecastType: 'test'
        }));
        let kind = null;
        client.phoneActivity = {
          current: () => kind, hasHistory: () => false, hasSignal: () => false,
          history: () => null, setHistoryWindow: () => {}
        };
        const panel = env.document.querySelector('.current-activity-panel');
        const glyph = panel.querySelector('img');
        const trace = panel.querySelector('svg');
        chart.update(false);
        assert.equal(panel.hidden, true);
        const previousFocus = chart.focusHeight;
        kind = 'walk';
        chart.refreshActivity();
        assert.ok(chart.focusHeight < previousFocus);
        const check = width => {
          const left = parseFloat(panel.style.left);
          const top = parseFloat(panel.style.top);
          const height = parseFloat(panel.style.height);
          assert.equal(glyph.hidden, false);
          assert.equal(trace.hasAttribute('hidden'), true);
          assert.ok(top >= chart.focusHeight + 20);
          assert.ok(top + height <= chart.focusHeight + chart.prevActivityRoom);
          assert.ok(left + parseFloat(panel.style.width) <= width);
          assert.ok(parseFloat(glyph.style.height) > 0);
        };
        assert.equal(chart.activityPanelMode, 'inline');
        assert.equal(parseFloat(panel.style.left), chart.xScale(client.now) + 8);
        check(900);
        const initialPanelHeight = chart.activityPanelHeight;
        client.phoneActivity.hasHistory = () => true;
        client.phoneActivity.hasSignal = () => true;
        chart.refreshActivity();
        check(900);
        const historyHeight = chart.signalHeight + chart.activityHeight;
        const bandTop = chart.focusHeight + 20;
        const panelTop = parseFloat(panel.style.top);
        const panelBottom = panelTop + parseFloat(panel.style.height);
        assert.ok(chart.activityPanelHeight > initialPanelHeight);
        assert.equal(chart.prevActivityRoom, 20 + historyHeight);
        assert.ok(Math.abs(panelTop - bandTop - 4) < 0.01);
        assert.ok(Math.abs(bandTop + historyHeight - panelBottom - 4) < 0.01);
        client.layout.width = 390;
        client.layout.height = 195;
        chart.update(false);
        assert.equal(chart.activityPanelMode, 'inline');
        check(390);
        client.settings.showForecast = '';
        chart.update(false);
        assert.equal(chart.activityPanelMode, 'row');
        check(390);
        kind = null;
        chart.refreshActivity();
        assert.equal(panel.hidden, true);
        assert.equal(chart.activityPanelHeight, 0);
      } finally {
        restoreDomGlobals(state);
      }
    });
});
