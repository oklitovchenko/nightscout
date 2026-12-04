'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const makeLine = require('../../lib/client/glucose-line');

const minute = 60000;

describe('smooth glucose lines', function () {
  let env, state, client, line;
  beforeEach(function () {
    env = createSecureDOM('<!doctype html><html><body></body></html>');
    state = installDomGlobals(env);
    client = makeChart(d3, env.window);
    client.settings.theme = 'colors';
    line = makeLine(client, d3);
  });
  afterEach(function () { restoreDomGlobals(state); });

  function entry(offset, value, color) {
    return { type: 'sgv', mills: client.now + offset * minute,
      mgdl: value, color: color || '#4cff00' };
  }

  function draw(tooltip) {
    return line.draw(client.chart.focus, client.chart.xScale,
      client.chart.yScale, 'focus', client.chart.focusHeight, tooltip);
  }

  function nodes(selector) {
    return Array.from(env.document.querySelectorAll(selector));
  }

  it('uses a monotone curve and compresses unchanged gradient colors', () => {
    client.entries = Array.from({ length: 100 }, (_, i) =>
      entry(i - 100, 100 + i % 3));
    draw(() => {});
    const path = nodes('.sgv-line')[0];
    assert.ok(path.getAttribute('d').includes('C'));
    assert.ok(!/NaN|Infinity/.test(path.getAttribute('d')));
    assert.equal(nodes('.color stop').length, 2);
    assert.equal(nodes('.sgv-glow').length, 1);
    assert.equal(nodes('.sgv-hit').length, 1);
  });

  it('draws averaged values while retaining original hover bindings', () => {
    client.entries = [entry(-3, 100), entry(-2, 160),
      entry(-1, 100), entry(0, 120)];
    const before = JSON.stringify(client.entries);
    let hovered;
    draw((event, point) => { hovered = point; });
    const data = require('../../lib/client/glucose-smoothing')(client.entries);
    const expected = d3.line().x(e => client.chart.xScale(e.mills))
      .y(e => client.chart.yScale(client.sbx.scaleEntry(e)))
      .curve(d3.curveMonotoneX)(data);
    assert.equal(nodes('.sgv-line')[0].getAttribute('d'), expected);
    const hit = nodes('.sgv-hit')[0];
    d3.select(hit).on('mousemove').call(hit, {
      clientX: client.chart.xScale(client.entries[1].mills), clientY: 0
    }, client.entries);
    assert.strictEqual(hovered, client.entries[1]);
    assert.equal(hovered.mgdl, 160);
    assert.equal(JSON.stringify(client.entries), before);
  });

  it('splits gaps and invalid readings without changing input', () => {
    client.entries = [entry(-40, 100), entry(-35, 110),
      entry(-20, 120), entry(-15, 130), entry(-14, NaN),
      entry(-10, 140), entry(-5, 150), entry(-4, 20), entry(0, 160)];
    const before = client.entries.slice();
    const isolated = draw(() => {});
    assert.equal(nodes('.sgv-line').length, 3);
    assert.equal(nodes('.sgv-glow').length, 1);
    assert.equal(nodes('.sgv-glow')[0].getAttribute('d').split('M').length, 4);
    assert.ok(isolated.has(client.entries[8]));
    assert.deepEqual(client.entries, before);
  });

  it('handles duplicates, boundaries, empty data and repeated updates', () => {
    client.entries = [entry(-15, 100), entry(-15, 110), entry(-5, 120)];
    draw(() => {}); draw(() => {});
    assert.equal(nodes('.sgv-line').length, 1);
    assert.equal(d3.select(nodes('.sgv-line')[0]).datum().length, 2);
    assert.equal(nodes('filter').length, 1);
    client.entries = []; draw(() => {});
    assert.equal(nodes('.sgv-line,.sgv-glow,.sgv-hit').length, 0);
  });

  it('caches curve bounds and invalidates data, scale, size and empty views',
    () => {
      client.entries = [entry(-10, 100), entry(-5, 170), entry(0, 110)];
      draw(() => {});
      const first = line.obstacles();
      assert.ok(first.length > 0);
      draw(() => {});
      assert.strictEqual(line.obstacles(), first);
      client.entries[1].mgdl = 200;
      draw(() => {});
      assert.notStrictEqual(line.obstacles(), first);
      const changed = line.obstacles();
      client.chart.xScale.domain([client.now - 2 * minute, client.now]);
      draw(() => {});
      assert.notStrictEqual(line.obstacles(), changed);
      const scaled = line.obstacles();
      client.chart.focusHeight += 10;
      draw(() => {});
      assert.notStrictEqual(line.obstacles(), scaled);
      const focus = line.obstacles();
      line.draw(client.chart.context, client.chart.xScale2,
        client.chart.yScale2, 'context', client.chart.contextHeight);
      assert.strictEqual(line.obstacles(), focus);
      client.entries = [];
      draw(() => {});
      assert.deepEqual(line.obstacles(), []);
    });

  it('preserves colors and glows only outside the target range', () => {
    client.entries = [entry(-15, 50, 'red'), entry(-10, 100),
      entry(-5, 200, 'yellow'), entry(0, 300, 'red')];
    draw(() => {});
    const colors = nodes('.color stop').map(n => n.getAttribute('stop-color'));
    assert.equal(colors[0], 'red');
    assert.ok(colors.includes('#4cff00') && colors.includes('yellow'));
    const opacity = nodes('.glow stop').map(n =>
      +n.getAttribute('stop-opacity'));
    assert.ok(opacity.includes(0) && opacity.includes(0.65));
    assert.equal(nodes('.sgv-lines')[0].getAttribute('clip-path'),
      'url(#sgv-focus-clip)');
  });

  it('keeps hue transitions vivid along the time axis', () => {
    client.entries = [entry(-5, 100, '#4cff00'), entry(0, 300, 'red')];
    draw(() => {});
    const middle = nodes('.color stop').find(n =>
      n.getAttribute('stop-color') === 'yellow');
    const color = d3.rgb(middle.getAttribute('stop-color'));
    assert.ok(color.r > 200 && color.g > 200 && color.b < 10);
    const gradient = nodes('linearGradient.color')[0];
    assert.equal(gradient.getAttribute('y1'), gradient.getAttribute('y2'));
  });

  it('keeps meter/raw readings and isolated glucose points as markers', () => {
    client.entries = [entry(-5, 100), entry(0, 110),
      { ...entry(-2, 120), type: 'mbg' },
      { ...entry(-1, 100), type: 'rawbg' }, entry(20, 140)];
    client.renderer.addFocusCircles();
    assert.equal(nodes('.entry-dot').length, 3);
    assert.equal(nodes('.sgv-line').length, 1);
    assert.equal(nodes('.forecast-dot').length, 0);
  });

  it('keeps overview marker bindings and brush masks consistent', () => {
    client.entries = [entry(-5, 100), entry(0, 110),
      { ...entry(-2, 120), type: 'mbg' }];
    client.latestSGV = client.entries[1];
    client.renderer.addContextCircles();
    const marker = nodes('.chart-context circle')[0];
    assert.equal(d3.select(marker).datum().type, 'mbg');
    client.chart.theBrush.call(client.chart.brush.move, [100, 300]);
    assert.equal(d3.select(marker).datum().type, 'mbg');
    assert.equal(nodes('.chart-context mask').length, 0);
    assert.equal(nodes('.chart-context .sgv-selected').length, 1);
    assert.equal(nodes('.selection-clip').length, 1);
    client.renderer.highlightContextLine();
    assert.equal(nodes('.chart-context .sgv-selected').length, 0);
  });

  it('reuses unchanged overview geometry while updating range and forecasts',
    () => {
      client.entries = [entry(-5, 100), entry(0, 110),
        { ...entry(-2, 120), type: 'mbg' }];
      client.chart.xScale2.domain([client.now - minute * 720,
        client.now + minute * 60]);
      client.renderer.addContextCircles();
      const observer = new env.window.MutationObserver(() => {});
      observer.observe(nodes('.chart-context')[0], {
        attributes: true, childList: true, subtree: true
      });
      const before = nodes('.selection-clip rect')[0].getAttribute('width');
      client.forecastTime = client.now + minute * 30;
      client.renderer.addContextCircles();
      const mutations = observer.takeRecords();
      assert.ok(!mutations.some(m =>
        m.target.matches('stop, linearGradient, circle') ||
        [...m.addedNodes, ...m.removedNodes].some(n =>
          n.nodeType === 1 && (n.matches('stop, linearGradient, circle') ||
            n.querySelector('stop, linearGradient, circle')))));
      assert.notEqual(nodes('.selection-clip rect')[0].getAttribute('width'),
        before);
      const forecast = { ...entry(10, 150), type: 'forecast' };
      client.chart.getForecastData = () => [forecast];
      client.renderer.addFocusCircles();
      assert.strictEqual(d3.select(nodes('.forecast-dot')[0]).datum(),
        forecast);
      observer.disconnect();
    });

  it('invalidates overview geometry for data, palette, scales and plot size',
    () => {
      client.entries = [entry(-5, 100), entry(0, 110)];
      client.renderer.addContextCircles();
      const observer = new env.window.MutationObserver(() => {});
      observer.observe(nodes('.chart-context')[0], {
        attributes: true, childList: true, subtree: true
      });
      const changes = [
        () => { client.entries[1].mgdl = 200; },
        () => { client.settings.thresholds.bgTargetTop = 160; },
        () => { client.settings.theme = 'default'; },
        () => {
          client.chart.xScale2.domain([client.now - minute, client.now]);
        },
        () => { client.chart.xScale2.range([0, 300]); },
        () => { client.chart.yScale2.domain([40, 500]); },
        () => { client.chart.yScale2.range([200, 0]); },
        () => { client.chart.contextHeight = 250; },
        () => { client.entries[1].color = 'transparent'; },
        () => { client.entries[1].type = 'mbg'; },
        () => { client.entries.pop(); }
      ];
      changes.forEach(change => {
        change(); client.renderer.addContextCircles();
        assert.ok(observer.takeRecords().some(m =>
          m.target.matches('stop, linearGradient')));
      });
      observer.disconnect();
    });

  it('rebuilds overview geometry after its layer or context is replaced',
    () => {
      client.entries = [entry(-5, 100), entry(0, 110)];
      client.renderer.addContextCircles();
      client.chart.context.select('g.sgv-lines').remove();
      client.renderer.addContextCircles();
      assert.equal(nodes('.chart-context .sgv-line').length, 1);
      const previous = client.chart.context.node();
      const replacement = previous.cloneNode(false);
      previous.replaceWith(replacement);
      client.chart.context = d3.select(replacement);
      client.renderer.addContextCircles();
      assert.equal(nodes('.chart-context .sgv-line').length, 1);
    });

  it('retains forecast markers and their original tooltip binding', () => {
    const forecast = { ...entry(5, 120, 'cyan'), type: 'forecast',
      forecastType: 'synthetic' };
    client.entries = [entry(-5, 100), entry(0, 110)];
    client.chart.getForecastData = () => [forecast];
    client.renderer.addFocusCircles();
    assert.equal(nodes('.forecast-dot').length, 1);
    assert.strictEqual(d3.select(nodes('.forecast-dot')[0]).datum(), forecast);
    assert.equal(nodes('.forecast-dot')[0].getAttribute('fill'), 'none');
  });

  it('avoids invalid masks before the overview has a measured width', () => {
    client.entries = [entry(-5, 100), entry(0, 110)];
    client.chart.xScale2.range([0, 0]);
    client.renderer.addContextCircles();
    assert.equal(nodes('.chart-context .sgv-selected').length, 0);
    assert.ok(!env.document.body.innerHTML.includes('NaN'));
  });

  it('scales equivalent paths correctly in mmol/L', function () {
    client = makeChart(d3, env.window, 'mmol');
    line = makeLine(client, d3);
    client.entries = [entry(-5, 90), entry(0, 180)];
    draw(() => {});
    const data = nodes('.sgv-line')[0].getAttribute('d');
    const expected = client.chart.yScale(5).toFixed(3);
    assert.ok(data.includes(String(+expected)));
    assert.ok(!/NaN|Infinity/.test(data));
    const x = client.chart.xScale(client.now - 5 * minute);
    const y = client.chart.yScale(5);
    assert.ok(line.obstacles().some(p =>
      Math.abs(x - p.x) <= p.width / 2 + p.radius &&
      Math.abs(y - p.y) <= p.height / 2 + p.radius));
  });

  it('shows the nearest original reading through the wider hover path', () => {
    client.entries = [entry(-5, 100), entry(0, 110)];
    let hovered;
    draw((event, point) => { hovered = point; });
    const hit = nodes('.sgv-hit')[0];
    const x = client.chart.xScale(client.now);
    d3.select(hit).on('mousemove')
      .call(hit, { clientX: x, clientY: 0 }, client.entries);
    assert.strictEqual(hovered, client.entries[1]);
  });
});
