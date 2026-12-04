'use strict';

function connector (item) {
  var dx = item.x - item.anchorX, dy = item.y - item.anchorY;
  var edge = Math.max(0, 1 - Math.min(
    item.width / 2 / Math.abs(dx), item.height / 2 / Math.abs(dy)));
  return { x1: item.anchorX, y1: item.anchorY,
    x2: item.anchorX + dx * edge, y2: item.anchorY + dy * edge };
}

function crosses (a, b) {
  function side (line, x, y) {
    return (line.x2 - line.x1) * (y - line.y1) -
      (line.y2 - line.y1) * (x - line.x1);
  }
  var ab1 = side(a, b.x1, b.y1), ab2 = side(a, b.x2, b.y2);
  var ba1 = side(b, a.x1, a.y1), ba2 = side(b, a.x2, a.y2);
  var sharedAnchor = a.x1 === b.x1 && a.y1 === b.y1;
  if (Math.abs(ab1) < 0.001 && Math.abs(ab2) < 0.001) {
    var axis = Math.abs(a.x2 - a.x1) > Math.abs(a.y2 - a.y1) ? 'x' : 'y';
    var a1 = a[axis + '1'], a2 = a[axis + '2'];
    var b1 = b[axis + '1'], b2 = b[axis + '2'];
    var overlap = Math.min(Math.max(a1, a2), Math.max(b1, b2)) -
      Math.max(Math.min(a1, a2), Math.min(b1, b2));
    return overlap > 0.001 || (overlap >= 0 && !sharedAnchor);
  }
  // Separate treatments at the same instant may share just their start dot.
  if (sharedAnchor) return false;
  return ab1 * ab2 <= 0 && ba1 * ba2 <= 0;
}

// Keep the timestamp anchor fixed while placing readable dose badges nearby.
function layout (items, width, height, obstacles) {
  var occupied = (obstacles || []).concat(items.map(function (item) {
    return { x: item.x, y: item.y, radius: 4 };
  }));
  function clear (a, b) {
    var dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
    if (b.width) return dx >= (a.width + b.width) / 2 + 8 ||
      dy >= (a.height + b.height) / 2 + 8;
    return Math.hypot(Math.max(0, dx - a.width / 2),
      Math.max(0, dy - a.height / 2)) >= b.radius + 8;
  }
  var choices = items.slice().sort(function (a, b) { return a.x - b.x; })
    .map(function (item) {
      var badgeWidth = Math.max(56, item.label.length * 14 + 20);
      var badgeHeight = 38;
      var stepX = badgeWidth + 12, stepY = badgeHeight + 12;
      var candidates = [], seen = new Set();
      for (var column = 0; column <= 2 * Math.ceil(width / stepX); column++) {
        var shift = Math.ceil(column / 2) * stepX * (column % 2 ? 1 : -1);
        var x = Math.max(badgeWidth / 2 + 6,
          Math.min(width - badgeWidth / 2 - 6, item.x + shift));
        for (var row = 0; row <= 2 * Math.ceil(height / stepY); row++) {
          var offset = (badgeHeight / 2 + 16 + Math.floor(row / 2) * stepY) *
            (row % 2 ? 1 : -1);
          var y = Math.max(badgeHeight / 2 + 6,
            Math.min(height - badgeHeight / 2 - 6, item.y + offset));
          if (x > width - badgeWidth / 2 - 6 ||
              y > height - badgeHeight / 2 - 6) continue;
          var key = x + ':' + y;
          if (seen.has(key)) continue;
          seen.add(key);
          var candidate = Object.assign({}, item, { x: x, y: y,
            anchorX: item.x, anchorY: item.y,
            width: badgeWidth, height: badgeHeight,
            distance: Math.pow(x - item.x, 2) + Math.pow(y - item.y, 2) });
          if (occupied.every(function (other) {
            return clear(candidate, other);
          })) {
            candidates.push(candidate);
          }
        }
      }
      return candidates.sort(function (a, b) {
        return a.distance - b.distance;
      });
    });
  var placed = [], best = [], attempts = 0;
  // Bound work for long historical ranges; never relax crossing constraints.
  var MAX_LAYOUT_ATTEMPTS = 10000;
  function arrange (index) {
    if (placed.length > best.length) best = placed.slice();
    if (index === choices.length) return placed.length === items.length;
    for (var i = 0; i < choices[index].length; i++) {
      if (++attempts > MAX_LAYOUT_ATTEMPTS) return false;
      var candidate = choices[index][i];
      var segment = connector(candidate);
      if (!placed.every(function (other) {
        return clear(candidate, other) && !crosses(segment, connector(other));
      })) continue;
      placed.push(candidate);
      if (arrange(index + 1)) return true;
      placed.pop();
    }
    // An unplaceable badge keeps its ordinary treatment marker.
    if (attempts < MAX_LAYOUT_ATTEMPTS) arrange(index + 1);
    return false;
  }
  arrange(0);
  return new Map(best.map(function (item) {
    return [item.treatment, item];
  }));
}

function draw (focus, group, marker, anchorX, anchorY) {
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
  ['bolus-glow', 'bolus-badge'].forEach(function (name) {
    group.append('rect').attr('class', name)
      .attr('x', dx - marker.width / 2).attr('y', dy - marker.height / 2)
      .attr('width', marker.width).attr('height', marker.height).attr('rx', 8);
  });
  group.select('.bolus-glow').attr('filter', 'url(#bolus-halo)');
  group.append('text').attr('class', 'bolus-dose')
    .attr('x', dx).attr('y', dy).attr('dy', '.35em')
    .text(marker.label);
}

function drawConnectors (focus, markers, obstacles, width, height) {
  var badges = Array.from(markers.values());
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
  layer.selectAll('line').data(badges.map(connector)).join('line')
    .attr('class', 'bolus-connector')
    .attr('x1', function (d) { return d.x1; })
    .attr('y1', function (d) { return d.y1; })
    .attr('x2', function (d) { return d.x2; })
    .attr('y2', function (d) { return d.y2; });
}

module.exports = { layout: layout, draw: draw, drawConnectors: drawConnectors };
