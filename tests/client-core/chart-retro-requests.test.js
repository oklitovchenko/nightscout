'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');

describe('chart retro requests', function () {
  let env, globals, client, requests, brushed, realNow;

  beforeEach(function () {
    env = createSecureDOM('<!DOCTYPE html><html><body></body></html>');
    globals = installDomGlobals(env);
    realNow = Date.now;
    client = makeChart(d3, env.window);
    requests = 0;
    brushed = 0;
    client.loadRetroIfNeeded = () => { requests++; };
    const originalBrush = client.brushed;
    client.brushed = event => { brushed++; originalBrush(event); };
    const later = realNow() + 10000;
    Date.now = () => later;
  });

  afterEach(function () {
    Date.now = realNow;
    restoreDomGlobals(globals);
  });

  function move (event) {
    const end = client.chart.xScale2.range()[1];
    client.chart.theBrush.call(client.chart.brush.move,
      [end - 200, end], event);
  }

  it('updates programmatic brush moves without requesting retro data', () => {
    for (let i = 0; i < 10; i++) move();
    assert.equal(requests, 0);
    assert.equal(brushed, 10);
  });

  it('keeps manual drag and touch brush requests', () => {
    move(new env.window.MouseEvent('mousemove'));
    move(new env.window.Event('touchmove'));
    assert.equal(requests, 2);
    assert.equal(brushed, 2);
  });

  it('keeps automatic refreshes while browsing historical data', () => {
    client.chart.theBrush.call(client.chart.brush.move, [100, 300]);
    assert.ok(client.chart.inRetroMode());
    assert.equal(requests, 1);
  });

  it('does not request retro data during a live scroll frame', () => {
    const originalFrame = global.requestAnimationFrame;
    const frames = [];
    // The scroll's brush remains real; plugin drawing is outside this test.
    ['addBasals', 'addFocusCircles', 'addTreatmentCircles',
      'addTreatmentProfiles', 'drawTreatments'].forEach(method => {
      client.renderer[method] = () => {};
    });
    global.requestAnimationFrame = callback => frames.push(callback);
    try {
      client.chart.scroll(new Date(client.now));
      frames.forEach(callback => callback());
      assert.equal(requests, 0);
      assert.ok(brushed > 0);
    } finally {
      global.requestAnimationFrame = originalFrame;
    }
  });

  ['mousedown', 'touchstart'].forEach(type => {
    it('keeps the original event when recentering by ' + type, () => {
      const overlay = client.chart.theBrush.select('.overlay');
      const event = new env.window.MouseEvent(type, {
        clientX: 200, clientY: 10, view: env.window
      });
      overlay.on(type).call(overlay.node(), event);
      assert.equal(requests, 1);
      assert.equal(brushed, 1);
    });
  });

  it('keeps resize, range changes and return-to-now moves automatic', () => {
    client.layout.width = 600;
    client.chart.update(false);
    client.focusRangeMS = 6 * 3600000;
    client.chart.update(false);
    move();
    assert.equal(requests, 0);
    assert.ok(brushed > 0);
  });
});
