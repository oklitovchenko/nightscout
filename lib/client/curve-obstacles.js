'use strict';

// Bound the same D3 Bezier curves in narrow screen-space columns.
// Convex hulls cover the stroke without querying native SVG geometry.
module.exports = function curveObstacles (groups, line, width, height) {
  var result = [];
  if (!(width > 0) || !(height > 0) ||
      !Number.isFinite(width) || !Number.isFinite(height)) return result;
  var tail;
  function middle (a, b) {
    return [a[0] / 2 + b[0] / 2, a[1] / 2 + b[1] / 2];
  }
  function bound (a, b, c, d, depth) {
    var left = Math.max(-4, Math.min(a[0], b[0], c[0], d[0]));
    var right = Math.min(width + 4, Math.max(a[0], b[0], c[0], d[0]));
    var top = Math.max(-4, Math.min(a[1], b[1], c[1], d[1]));
    var bottom = Math.min(height + 4, Math.max(a[1], b[1], c[1], d[1]));
    if (![left, right, top, bottom].every(Number.isFinite)) return;
    if (left > right || top > bottom) return;
    if (right - left <= 4 || depth >= 16) {
      if (tail && Math.max(right, tail.x + tail.width / 2) -
          Math.min(left, tail.x - tail.width / 2) <= 4) {
        left = Math.min(left, tail.x - tail.width / 2);
        right = Math.max(right, tail.x + tail.width / 2);
        top = Math.min(top, tail.y - tail.height / 2);
        bottom = Math.max(bottom, tail.y + tail.height / 2);
      } else {
        tail = { radius: 4 };
        result.push(tail);
      }
      Object.assign(tail, { x: (left + right) / 2, y: (top + bottom) / 2,
        width: right - left, height: bottom - top });
      return;
    }
    var ab = middle(a, b), bc = middle(b, c), cd = middle(c, d);
    var abc = middle(ab, bc), bcd = middle(bc, cd);
    var center = middle(abc, bcd);
    bound(a, ab, abc, center, depth + 1);
    bound(center, bcd, cd, d, depth + 1);
  }
  var previous;
  var context = line.context();
  line.context({
    moveTo: function (x, y) { previous = [x, y]; tail = null; },
    closePath: function () {},
    lineTo: function (x, y) {
      var end = [x, y];
      bound(previous, previous, end, end, 0);
      previous = end;
    },
    bezierCurveTo: function (x1, y1, x2, y2, x, y) {
      var end = [x, y];
      bound(previous, [x1, y1], [x2, y2], end, 0);
      previous = end;
    }
  });
  try {
    groups.forEach(function (data) { line(data); });
  } finally {
    line.context(context);
  }
  return result;
};
