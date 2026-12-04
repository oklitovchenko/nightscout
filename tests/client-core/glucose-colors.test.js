'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const colors = require('../../lib/client/glucose-colors');
const minute = 60000;
const settings = { theme: 'colors', thresholds: {
  bgLow: 55, bgTargetBottom: 80, bgTargetTop: 180, bgHigh: 260
} };
const points = pairs => pairs.map(([minutes, mgdl]) => ({
  mills: minutes * minute, mgdl
}));
const stops = data => colors.stops([points(data)], settings, d3);

describe('threshold-anchored glucose colors', function () {
  it('keeps a full yellow plateau between brief threshold transitions', () => {
    const result = stops([[0, 170], [2, 190], [10, 190], [12, 170]]);
    const yellow = result.filter(s => s.color === 'yellow');
    assert.ok(yellow[0].entry.mills < 2 * minute);
    assert.ok(yellow[yellow.length - 1].entry.mills > 10 * minute);
    assert.ok(result.every(s => !/NaN/.test(String(s.entry.mills))));
    assert.equal(yellow[0].glow, 1);
  });

  it('finishes the new color within fifteen seconds after crossing', () => {
    const result = stops([[0, 170], [10, 190]]);
    const yellow = result.find(s => s.color === 'yellow');
    assert.equal(yellow.entry.mills, 5.25 * minute);
    const lastGreen = result.filter(s => s.color === '#4cff00').pop();
    assert.equal(lastGreen.entry.mills, 4.75 * minute);
  });

  it('anchors fades to the curved crossing, not the straight chord', () => {
    const data = points([[0, 100], [5, 100], [10, 190], [15, 190]]);
    const result = colors.stops([data], settings, d3);
    let low = 0, high = 1;
    for (let i = 0; i < 40; i++) {
      const t = (low + high) / 2;
      if (100 + 90 * (3 * t * t - 2 * t * t * t) < 180) low = t;
      else high = t;
    }
    const crossing = (5 + 5 * (low + high) / 2) * minute;
    const yellow = result.find(s => s.color === 'yellow');
    assert.ok(Math.abs(yellow.entry.mills - crossing - 15000) < 1);
    const projected = colors.stops([data], settings, d3, value => -value / 18);
    assert.ok(Math.abs(projected.find(s => s.color === 'yellow')
      .entry.mills - yellow.entry.mills) < 1);
  });

  it('retains yellow between green and orange in a single interval', () => {
    const up = stops([[0, 100], [10, 300]]);
    const down = stops([[0, 300], [10, 100]]);
    assert.ok(up.some(s => s.color === 'yellow'));
    assert.ok(down.some(s => s.color === 'yellow'));
    assert.ok(up.some(s => s.color === 'orange'));
    assert.equal(up[up.length - 1].color, 'red');
    assert.equal(down[down.length - 1].color, '#4cff00');
    [up, down].forEach(data => data.slice(1).forEach((s, i) => {
      assert.ok(s.entry.mills >= data[i].entry.mills);
    }));
  });

  it('does not color a mere touch of the upper threshold as high', () => {
    const result = stops([[0, 170], [1, 180], [2, 170]]);
    assert.equal(result.length, 2);
    assert.ok(result.every(s => s.color === '#4cff00'));
  });

  it('uses explicit low and target-relative high color boundaries', () => {
    const conversion = require('../../lib/constants').MMOL_TO_MGDL;
    const low = 3 * conversion;
    const orange = 180 + 2 * conversion;
    const red = 180 + 4 * conversion;
    [39, low - 0.001].forEach(value =>
      assert.equal(colors.color(value, settings), 'red'));
    [low, 55, 79].forEach(value =>
      assert.equal(colors.color(value, settings), 'orange'));
    [80, 180].forEach(value =>
      assert.equal(colors.color(value, settings), '#4cff00'));
    [181, orange - 0.001].forEach(value =>
      assert.equal(colors.color(value, settings), 'yellow'));
    [orange, red].forEach(value =>
      assert.equal(colors.color(value, settings), 'orange'));
    [red + 0.001, 260, 300].forEach(value =>
      assert.equal(colors.color(value, settings), 'red'));
    assert.equal(colors.color(NaN, settings), 'grey');
  });

  it('preserves both orange bands across all thresholds in either direction',
    () => {
      [stops([[0, 39], [10, 300]]),
        stops([[0, 300], [10, 39]])].forEach(result => {
        const solid = result.map(s => s.color).filter((shade, index, all) =>
          ['red', 'orange', '#4cff00', 'yellow'].includes(shade) &&
          shade !== all[index - 1]);
        assert.equal(solid.filter(shade => shade === 'orange').length, 2);
        assert.equal(solid[0], 'red');
        assert.equal(solid[solid.length - 1], 'red');
      });
    });

  it('preserves default and colorblind theme palettes', () => {
    const gray = { ...settings, theme: 'default' };
    const cb = { ...settings, theme: 'colorblindfriendly' };
    [50, 100, 200, 300].forEach(value =>
      assert.equal(colors.color(value, gray), 'grey'));
    assert.equal(colors.color(100, cb), 'grey');
    assert.equal(colors.color(79, cb), 'yellow');
    assert.equal(colors.color(200, cb), 'yellow');
    assert.equal(colors.color(300, cb), 'red');
  });

  it('keeps the whole short low excursion red between curved crossings',
    () => {
      const k = require('../../lib/constants').MMOL_TO_MGDL;
      const data = points([[0, 3.1 * k], [0.5, 2.9 * k], [1, 3.1 * k]]);
      const result = colors.stops([data], settings, d3);
      const red = result.filter(s => s.color === 'red');
      // D3's three-point monotone curve crosses at 0.3472963553 of each leg.
      const crossing = 0.3472963553 * 30000;
      assert.ok(Math.abs(red[0].entry.mills - crossing) < 1);
      assert.ok(Math.abs(red[red.length - 1].entry.mills -
        (60000 - crossing)) < 1);
      assert.ok(result.every(s => s.color === 'red' ||
        s.entry.mills < crossing + 1 || s.entry.mills > 60000 - crossing - 1));
    });

  it('finishes the red fade before crossing the very high boundary', () => {
    const k = require('../../lib/constants').MMOL_TO_MGDL;
    const boundary = settings.thresholds.bgTargetTop + 4 * k;
    const result = stops([[0, boundary - 10], [10, boundary + 10]]);
    const red = result.find(s => s.color === 'red');
    assert.equal(red.entry.mills, 5 * minute);
    assert.ok(result.every(s => s.entry.mills <= 5 * minute ||
      s.color === 'red'));
    const down = stops([[0, boundary + 10], [10, boundary - 10]]);
    assert.equal(down.filter(s => s.color === 'red').pop().entry.mills,
      5 * minute);
    assert.ok(down.every(s => s.entry.mills >= 5 * minute ||
      s.color === 'red'));
  });

  it('does not turn an exact touch of the low red boundary red', () => {
    const k = require('../../lib/constants').MMOL_TO_MGDL;
    const result = stops([[0, 3.1 * k], [1, 3 * k], [2, 3.1 * k]]);
    assert.ok(result.every(s => s.color === 'orange'));
  });

  it('bounds short excursions and leaves segment gaps and input intact', () => {
    const data = points([[0, 179], [1, 181], [2, 179]]);
    const before = JSON.stringify(data);
    const result = colors.stops([data, points([[30, 200]])], settings, d3);
    assert.equal(JSON.stringify(data), before);
    assert.equal(result[result.length - 1].entry.mills, 30 * minute);
    assert.equal(result[result.length - 1].color, 'yellow');
    assert.ok(result.some(s => s.color === 'yellow' &&
      s.entry.mills < 2 * minute));
    assert.ok(result.every(s => s.entry.mills <= 2 * minute ||
      s.entry.mills === 30 * minute));
  });
});
