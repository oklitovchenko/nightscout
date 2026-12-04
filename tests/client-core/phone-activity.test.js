'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const { createFeed, summarize } = require('../../lib/client/phone-activity');
const { position } = require('../../lib/client/phone-activity-chart');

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

function respondHistory (xhr, now, slots = []) {
  const { from, to } = xhr.data;
  xhr.resolve({ schemaVersion: 1, from, to, slots,
    coverage: { from: Math.max(from, now - 48 * HOUR),
      to: Math.min(to, now) } });
}

describe('phone activity feed', function () {
  let now, visible, sent, feed;
  const credentials = { Authorization: 'Bearer synthetic-test-jwt' };
  const unavailable = {schemaVersion: 1, status: 'unavailable', current: null};

  beforeEach(function () {
    now = NOW;
    visible = true;
    const test = fakeRequests();
    sent = test.sent;
    feed = createFeed(test.request, () => {}, () => visible, () => now);
  });
  afterEach(function () { feed.sync(null); });

  it('reads 48 hours through a single private request at a time', () => {
    feed.sync(null);
    assert.equal(sent.length, 0);
    feed.sync(credentials);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].url.endsWith('/current'));
    assert.equal(sent[0].data, undefined);
    sent[0].resolve(unavailable);

    const seen = [];
    for (let i = 1; i < sent.length; i++) {
      assert.equal(sent.length, i + 1);
      assert.ok(sent[i].url.endsWith('/history'));
      assert.equal(sent[i].headers, credentials);
      assert.equal(sent[i].data.to - sent[i].data.from, 3 * HOUR);
      if (seen.length) assert.equal(sent[i].data.to, seen.at(-1).from);
      seen.push(sent[i].data);
      respondHistory(sent[i], now);
    }
    assert.equal(seen.length, 17);
    assert.ok(seen[0].to >= now);
    assert.ok(seen.at(-1).from <= now - 48 * HOUR);
    feed.sync(credentials);
    assert.equal(sent.length, 18);
  });

  it('clips slots to coverage and leaves missing time empty', () => {
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    const from = sent[1].data.from;
    respondHistory(sent[1], now, [
      { start: from - 5000, end: from + 5000, kind: 'walk' },
      { start: from + 10000, end: from + 15000, kind: 'unknown' },
      { start: from + 15000, end: from + 20000, kind: 'unknown' },
      { start: now - 1000, end: now + 4000, kind: 'run' }
    ]);
    assert.deepStrictEqual(feed.slots(), [
      { start: from, end: from + 5000, kind: 'walk' },
      { start: from + 10000, end: from + 20000, kind: 'unknown' },
      { start: now - 1000, end: now, kind: 'run' }
    ]);
  });

  it('expires current movement and clears history on access loss', () => {
    feed.sync(credentials);
    sent[0].resolve({ schemaVersion: 1, status: 'available',
      current: { kind: 'phone_resting', validUntil: now + 25000 } });
    assert.equal(feed.current(now + 24999), 'phone_resting');
    assert.equal(feed.current(now + 25000), null);
    respondHistory(sent[1], now, [
      { start: now - 5000, end: now, kind: 'walk' }
    ]);
    now += 20000;
    feed.sync(credentials);
    sent[3].reject({ status: 401 });
    assert.equal(feed.current(now), null);
    assert.deepStrictEqual(feed.slots(), []);
    assert.equal(sent[2].aborted, true);
    respondHistory(sent[2], now);
    assert.deepStrictEqual(feed.slots(), []);
    feed.sync(credentials);
    assert.equal(sent.length, 4);
  });

  it('pauses while hidden and skips a temporarily failed page', () => {
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    visible = false;
    respondHistory(sent[1], now);
    assert.equal(sent.length, 2);
    visible = true;
    feed.sync(credentials);
    assert.equal(sent.length, 3);
    sent[2].reject({ status: 503 });
    feed.sync(credentials);
    assert.equal(sent[3].data.to, sent[2].data.from);
  });

  it('removes cached history as soon as reporting is disabled', () => {
    feed.sync(credentials);
    sent[0].resolve(unavailable);
    respondHistory(sent[1], now, [
      { start: now - 5000, end: now, kind: 'run' }
    ]);
    assert.equal(feed.slots().length, 1);
    now += 20000;
    feed.sync(credentials);
    sent[3].resolve({ schemaVersion: 1, status: 'disabled', current: null });
    assert.equal(sent[2].aborted, true);
    assert.deepStrictEqual(feed.slots(), []);
    feed.sync(credentials);
    assert.equal(sent.length, 4);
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
    assert.equal(requests.sent.length, 2);
    elapsed = 24999;
    feed.sync(credentials);
    assert.ok(requests.sent[2].url.endsWith('/current'));
  });
});

