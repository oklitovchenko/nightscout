'use strict';

var MAX_GAP = require('../times').mins(10).msecs;

module.exports = function glucoseLine (client, d3) {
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

  function warning (entry) {
    var limits = client.settings.thresholds;
    return entry.mgdl < limits.bgTargetBottom ||
      entry.mgdl > limits.bgTargetTop;
  }

  function colorStops (groups) {
    var stops = [];
    groups.forEach(function (group) {
      group.forEach(function (entry) {
        var stop = { entry: entry, color: entry.color,
          glow: Number(warning(entry)) };
        var last = stops[stops.length - 1];
        var before = stops[stops.length - 2];
        if (last && before && last.color === stop.color &&
            before.color === stop.color && last.glow === stop.glow &&
            before.glow === stop.glow) {
          stops[stops.length - 1] = stop;
        } else {
          stops.push(stop);
        }
      });
    });
    var smooth = [];
    stops.forEach(function (stop, index) {
      var previous = stops[index - 1];
      if (previous && previous.color !== stop.color) {
        var interpolate = d3.interpolateHsl(previous.color, stop.color);
        [0.25, 0.5, 0.75].forEach(function (fraction) {
          smooth.push({ entry: { mills: previous.entry.mills +
            (stop.entry.mills - previous.entry.mills) * fraction },
          color: interpolate(fraction),
          glow: previous.glow + (stop.glow - previous.glow) * fraction });
        });
      }
      smooth.push(stop);
    });
    return smooth;
  }

  function draw (group, x, y, name, height, tooltip) {
    var groups = segments();
    var isolated = new Set();
    groups.forEach(function (data) {
      if (data.length === 1) isolated.add(data[0]);
    });
    var paths = groups.filter(function (data) { return data.length > 1; });
    var id = 'sgv-' + name;
    var layer = group.selectAll('g.sgv-lines').data([null]).join('g')
      .attr('class', 'sgv-lines')
      .attr('clip-path', 'url(#' + id + '-clip)');
    // Readings stay below calibration, treatment and forecast markers.
    layer.lower();
    var defs = layer.selectAll('defs').data([null]).join('defs');
    defs.selectAll('clipPath').data([null]).join('clipPath')
      .attr('id', id + '-clip')
      .selectAll('rect').data([null]).join('rect')
      .attr('width', x.range()[1]).attr('height', height);
    var stops = colorStops(groups);
    var first = stops.length ? stops[0].entry.mills : 0;
    var last = stops.length ? stops[stops.length - 1].entry.mills : first;
    ['color', 'glow'].forEach(function (kind) {
      var gradient = defs.selectAll('linearGradient.' + kind)
        .data([null]).join('linearGradient').attr('class', kind)
        .attr('id', id + '-' + kind).attr('gradientUnits', 'userSpaceOnUse')
        .attr('x1', x(first)).attr('x2', x(last))
        .attr('y1', 0).attr('y2', 0);
      gradient.selectAll('stop').data(stops).join('stop')
        .attr('offset', function (stop) {
          return last === first ? 0
            : (stop.entry.mills - first) / (last - first);
        })
        .attr('stop-color', function (stop) { return stop.color; })
        .attr('stop-opacity', function (stop) {
          return kind === 'glow' ? stop.glow * 0.65 : 1;
        });
    });
    var line = d3.line().x(function (entry) { return x(entry.mills); })
      .y(function (entry) { return y(client.sbx.scaleEntry(entry)); })
      .curve(d3.curveMonotoneX);

    if (tooltip) {
      var filter = defs.selectAll('filter').data([null]).join('filter')
        .attr('id', id + '-blur').attr('filterUnits', 'userSpaceOnUse')
        .attr('x', 0).attr('y', 0)
        .attr('width', x.range()[1]).attr('height', height);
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
          return groups.map(line).join(' ');
        } : line).attr('fill', 'none')
        .attr('stroke', stroke).attr('stroke-width', width)
        .attr('stroke-linecap', 'round').attr('stroke-linejoin', 'round');
    }
    if (tooltip) {
      paint('sgv-glow', 10, 'url(#' + id + '-glow)', true)
        .attr('filter', 'url(#' + id + '-blur)')
        .style('pointer-events', 'none');
    }
    paint('sgv-line', tooltip ? 3 : 1.5, 'url(#' + id + '-color)')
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
    if (from === undefined) {
      layer.attr('mask', null);
      return;
    }
    var chart = client.chart;
    var width = chart.xScale2.range()[1];
    if (!(width > 0)) {
      layer.attr('mask', null);
      return;
    }
    var start = Math.max(0, Math.min(1, chart.xScale2(from) / width));
    var end = Math.max(start, Math.min(1, chart.xScale2(to) / width));
    var defs = layer.select('defs');
    defs.selectAll('linearGradient.brush').data([null]).join('linearGradient')
      .attr('class', 'brush').attr('id', 'sgv-brush-opacity')
      .selectAll('stop').data([
        [0, 0.5], [start, 0.5], [start, 1],
        [end, 1], [end, 0.5], [1, 0.5]
      ]).join('stop').attr('offset', function (stop) { return stop[0]; })
      .attr('stop-color', 'white')
      .attr('stop-opacity', function (stop) { return stop[1]; });
    defs.selectAll('mask').data([null]).join('mask')
      .attr('id', 'sgv-context-mask').attr('maskUnits', 'userSpaceOnUse')
      .attr('x', 0).attr('y', 0)
      .attr('width', width).attr('height', chart.contextHeight)
      .selectAll('rect').data([null]).join('rect')
      .attr('width', width).attr('height', chart.contextHeight)
      .attr('fill', 'url(#sgv-brush-opacity)');
    layer.attr('mask', 'url(#sgv-context-mask)');
  }

  return { draw: draw, highlight: highlight };
};
