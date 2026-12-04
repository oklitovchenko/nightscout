'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const obstacles = require('../../lib/client/curve-obstacles');
const line = () => d3.line().x(p => p[0]).y(p => p[1])
  .curve(d3.curveMonotoneX);
const covered = (points, x, y) => points.some(p =>
  Math.hypot(Math.max(0, Math.abs(x - p.x) - p.width / 2),
    Math.max(0, Math.abs(y - p.y) - p.height / 2)) <= p.radius + 0.001);

describe('data-derived curve obstacles', () => {
  it('covers visible monotone curves without changing paths or input', () => {
    const data = [[-100, 200], [20, 180], [150, 40], [300, 190], [500, 20]];
    const before = JSON.stringify(data), draw = line(), path = draw(data);
    const points = obstacles([data], draw, 400, 200);
    assert.strictEqual(draw.context(), null);
    let start;
    draw.context({
      moveTo(x, y) { start = [x, y]; },
      closePath() {},
      lineTo(x, y) { start = [x, y]; },
      bezierCurveTo(x1, y1, x2, y2, x3, y3) {
        for (let i = 0; i <= 100; i++) {
          const t = i / 100, u = 1 - t;
          const x = u ** 3 * start[0] + 3 * u * u * t * x1 +
            3 * u * t * t * x2 + t ** 3 * x3;
          const y = u ** 3 * start[1] + 3 * u * u * t * y1 +
            3 * u * t * t * y2 + t ** 3 * y3;
          if (x >= 0 && x <= 400 && y >= 0 && y <= 200) {
            assert.ok(covered(points, x, y), 'uncovered curve point');
          }
        }
        start = [x3, y3];
      }
    })(data);
    draw.context(null);
    assert.equal(draw(data), path);
    assert.equal(JSON.stringify(data), before);
    assert.ok(points.length > 10 && points.length < 1000);
  });

  it('keeps separate paths and singleton readings disconnected', () => {
    const points = obstacles([[[0, 40], [40, 40]], [[200, 40], [240, 40]],
      [[100, 100]]], line(), 400, 200);
    assert.ok(covered(points, 20, 40));
    assert.ok(covered(points, 220, 40));
    assert.ok(!covered(points, 120, 40));
    assert.ok(!covered(points, 100, 100));
    const close = obstacles([[[0, 10], [1, 10]], [[2, 190], [3, 190]]],
      line(), 400, 200);
    assert.ok(!covered(close, 1, 100));
  });

  it('covers steep and vertical segments within plot boundaries', () => {
    const points = obstacles([[[80, -100], [80, 500]],
      [[100, -500], [101, 700]]], line(), 400, 200);
    for (let y = 0; y <= 200; y++) {
      assert.ok(covered(points, 80, y));
    }
    assert.ok(points.every(p => Number.isFinite(p.radius)));
    assert.ok(points.length < 1000);
  });

  it('coalesces dense continuous readings into screen-sized bounds', () => {
    const data = Array.from({ length: 10000 }, (_, i) =>
      [i / 25, 100 + Math.sin(i / 10) * 20]);
    const points = obstacles([data], line(), 400, 200);
    assert.ok(points.length < 200);
    data.forEach(([x, y]) => assert.ok(covered(points, x, y)));
    assert.ok(points.every(p => p.width <= 4.001));
  });

  it('skips offscreen curves and empty plots and restores the context', () => {
    const draw = line(), context = draw.context();
    assert.deepEqual(obstacles([[[500, 0], [600, 20]]], draw, 400, 200), []);
    assert.deepEqual(obstacles([[[0, -100], [100, -90]]], draw, 400, 200), []);
    assert.deepEqual(obstacles([], draw, 0, 200), []);
    assert.deepEqual(obstacles([], draw, 400, NaN), []);
    assert.strictEqual(draw.context(), context);
  });

  it('restores an existing context if a coordinate accessor fails', () => {
    const context = { moveTo() {}, lineTo() {}, closePath() {} };
    const draw = line().context(context).y(() => {
      throw new Error('synthetic accessor failure');
    });
    assert.throws(() => obstacles([[[0, 40], [40, 40]]], draw, 400, 200),
      /synthetic accessor failure/);
    assert.strictEqual(draw.context(), context);
  });
});