describe('phone activity on the chart', function () {
  it('recalculates duration-weighted bins for the visible scale', () => {
    const from = NOW;
    const spans = [
      { start: from, end: from + MINUTE, kind: 'walk' },
      { start: from + MINUTE, end: from + 2 * MINUTE, kind: 'run' },
      { start: from + 3 * MINUTE, end: from + 4 * MINUTE, kind: 'unknown' }
    ];
    const scale = d3.scaleTime().domain([from, from + 4 * MINUTE]);
    scale.range([0, 120]);
    assert.deepStrictEqual(summarize(spans, scale, Infinity).map(d => d.kind),
      ['walk', 'run', 'unknown']);
    scale.range([0, 60]);
    assert.deepStrictEqual(summarize(spans, scale, Infinity).map(d => d.kind),
      ['mixed']);
    assert.deepStrictEqual(summarize(spans.slice(0, 1), scale, Infinity), []);
    scale.range([0, 120]);
    assert.deepStrictEqual(summarize(spans, scale, from + MINUTE)
      .map(d => d.kind), ['walk']);
    const split = d3.scaleTime()
      .domain([from, from + 4 * MINUTE, from + 2 * HOUR])
      .range([0, 120, 200]);
    assert.deepStrictEqual(summarize(spans, split, from + 4 * MINUTE)
      .map(d => d.kind), ['walk', 'run', 'unknown']);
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

  it('anchors the divider across zooms and scales the live text to fit', () => {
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
      client.phoneActivity = { current: () => 'walk', slots: () => [] };
      env.document.body.insertAdjacentHTML('afterbegin',
        '<span class="pill iob"><label>IOB</label><em>1.25U</em></span>' +
        '<span class="pill cob"><label>COB</label><em>16g</em></span>');
      const overview = chart.xScale2(client.now - HOUR);
      const future = client.now + 30 * MINUTE;
      for (const hours of [2, 12, 48]) {
        client.focusRangeMS = hours * HOUR;
        chart.update(false);
        const divider = +chart.focus.select('.now-line').attr('x1');
        assert.equal(divider, 585);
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
        +node.getAttribute('cx') > 585));

      const pill = '.activity-pills g:nth-child(2) text';
      const text = () => env.document.querySelector(pill);
      const wide = +text().getAttribute('font-size');
      assert.ok(wide > 12);
      client.layout.width = 390;
      chart.update(false);
      assert.ok(+text().getAttribute('font-size') < wide);
      assert.equal(text().textContent, 'IOB 1.25U');
      assert.equal(+chart.focus.select('.now-line').attr('x1'), 253.5);
      assert.equal(env.document.querySelector('.activity-pills rect')
        .getAttribute('fill-opacity'), '0.9');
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
      let overviewEnd = client.now;
      client.dataExtent = () => [new Date(overviewEnd - 48 * HOUR),
        new Date(overviewEnd)];
      const spans = [
        { start: client.now - 48 * HOUR, end: client.now - 8 * HOUR,
          kind: 'run' },
        { start: client.now - 3 * HOUR, end: client.now, kind: 'walk' }
      ];
      client.phoneActivity = { current: () => 'walk', slots: () => spans };
      env.document.body.insertAdjacentHTML('afterbegin',
        '<span class="pill iob"><label>IOB</label><em>1U</em></span>' +
        '<span class="pill cob"><label>COB</label><em>5g</em></span>');
      chart.refreshActivity();
      assert.ok(chart.contextHeight < before);
      assert.ok(overview.getAttribute('transform').includes(
        String(chart.focusHeight + 40)));
      assert.equal(+chart.xScale2.domain()[1] - +chart.xScale2.domain()[0],
        48 * HOUR);
      const labels = selector => [...env.document.querySelectorAll(selector)]
        .map(mark => mark.getAttribute('aria-label'));
      const focus = '.focus-activity [role="img"]';
      assert.ok(labels(focus).length);
      assert.ok(labels(focus).every(label => label.startsWith('Walking')));
      assert.deepStrictEqual(labels('.context-activity g'), []);
      assert.equal(overview.querySelector('[role="img"]'), null);
      assert.deepStrictEqual(labels('.activity-badge'),
        ['Walking · IOB 1U · COB 5g']);
      const range = [client.now - 18 * HOUR, client.now - 15 * HOUR];
      chart.theBrush.call(chart.brush.move, range.map(chart.xScale2));
      chart.setForecastTime();
      chart.xScale.domain(chart.createAdjustedRange());
      chart.renderActivity();
      assert.equal(labels('.activity-badge').length, 0);
      assert.ok(labels(focus).length);
      assert.ok(labels(focus).every(label => label.startsWith('Running')));

      spans.push({ start: client.now, end: client.now + 2 * HOUR,
        kind: 'transport' });
      overviewEnd += 2 * HOUR;
      chart.refreshActivity(true);
      assert.equal(+chart.xScale2.domain()[1], overviewEnd);
      assert.ok(Math.abs(+chart.createBrushedRange()[1] - range[1]) < 2);
      const live = [overviewEnd - client.focusRangeMS, overviewEnd];
      chart.theBrush.call(chart.brush.move, live.map(chart.xScale2));
      chart.setForecastTime();
      chart.xScale.domain(chart.createAdjustedRange());
      chart.renderActivity();
      assert.ok(labels(focus).some(label => label.startsWith('In transport')));
      assert.deepStrictEqual(labels('.context-activity g'), []);
    } finally {
      restoreDomGlobals(state);
    }
  });
});
