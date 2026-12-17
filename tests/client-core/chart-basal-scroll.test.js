'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');

describe('Basal rendering during chart scroll', function () {
  let state, client;

  beforeEach(function () {
    const env = createSecureDOM('<!DOCTYPE html><html><body></body></html>');
    state = installDomGlobals(env);
    client = makeChart(d3, env.window);
    client.settings.isEnabled = name => name === 'basal';
    client.settings.extendedSettings = { basal: {} };
    const treatmentTime = client.now - 30 * 60 * 1000;
    client.sbx.data = {
      profile: {
        activeProfileToTime: () => 'Default',
        getBasalRenderTimes: () => [treatmentTime],
        getTempBasal: () => ({ basal: 1, totalbasal: 1.2 })
      }
    };
    client.ddata.tempbasalTreatments = [
      { mills: treatmentTime, duration: 10, absolute: 1.2 }
    ];
  });

  afterEach(function () {
    restoreDomGlobals(state);
  });

  it('skips profile work and SVG labels when the basal display is hidden',
    function () {
      const { chart, renderer } = client;
      client.sbx.data.profile.activeProfileToTime = () => {
        assert.fail('A hidden basal layer must not fetch the active profile');
      };

      renderer.addBasals(client);
      assert.strictEqual(chart.basals.attr('display'), 'none');
      chart.basals.attr('display', null);
      client.settings.extendedSettings.basal.render = 'none';
      renderer.addBasals(client);
      assert.strictEqual(chart.basals.attr('display'), 'none');
      assert.strictEqual(chart.basals.selectAll('.tempbasaltext').size(), 0);
    });

  it('tolerates hidden SVG text and measures it after the chart is shown',
    function () {
      const { chart, renderer } = client;
      const ancestor = document.querySelector('#chartContainer');
      let labelWidth = 1;
      let measured = 0;
      window.SVGElement.prototype.getBBox = function () {
        measured++;
        if (ancestor.style.display === 'none') {
          throw new Error('NS_ERROR_FAILURE');
        }
        assert.strictEqual(chart.basals.attr('display'), null);
        return { width: labelWidth };
      };

      renderer.addBasals(client);
      client.settings.extendedSettings.basal.render = 'default';
      ancestor.style.display = 'none';
      renderer.addBasals(client);
      assert.strictEqual(measured, 1);
      assert.strictEqual(chart.basals.select('.tempbasaltext').attr('display'),
        'none');
      assert.ok(chart.basals.select('.basalline').attr('d'));

      ancestor.style.display = '';
      renderer.addBasals(client);
      assert.strictEqual(measured, 2);
      assert.strictEqual(chart.basals.select('.tempbasaltext').attr('display'),
        null);

      labelWidth = 1000;
      renderer.addBasals(client);
      assert.strictEqual(chart.basals.select('.tempbasaltext').attr('display'),
        'none');
    });

  it('schedules and draws the next frame after a renderer exception',
    function () {
      const { chart, renderer } = client;
      const scheduled = [];
      const originalRequestFrame = global.requestAnimationFrame;
      global.requestAnimationFrame = callback => scheduled.push(callback);
      const renderFailure = new Error('Synthetic renderer failure');
      const addBasals = renderer.addBasals;
      renderer.addBasals = () => { throw renderFailure; };
      renderer.addTreatmentCircles = () => {};
      renderer.addTreatmentProfiles = () => {};
      renderer.drawTreatments = () => {};
      let activityRendered = false;
      chart.renderActivity = () => { activityRendered = true; };

      try {
        chart.scroll(new Date(client.now));
        assert.strictEqual(scheduled.length, 1);
        assert.throws(() => scheduled.shift()(), err => err === renderFailure);
        assert.strictEqual(activityRendered, false);

        renderer.addBasals = addBasals;
        chart.scroll(new Date(client.now));
        assert.strictEqual(scheduled.length, 1);
        scheduled.shift()();
        assert.strictEqual(activityRendered, true);
      } finally {
        if (originalRequestFrame === undefined) {
          delete global.requestAnimationFrame;
        } else {
          global.requestAnimationFrame = originalRequestFrame;
        }
      }
    });
});
