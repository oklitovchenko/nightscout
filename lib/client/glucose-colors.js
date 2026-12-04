'use strict';

var MMOL_TO_MGDL = require('../constants').MMOL_TO_MGDL;
var LOW_RED = 3 * MMOL_TO_MGDL;
var HIGH_OFFSET = 2 * MMOL_TO_MGDL;
var RED_OFFSET = 4 * MMOL_TO_MGDL;
var HALF_FADE = require('../times').secs(15).msecs;

function color (value, settings) {
  var limits = settings.thresholds;
  if (!Number.isFinite(value) || settings.theme === 'default') return 'grey';
  if (settings.theme === 'colors') {
    if (value < LOW_RED) return 'red';
    if (value < limits.bgTargetBottom) return 'orange';
    if (value <= limits.bgTargetTop) return '#4cff00';
    if (value < limits.bgTargetTop + HIGH_OFFSET) return 'yellow';
    return value > limits.bgTargetTop + RED_OFFSET ? 'red' : 'orange';
  }
  if (value > limits.bgHigh) return 'red';
  if (value > limits.bgTargetTop) return 'yellow';
  if (value < limits.bgLow) return 'red';
  if (value < limits.bgTargetBottom) return 'yellow';
  return 'grey';
}

function stops (groups, settings, d3, project, timeScale) {
  project = project || function (value) { return value; };
  const pixel = timeScale || (time => time);
  const time = timeScale ? x => +timeScale.invert(x) : x => x;
  var limits = settings.thresholds;
  var thresholds = (settings.theme === 'colors'
    ? [LOW_RED, limits.bgTargetBottom, limits.bgTargetTop,
      limits.bgTargetTop + HIGH_OFFSET, limits.bgTargetTop + RED_OFFSET]
    : [limits.bgLow, limits.bgTargetBottom, limits.bgTargetTop, limits.bgHigh])
    .filter(Number.isFinite);
  var result = [];
  function stop (time, shade, glow) {
    result.push({ entry: { mills: time }, color: shade, glow: glow });
  }
  groups.forEach(function (data) {
    if (!data.length) return;
    var curves = [];
    d3.line().x(function (entry) { return pixel(entry.mills); })
      .y(function (entry) { return project(entry.mgdl); })
      .curve(d3.curveMonotoneX).context({
        moveTo: function () {}, closePath: function () {},
        lineTo: function () { curves.push(null); },
        bezierCurveTo: function (x1, y1, x2, y2) {
          curves.push([y1, y2]);
        }
      })(data);
    var points = [data[0]];
    data.slice(1).forEach(function (entry, index) {
      var previous = data[index];
      var crossings = thresholds.map(function (value) {
        var fraction = (value - previous.mgdl) /
          (entry.mgdl - previous.mgdl);
        var controls = curves[index];
        if (controls && fraction > 0 && fraction < 1) {
          var start = project(previous.mgdl), end = project(entry.mgdl);
          var target = project(value), low = 0, high = 1;
          for (var step = 0; step < 24; step++) {
            var t = (low + high) / 2, u = 1 - t;
            var at = u * u * u * start + 3 * u * u * t * controls[0] +
              3 * u * t * t * controls[1] + t * t * t * end;
            if ((at < target) === (end > start)) low = t;
            else high = t;
          }
          fraction = (low + high) / 2;
        }
        const left = pixel(previous.mills);
        return { fraction: fraction, mgdl: value,
          mills: time(left + (pixel(entry.mills) - left) * fraction) };
      }).filter(function (point) {
        return point.fraction > 0 && point.fraction < 1;
      }).sort(function (a, b) { return a.mills - b.mills; });
      points.push.apply(points, crossings);
      points.push(entry);
    });
    var runs = [];
    points.slice(1).forEach(function (point, index) {
      var previous = points[index];
      var value = (previous.mgdl + point.mgdl) / 2;
      var shade = color(value, settings);
      var glow = Number(value < limits.bgTargetBottom ||
        value > limits.bgTargetTop);
      var last = runs[runs.length - 1];
      if (last && last.color === shade && last.glow === glow) {
        last.end = point.mills;
      } else {
        runs.push({ start: previous.mills, end: point.mills,
          color: shade, glow: glow });
      }
    });
    if (!runs.length) {
      stop(data[0].mills, color(data[0].mgdl, settings),
        Number(data[0].mgdl < limits.bgTargetBottom ||
          data[0].mgdl > limits.bgTargetTop));
      return;
    }
    stop(runs[0].start, runs[0].color, runs[0].glow);
    runs.slice(1).forEach(function (next, index) {
      var before = runs[index], time = next.start;
      var half = Math.min(HALF_FADE, (time - before.start) / 2,
        (next.end - time) / 2);
      var start = time - half, end = time + half;
      // Keep very brief critical excursions fully red, not partly blended.
      if (settings.theme === 'colors' && next.color === 'red') {
        start = time - Math.min(2 * HALF_FADE, (time - before.start) / 2);
        end = time;
      } else if (settings.theme === 'colors' && before.color === 'red') {
        start = time;
        end = time + Math.min(2 * HALF_FADE, (next.end - time) / 2);
      }
      var interpolate = d3.interpolateHsl(before.color, next.color);
      [0, 0.25, 0.5, 0.75, 1].forEach(function (fraction) {
        stop(start + (end - start) * fraction,
          fraction === 0 ? before.color : fraction === 1 ? next.color :
            interpolate(fraction),
          before.glow + (next.glow - before.glow) * fraction);
      });
    });
    var last = runs[runs.length - 1];
    stop(last.end, last.color, last.glow);
  });
  return result;
}

module.exports = { color: color, stops: stops };
