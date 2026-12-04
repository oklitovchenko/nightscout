'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const MINUTE = 60000;

describe('forecast time projection', () => {
  it('keeps the divider and full plot width without phone activity', () => {
    const env = createSecureDOM('<!doctype html><body></body>');
    const state = installDomGlobals(env);
    try {
      const client = makeChart(d3, env.window, 'mg/dl', { width: 900 });
      const chart = client.chart;
      client.settings.showForecast = 'test';
      client.sbx.pluginBase.forecastPoints.test = Array.from({ length: 7 },
        (_, i) => ({ mills: client.now + i * 10 * MINUTE,
          mgdl: 120 + i, type: 'forecast', forecastType: 'test' }));
      for (const hours of [2, 12, 48]) {
        client.focusRangeMS = hours * 60 * MINUTE;
        chart.update(false);
        assert.equal(+chart.focus.select('.now-line').attr('x1'), 585);
        const future = client.now + 30 * MINUTE;
        assert.equal(+chart.xScale.invert(chart.xScale(future)), future);
        assert.equal(chart.xScaleBasals(future), chart.xScale(future));
      }
      client.entries = [-1, 0].map(i => ({
        mills: client.now + i * MINUTE, mgdl: 120, type: 'sgv',
        color: '#4cff00'
      }));
      client.renderer.addFocusCircles();
      assert.equal(chart.focus.select('clipPath.plot-clip rect').attr('width'),
        '900');
      assert.ok(chart.focus.selectAll('.forecast-dot').nodes().some(node =>
        +node.getAttribute('cx') > 585));
    } finally { restoreDomGlobals(state); }
  });
});
