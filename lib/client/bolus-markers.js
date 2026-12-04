'use strict';

function connector (marker, anchor) {
  return { x1: anchor.x, y1: anchor.y, x2: anchor.x,
    y2: marker.y + (anchor.y < marker.y ? -1 : 1) * marker.height / 2 };
}

function curveObstacles (focus, width) {
  var points = [];
  focus.selectAll('path.sgv-line').each(function () {
    if (!this.getTotalLength || !this.getPointAtLength) return;
    var path = this, length = path.getTotalLength();
    if (!(length > 0) || !(width > 0)) return;
    // Monotone chart paths have ordered x coordinates, even on log scales.
    function atX (x) {
      var low = 0, high = length;
      for (var i = 0; i < 24; i++) {
        var middle = (low + high) / 2;
        if (path.getPointAtLength(middle).x < x) low = middle;
        else high = middle;
      }
      return (low + high) / 2;
    }
    var start = atX(0), end = atX(width);
    var count = Math.max(1, Math.ceil(Math.min(width / 2, (end - start) / 3)));
    var step = (end - start) / count;
    for (var sample = 0; sample <= count; sample++) {
      var point = path.getPointAtLength(start + step * sample);
      if (point.x >= 0 && point.x <= width) {
        points.push({ x: point.x, y: point.y, radius: step / 2 + 4 });
      }
    }
  });
  return points;
}

// Merge colliding captions in screen space; preserve every original anchor.
function layout (items, width, height, obstacles) {
  var result = new Map();
  if (width < 56 || height < 52) return result;
  function caption (anchors) {
    var total = anchors.reduce(function (sum, item) {
      return sum + Number(item.units === undefined ? item.label : item.units);
    }, 0);
    var label = anchors.length === 1 ? anchors[0].label :
      'Σ' + Number(total.toPrecision(12));
    var first = anchors[0].x, last = anchors[anchors.length - 1].x;
    var size = Math.min(width, Math.max(56, label.length * 14 + 20,
      last - first + 12));
    var x = Math.max(size / 2, Math.min(width - size / 2, (first + last) / 2));
    return { anchors: anchors, label: label, width: size, height: 38,
      x: x, treatment: anchors[0].treatment };
  }
  var occupied = (obstacles || []).concat(items.map(function (item) {
    return { x: item.x, y: item.y, radius: 4 };
  }));
  var groups = [];
  function position (group) {
    var nearby = occupied.filter(function (obstacle) {
      return Math.abs(group.x - obstacle.x) <
        group.width / 2 + obstacle.radius + 8;
    });
    var mean = group.anchors.reduce(function (sum, anchor) {
      return sum + anchor.y;
    }, 0) / group.anchors.length;
    var bestScore = Infinity, bestClashes = Infinity;
    for (var row = 0; row < 2 * Math.ceil(height / 8); row++) {
      var offset = (group.height / 2 + 16 + Math.floor(row / 2) * 8) *
        (row % 2 ? 1 : -1);
      var y = Math.max(group.height / 2 + 1,
        Math.min(height - group.height / 2 - 1, mean + offset));
      var score = nearby.reduce(function (sum, obstacle) {
        var dx = Math.max(0, Math.abs(group.x - obstacle.x) - group.width / 2);
        var dy = Math.max(0, Math.abs(y - obstacle.y) - group.height / 2);
        return sum + Number(Math.hypot(dx, dy) < obstacle.radius + 8);
      }, 0);
      var clashes = groups.reduce(function (sum, previous) {
        return sum + Number(Math.abs(group.x - previous.x) <
          (group.width + previous.width) / 2 + 8 &&
          Math.abs(y - previous.y) < (group.height + previous.height) / 2 + 8);
      }, 0);
      if (clashes < bestClashes ||
          (clashes === bestClashes && score < bestScore)) {
        bestClashes = clashes; bestScore = score; group.y = y;
      }
      if (!clashes && !score) break;
    }
    return bestClashes;
  }
  items.slice().sort(function (a, b) { return a.x - b.x; })
    .forEach(function (item) {
      var group = caption([item]);
      while (position(group) && groups.length) {
        var previous = groups[groups.length - 1];
        if (Math.abs(group.x - previous.x) >=
            (group.width + previous.width) / 2 + 8) break;
        groups.pop();
        group = caption(previous.anchors.concat(group.anchors));
      }
      groups.push(group);
    });
  groups.forEach(function (group) {
    group.anchors.forEach(function (anchor) {
      result.set(anchor.treatment, group);
    });
  });
  return result;
}

