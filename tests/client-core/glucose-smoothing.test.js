'use strict';

const assert = require('assert');
const smooth = require('../../lib/client/glucose-smoothing');
const minute = 60000;
const readings = values => values.map((mgdl, i) => ({
  mills: i * minute, mgdl, color: '#4cff00'
}));

describe('three-minute display smoothing', function () {
  it('averages a centered time window without changing source readings', () => {
    const data = readings([100, 120, 100, 120, 100]);
    const before = JSON.stringify(data);
    const result = smooth(data);
    assert.deepEqual(result.map(e => e.mgdl),
      [100, 320 / 3, 340 / 3, 320 / 3, 100]);
    assert.equal(JSON.stringify(data), before);
    assert.deepEqual(result.map(e => e.mills), data.map(e => e.mills));
    assert.equal(result[1].color, data[1].color);
  });

  it('discards cached unit conversions only on averaged display copies', () => {
    const data = readings([100, 160, 100]);
    data[1].scaled = 8.9;
    data[1].mmol = 8.9;
    const result = smooth(data);
    assert.equal(result[1].mgdl, 120);
    assert.equal(result[1].scaled, undefined);
    assert.equal(result[1].mmol, undefined);
    assert.equal(data[1].scaled, 8.9);
    assert.equal(data[1].mgdl, 160);
  });

  it('uses timestamps rather than a fixed sample count', () => {
    const data = readings([100, 160, 100, 120]);
    data[2].mills = 5 * minute;
    data[3].mills = 10 * minute;
    assert.deepEqual(smooth(data).map(e => e.mgdl), [100, 130, 100, 120]);
  });

  it('preserves endpoints, sparse readings and an empty segment', () => {
    assert.deepEqual(smooth([]), []);
    const data = readings([100, 110]);
    assert.deepEqual(smooth(data), data);
    const sparse = readings([100, 180, 100]);
    sparse.forEach((entry, i) => { entry.mills = i * 5 * minute; });
    assert.deepEqual(smooth(sparse), sparse);
  });
});
