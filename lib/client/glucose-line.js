'use strict';

var smoothGlucose = require('./glucose-smoothing');
var glucoseColors = require('./glucose-colors');
var curveObstacles = require('./curve-obstacles');
var MAX_GAP = require('../times').mins(10).msecs;

module.exports = function glucoseLine (client, d3) {
  var curveCache = { key: null, width: 0, height: 0, obstacles: [] };
  function segments () {
    var result = [], current = [];
    client.entries.forEach(function (entry) {
      if (entry.type !== 'sgv') return;
      if (!Number.isFinite(entry.mills) || !Number.isFinite(entry.mgdl) ||
          entry.mgdl < 39 || entry.color === 'transparent') {
        current = [];
        return;
      }
      var previous = current[current.length - 1];
      if (previous && entry.mills === previous.mills) {
        current[current.length - 1] = entry;
        return;
      }
      if (!previous || entry.mills < previous.mills ||
          entry.mills - previous.mills > MAX_GAP) {
        current = [];
        result.push(current);
      }
      current.push(entry);
    });
    return result;
  }

  function draw (group, x, y, name, height, tooltip) {
    var groups = segments();
    var isolated = new Set();
    groups.forEach(function (data) {
      if (data.length === 1) isolated.add(data[0]);
    });
    var paths = groups.filter(function (data) { return data.length > 1; });
    var id = 'sgv-' + name;
    var range = x.range();
    var width = range[range.length - 1];
    var layer = group.selectAll('g.sgv-lines').data([null]).join('g')
      .attr('class', 'sgv-lines')
      .attr('clip-path', 'url(#' + id + '-clip)');
    // Readings stay below calibration, treatment and forecast markers.
    layer.lower();
    var defs = layer.selectAll('defs').data([null]).join('defs');
    defs.selectAll('clipPath.plot-clip').data([null]).join('clipPath')
      .attr('class', 'plot-clip').attr('id', id + '-clip')
      .selectAll('rect').data([null]).join('rect')
      .attr('width', width).attr('height', height);
    var display = new Map();
    groups.forEach(function (data) {
      display.set(data, smoothGlucose(data));
    });
    var stops = glucoseColors.stops(Array.from(display.values()),
      client.settings, d3, function (value) {
        return y(client.utils.scaleMgdl(value));
      }, range.length > 2 ? x : null);
    var first = x(stops.length ? stops[0].entry.mills : 0);
    var last = stops.length ? x(stops[stops.length - 1].entry.mills) : first;
    ['color', 'glow'].forEach(function (kind) {
      var gradient = defs.selectAll('linearGradient.' + kind)
        .data([null]).join('linearGradient').attr('class', kind)
        .attr('id', id + '-' + kind).attr('gradientUnits', 'userSpaceOnUse')
        .attr('x1', first).attr('x2', last)
        .attr('y1', 0).attr('y2', 0);
      gradient.selectAll('stop').data(stops).join('stop')
        .attr('offset', function (stop) {
          return last === first ? 0
            : (x(stop.entry.mills) - first) / (last - first);
        })
        .attr('stop-color', function (stop) { return stop.color; })
        .attr('stop-opacity', function (stop) {
          return kind === 'glow' ? stop.glow * 0.65 : 1;
        });
    });
    var line = d3.line().x(function (entry) { return x(entry.mills); })
      .y(function (entry) { return y(client.sbx.scaleEntry(entry)); })
      .curve(d3.curveMonotoneX);

    var shapes = new Map();
    paths.forEach(function (data) {
      shapes.set(data, line(display.get(data)));
    });
    function displayLine (entries) { return shapes.get(entries); }

    if (name === 'focus') {
      var key = paths.map(displayLine).join(' ');
      if (key !== curveCache.key || width !== curveCache.width ||
          height !== curveCache.height) {
        curveCache = { key: key, width: width, height: height,
          obstacles: curveObstacles(paths.map(function (data) {
            return display.get(data);
          }), line, width, height) };
      }
    }

    if (tooltip) {
      var filter = defs.selectAll('filter').data([null]).join('filter')
        .attr('id', id + '-blur').attr('filterUnits', 'userSpaceOnUse')
        .attr('x', 0).attr('y', 0)
        .attr('width', width).attr('height', height);
      filter.selectAll('feGaussianBlur').data([null]).join('feGaussianBlur')
        .attr('stdDeviation', 3);
      filter.selectAll('feOffset').data([null]).join('feOffset')
        .attr('dx', 0).attr('dy', 1);
    }

    function paint (className, width, stroke, combined) {
      var data = combined && paths.length ? [paths] : paths;
      return layer.selectAll('path.' + className).data(data).join('path')
        .attr('class', className)
        .attr('d', combined ? function (groups) {
          return groups.map(displayLine).join(' ');
        } : displayLine).attr('fill', 'none')
        .attr('stroke', stroke).attr('stroke-width', width)
        .attr('stroke-linecap', 'round').attr('stroke-linejoin', 'round');
    }
    if (tooltip) {
      paint('sgv-glow', 10, 'url(#' + id + '-glow)', true)
        .attr('filter', 'url(#' + id + '-blur)')
        .style('pointer-events', 'none');
    }
    paint('sgv-line', tooltip ? 3 : 2, 'url(#' + id + '-color)')
      .style('pointer-events', 'none');
    if (tooltip) {
      var bisect = d3.bisector(function (entry) { return entry.mills; }).center;
      paint('sgv-hit', 14, 'transparent').style('pointer-events', 'stroke')
        .on('mousemove', function (event, data) {
          var time = x.invert(d3.pointer(event, group.node())[0]).getTime();
          tooltip(event, data[bisect(data, time)]);
        })
        .on('mouseout', function () {
          client.tooltip.style('display', 'none');
        });
    }
    return isolated;
  }

  function highlight (group, from, to) {
    var layer = group.select('g.sgv-lines');
    if (layer.empty()) return;
    var chart = client.chart;
    var width = chart.xScale2.range()[1];
    var active = from !== undefined && width > 0;
    layer.selectAll('path.sgv-line').style('opacity', active ? 0.5 : 1);
    var start = active ? Math.max(0, chart.xScale2(from)) : 0;
    var end = active ? Math.min(width, chart.xScale2(to)) : 0;
    layer.select('defs').selectAll('clipPath.selection-clip')
      .data([null]).join('clipPath').attr('class', 'selection-clip')
      .attr('id', 'sgv-context-selection')
      .selectAll('rect').data([null]).join('rect')
      .attr('x', start).attr('width', Math.max(0, end - start))
      .attr('height', chart.contextHeight);
    var lines = active ? layer.selectAll('path.sgv-line').nodes() : [];
    layer.selectAll('path.sgv-selected').data(lines).join('path')
      .attr('class', 'sgv-selected').attr('fill', 'none')
      .attr('d', function (node) { return node.getAttribute('d'); })
      .attr('stroke', 'url(#sgv-context-color)').attr('stroke-width', 2)
      .attr('clip-path', 'url(#sgv-context-selection)')
      .style('pointer-events', 'none');
  }

  return { draw: draw, highlight: highlight,
    obstacles: function () { return curveCache.obstacles; } };
};
