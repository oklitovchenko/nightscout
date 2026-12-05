'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const pluginBase = require('../../lib/plugins/pluginbase');
const { createFeed } = require('../../lib/client/phone-activity');
const { historyViewport, planCurrent, position } =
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
    assert.deepStrictEqual(sent[0].data, { movement: '1' });
    sent[0].resolve(unavailable);
    await afterLayout();
    assert.ok(sent[1].url.endsWith('/summary'));
    assert.equal(sent[1].headers, credentials);
    assert.deepStrictEqual(sent[1].data,
      { edges: edges.join(','), activeMotion: '1', movement: '1' });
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
    respondHistory(sent[2], ['mixed', null]);
    assert.deepStrictEqual(feed.history().map(bin => bin.kind), ['mixed']);
  });

  it('keeps the original live intervals visible during a small time shift',
    async () => {
      const start = now - HOUR;
      const end = now;
      feed.setHistoryWindow([start, end], true);
      feed.sync(credentials);
      sent[0].resolve(unavailable);
      await afterLayout();
      respondHistory(sent[1], ['stationary']);
      feed.setHistoryWindow([start + 5000, end + 5000], true);
      assert.deepStrictEqual(feed.history(), [{
        index: 0, start, end, kind: 'stationary'
      }]);
      feed.setHistoryWindow([start - HOUR, end], true);
      assert.equal(feed.history(), null);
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

  it('shows the measured time and disconnects three minutes after receipt',
    () => {
      const measuredAt = now - 8000;
      const receivedAt = now - 1000;
      const sample = { kind: 'motion_high', measuredAt, receivedAt };
      feed.sync(credentials);
      sent[0].resolve({ schemaVersion: 2, serverTime: now, status: 'available',
        current: sample });
      assert.equal(feed.observedAt(), measuredAt);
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
      assert.equal(feed.observedAt(), null);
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
    assert.equal(feed.observedAt(), corrected.measuredAt);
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

  it('keeps a short high-motion interval visible inside a larger bin',
    async () => {
      const start = now - HOUR;
      feed.setHistoryWindow([start, now]);
      feed.sync(credentials);
      sent[0].resolve(unavailable);
      await afterLayout();
      const movementMs = { low: 0, moderate: 0, high: 15000 };
      sent[1].resolve({ schemaVersion: 1, bins: [{
        start, end: now, kind: null, movementMs
      }] });
      assert.deepStrictEqual(feed.history(), [{
        index: 0, start, end: now, kind: null,
        movementMs: [0, 0, 15000]
      }]);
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
    assert.equal(feed.current(), 'unknown');
    now = measuredAt + MINUTE - 1;
    assert.equal(feed.current(), 'unknown');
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

  it('shows history under the focus and live motion with IOB/COB', () => {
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
      let observedAt = null;
      let bins = [];
      client.phoneActivity = {
        current: () => kind, hasHistory: () => true, history: () => bins,
        observedAt: () => observedAt,
        setHistoryWindow: edges => {
          bins = (edges || []).slice(0, -1).map((start, index) => ({
            index, start, end: edges[index + 1],
            kind: start < initialNow - 8 * HOUR ? 'run' :
              start >= initialNow ? 'transport' : 'walk'
          }));
        }
      };
      const { cloud, iob, pills, show } = mountPills(env, client);
      const glyph = cloud.querySelector('.activity-cloud-icon');
      chart.refreshActivity();
      assert.ok(chart.contextHeight < before);
      assert.ok(overview.getAttribute('transform').includes(
        String(chart.focusHeight + 60)));
      assert.equal(+chart.xScale2.domain()[1] - +chart.xScale2.domain()[0],
        48 * HOUR);
      const labels = selector => [...env.document.querySelectorAll(selector)]
        .map(mark => mark.getAttribute('aria-label'));
      const focus = '.focus-activity [role="img"]';
      assert.ok(labels(focus).length);
      assert.ok(labels(focus).every(label => label.startsWith('Walking')));
      const historyIcons = env.document.querySelectorAll(focus + ' image');
      assert.ok(Array.from(historyIcons).every(image =>
        image.getAttribute('height') === '40'));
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
      const uk = require('../../translations/uk_UA.json');
      client.translate = label => uk[label] || label;
      bins = [{ ...bins[0], kind: null, movementMs: [0, 0, 15001] },
        { ...bins[1], kind: 'mixed' }];
      chart.refreshActivity();
      const [partial, mixed] = env.document.querySelectorAll(focus);
      const partialLabel = partial.getAttribute('aria-label');
      assert.match(partialLabel, /^Рух телефона за частину інтервалу · /);
      assert.ok(partialLabel.endsWith(
        '3/3 · 15.001 ' + client.translate('sec')));
      assert.equal(partial.querySelector('title').textContent, partialLabel);
      assert.equal(partial.querySelector('.activity-history-level')
        .textContent, '•');
      assert.match(partial.querySelector('image')
        .getAttributeNS('http://www.w3.org/1999/xlink', 'href'),
      /\/static_activity\.svg$/);
      assert.match(mixed.getAttribute('aria-label'), /^Змішаний рух · /);
      client.translate = originalTranslate;
      client.phoneActivity.setHistoryWindow = originalWindow;
      assert.deepStrictEqual(labels('.context-activity g'), []);
      assert.equal(overview.querySelector('[role="img"]'), null);
      kind = 'active_motion';
      chart.renderActivity();
      assert.equal(glyph.hidden, false);
      assert.equal(glyph.alt, 'Active movement');
      assert.equal(glyph.title, 'Active movement');
      assert.match(glyph.getAttribute('src'), /\/static_activity\.svg$/);
      kind = 'motion_high';
      observedAt = initialNow - 120000;
      chart.renderActivity();
      const label = cloud.querySelector('.activity-cloud-observation');
      assert.equal(label.hidden, false);
      assert.match(label.textContent, /^3 · /);
      assert.match(glyph.title, /^Last observed .* · Phone movement · high$/);
      const iobNode = pills.find('.iob')[0];
      for (const motion of [null, 'disconnected']) {
        kind = motion;
        chart.renderActivity();
        assert.equal(cloud.hidden, false);
        assert.equal(glyph.hidden, motion === null);
        assert.equal(label.hidden, true);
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
      assert.ok(labels(focus).some(label => label.startsWith('In transport')));
      assert.deepStrictEqual(labels('.context-activity g'), []);
    } finally {
      restoreDomGlobals(state);
    }
  });
});