function draw (focus, group, marker, anchorX, anchorY, treatment, describe) {
  var defs = focus.selectAll('defs.bolus-defs').data([null]).join('defs')
    .attr('class', 'bolus-defs');
  defs.selectAll('filter').data([null]).join('filter')
    .attr('id', 'bolus-halo').attr('x', '-30%').attr('y', '-50%')
    .attr('width', '160%').attr('height', '200%')
    .selectAll('feGaussianBlur').data([null]).join('feGaussianBlur')
    .attr('stdDeviation', 2);
  var dx = marker.x - anchorX, dy = marker.y - anchorY;
  group.selectAll('*').remove();
  group.classed('bolus-marker', true);
  group.append('circle').attr('class', 'bolus-anchor').attr('r', 3);
  if (marker.treatment !== treatment) return;
  var badge = group;
  if (marker.anchors.length > 1) {
    badge = group.append('g').attr('class', 'bolus-summary')
      .on('mousedown touchstart mouseover', function (event) {
        event.stopPropagation();
      });
    badge.append('title').text(marker.anchors.map(function (anchor) {
      return describe(anchor.treatment);
    }).join('\n'));
  }
  ['bolus-backdrop', 'bolus-glow', 'bolus-badge'].forEach(function (name) {
    badge.append('rect').attr('class', name)
      .attr('x', dx - marker.width / 2).attr('y', dy - marker.height / 2)
      .attr('width', marker.width).attr('height', marker.height).attr('rx', 8);
  });
  // SVG paint works on legacy kiosks without CSS backdrop-filter support.
  badge.select('.bolus-backdrop').attr('fill', 'black')
    .attr('fill-opacity', 0.85).attr('stroke', 'none');
  badge.select('.bolus-glow').attr('filter', 'url(#bolus-halo)');
  badge.append('text').attr('class', 'bolus-dose')
    .attr('x', dx).attr('y', dy).attr('dy', '.35em')
    .text(marker.label);
}

function drawConnectors (focus, markers, obstacles, width, height) {
  var badges = Array.from(new Set(markers.values()));
  var defs = focus.selectAll('defs.bolus-defs').data([null]).join('defs')
    .attr('class', 'bolus-defs');
  var mask = defs.selectAll('mask').data([null]).join('mask')
    .attr('id', 'bolus-connector-mask').attr('maskUnits', 'userSpaceOnUse')
    .attr('x', 0).attr('y', 0).attr('width', width).attr('height', height);
  mask.selectAll('rect.mask-area').data([null]).join('rect')
    .attr('class', 'mask-area')
    .attr('width', width).attr('height', height).attr('fill', 'white');
  // Transparent badges must also hide connectors that belong to other doses.
  mask.selectAll('rect.badge-cutout').data(badges).join('rect')
    .attr('class', 'badge-cutout').attr('fill', 'black').attr('rx', 12)
    .attr('x', function (d) { return d.x - d.width / 2 - 4; })
    .attr('y', function (d) { return d.y - d.height / 2 - 4; })
    .attr('width', function (d) { return d.width + 8; })
    .attr('height', function (d) { return d.height + 8; });
  mask.selectAll('circle').data(obstacles).join('circle')
    .attr('cx', function (d) { return d.x; })
    .attr('cy', function (d) { return d.y; })
    .attr('r', function (d) { return d.radius + 4; }).attr('fill', 'black');
  var layer = focus.selectAll('g.bolus-connectors').data([null]).join('g')
    .attr('class', 'bolus-connectors')
    .attr('mask', 'url(#bolus-connector-mask)')
    .style('pointer-events', 'none');
  layer.lower();
  var lines = [];
  badges.forEach(function (marker) {
    marker.anchors.forEach(function (anchor) {
      lines.push(connector(marker, anchor));
    });
  });
  layer.selectAll('line').data(lines).join('line')
    .attr('class', 'bolus-connector')
    .attr('x1', function (d) { return d.x1; })
    .attr('y1', function (d) { return d.y1; })
    .attr('x2', function (d) { return d.x2; })
    .attr('y2', function (d) { return d.y2; });
}

module.exports = { layout: layout, draw: draw, drawConnectors: drawConnectors,
  curveObstacles: curveObstacles };
