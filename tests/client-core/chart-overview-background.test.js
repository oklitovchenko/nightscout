'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');

describe('overview background layering', function () {
  let env, state, client;
  beforeEach(function () {
    env = createSecureDOM('<!doctype html><html><body></body></html>');
    state = installDomGlobals(env);
    client = makeChart(d3, env.window);
  });
  afterEach(function () { restoreDomGlobals(state); });

  it('defines dark overview rendering without external stylesheet rules', () => {
    env.document.body.style.fill = 'white';
    const background = env.document.querySelector('.context-background');
    const overview = env.document.querySelector('.chart-context');
    assert.equal(background.style.fill, '#000');
    assert.equal(background.style.pointerEvents, 'none');
    assert.equal(overview.style.opacity, '0.5');
    client.chart.update(true);
    assert.equal(background.style.fill, '#000');
    assert.equal(overview.style.opacity, '0.5');
  });

  it('keeps the focus time axis above the overview background', () => {
    const background = env.document.querySelector('.context-background');
    const focus = env.document.querySelector('.chart-focus');
    assert.ok(background.compareDocumentPosition(focus) & 4);
    const ticks = () => Array.from(focus.querySelectorAll('.x .tick text'))
      .map(node => node.textContent);
    const originalTicks = ticks();
    assert.ok(originalTicks.length > 0);
    client.chart.xScale.domain([
      new Date(client.now - 6 * 3600000), new Date(client.now)
    ]);
    client.layout.width = 800;
    client.chart.update(true);
    assert.ok(ticks().length > 0);
    assert.notDeepEqual(ticks(), originalTicks);
    assert.equal(+background.getAttribute('y'), client.chart.focusHeight);
    assert.ok(+background.getAttribute('height') > 0);
  });
});
