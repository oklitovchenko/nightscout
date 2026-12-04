'use strict';

const { labels, summarize } = require('./phone-activity');

// Centered on a 20 × 20 pixel box so the same marks work in both charts.
const icons = new Map([
  ['walk', 'M10 4h.1 M9 7L6 10l-3 1 M9 7l3 4 4 1 ' +
    'M9 7l-1 6-3 5 M8 13l5 5'],
  ['run', 'M13 4h.1 M11 7L7 8l-2 3 M11 7l3 4 4-1 ' +
    'M11 7l-3 5-5 2 M8 12l5 2 2 4'],
  ['stationary', 'M8 5v10 M12 5v10'],
  ['rest', 'M4 5v11 M4 12h12l1 2v2 M6 9h3'],
  ['small', 'M3 10h4l2-5 3 10 2-5h3'],
  ['transport', 'M4 13V9l2-4h8l2 4v4z M4 9h12 M5 13v2 M15 13v2'],
  ['unknown', 'M7 7a3 3 0 1 1 4 3c-1 1-1 1-1 2 M10 15h.1'],
  ['mixed', 'M4 6h12 M7 10h9 M4 14h8']
]);

function icon (kind) {
  if (icons.has(kind)) return icons.get(kind);
  if (kind === 'phone_resting') return icons.get('rest');
  if (kind === 'walk_irregular') return icons.get('walk');
  if (kind === 'run_irregular') return icons.get('run');
  return icons.get('small');
}

function renderHistory (layer, spans, scale, cutoff, y, translate, time) {
  const marks = layer.selectAll('g').data(y === null ? [] :
    summarize(spans, scale, cutoff), d => d.bin);
  marks.exit().remove();
  const added = marks.enter().append('g').attr('role', 'img');
  added.append('title');
  added.append('path').attr('fill', 'none').attr('stroke', 'currentColor')
    .attr('stroke-linecap', 'round').attr('stroke-linejoin', 'round')
    .attr('stroke-width', 1.8);
  const all = added.merge(marks)
    .attr('transform', d => 'translate(' +
      (scale(d.start + (d.end - d.start) / 2) - 10) + ',' + (y - 10) + ')');
  function description (d) {
    return translate(labels.get(d.kind)) + ' · ' +
      time(new Date(d.start)) + ' – ' + time(new Date(d.end));
  }
  all.attr('aria-label', description).select('title').text(description);
  all.select('path').attr('d', d => icon(d.kind))
    .attr('opacity', d => d.kind === 'unknown' ? 0.55 : 1);
}

function interpolate (points, x) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (x >= a.x && x < b.x) {
      return a.y + (b.y - a.y) * (x - a.x) / (b.x - a.x);
    }
  }
  return null;
}

function position (forecasts, width, height, badgeWidth, nowX,
  badgeHeight = 22) {
  const left = 4;
  const right = width - badgeWidth - 4;
  const top = 10;
  const bottom = height - 10;
  const needed = badgeHeight + 2;
  if (right < left || bottom - top < needed) return null;

  const preferred = Math.max(left, Math.min(nowX + 8, right));
  const columns = [preferred];
  for (let x = preferred + 16; x < right; x += 16) columns.push(x);
  if (right > preferred) columns.push(right);
  let fallback;
  for (const x of columns) {
    const end = x + badgeWidth;
    const bands = [];
    for (const points of forecasts) {
      const atLeft = interpolate(points, x);
      const atRight = interpolate(points, end);
      const ys = points.filter(p => p.x >= x && p.x <= end).map(p => p.y);
      if (atLeft !== null) ys.push(atLeft);
      if (atRight !== null) ys.push(atRight);
      if (ys.length) bands.push({ low: Math.min(...ys) - 4,
        high: Math.max(...ys) + 4 });
    }
    bands.sort((a, b) => a.low - b.low);

    let edge = top;
    let inside = false;
    for (const band of bands) {
      if (band.high <= top) continue;
      const stop = Math.min(band.low, bottom);
      if (stop - edge >= needed) {
        if (inside && band.low < bottom) {
          return { x, y: (edge + stop) / 2, between: true };
        }
        if (!fallback) fallback = { x, y: stop - needed / 2 };
      }
      inside = true;
      edge = Math.max(edge, band.high);
    }
    if (!fallback && bottom - edge >= needed) {
      fallback = { x, y: bands.length ? edge + needed / 2 : top + needed / 2 };
    }
  }
  return fallback || null;
}

const measurements = new WeakMap();

function pillWidths (layer, pills) {
  const node = layer.node();
  if (!measurements.has(node)) measurements.set(node, new Map());
  const widths = measurements.get(node);
  return pills.map(function (text) {
    if (!widths.has(text)) {
      const ruler = layer.append('text').attr('visibility', 'hidden')
        .attr('font-size', 16).text(text);
      const label = ruler.node();
      const measured = label.getComputedTextLength &&
        label.getComputedTextLength();
      ruler.remove();
      widths.set(text, measured > 0 ? measured / 16 : text.length * 0.62);
    }
    return widths.get(text);
  });
}

function pillLayout (pills, measured, fontSize, stacked) {
  const height = fontSize + Math.max(6, Math.ceil(fontSize * 0.35));
  const gap = 3;
  const texts = [''].concat(pills);
  const widths = [height].concat(measured.map(value =>
    Math.ceil(value * fontSize) + 10));
  const width = stacked ? Math.max(...widths) :
    widths.reduce((total, value) => total + value + gap, -gap);
  const totalHeight = stacked ? texts.length * (height + gap) - gap : height;
  let x = 0;
  let y = stacked ? (height - totalHeight) / 2 : 0;
  const boxes = texts.map(function (text, i) {
    const box = { x, y, text, width: widths[i] };
    if (stacked) {
      box.x = (width - box.width) / 2;
      y += height + gap;
    } else {
      x += box.width + gap;
    }
    return box;
  });
  return { boxes, width, height, totalHeight, fontSize };
}

function fitPills (pills, measured, width, height) {
  const widest = Math.max(1, ...measured);
  const maxFont = Math.floor(Math.min(height - 6, (width - 10) / widest));
  for (let size = maxFont; size >= 10; size--) {
    for (const stacked of [false, true]) {
      const layout = pillLayout(pills, measured, size, stacked);
      if (layout.width <= width && layout.totalHeight <= height) return layout;
    }
  }
  const glyph = pillLayout([], [], 10, false);
  return width >= glyph.width && height >= glyph.height ? glyph : null;
}

function overlapPosition (series, x, layout, height, reference) {
  const end = x + layout.width;
  const middle = (x + end) / 2;
  const projected = series.map(points => interpolate(points, middle))
    .filter(y => y !== null);
  let y = reference;
  if (projected.length) {
    y = (Math.min(...projected) + Math.max(...projected)) / 2;
  }
  const pad = 8 + layout.totalHeight / 2;
  return { x, y: Math.max(pad, Math.min(y, height - pad)) };
}

function renderCurrent (layer, chart, client, d3, kind, now) {
  if (!kind) {
    layer.selectAll('g').remove();
    return;
  }
  const pills = ['iob', 'cob'].map(function (name) {
    const pill = d3.select('.pill.' + name + ':not(.hidden)');
    if (pill.empty()) return '';
    const label = pill.select('label').text();
    return (label + ' ' + pill.select('em').text()).trim();
  }).filter(Boolean);
  const width = chart.xScale.range().pop();
  const forecasts = new Map();
  for (const point of chart.getForecastData()) {
    const key = point.forecastType || point.color;
    const x = chart.xScale(point.mills);
    const y = chart.yScale(client.sbx.scaleEntry(point));
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (!forecasts.has(key)) forecasts.set(key, []);
    forecasts.get(key).push({ x, y });
  }
  forecasts.forEach(points => points.sort((a, b) => a.x - b.x));
  const series = Array.from(forecasts.values());
  const divider = chart.xScale(chart.focusDivider || now);
  const right = width - 33;
  const left = Math.max(4, series.length ? divider + 8 :
    Math.min(divider + 8, right - Math.min(150, width / 3)));
  const height = chart.focusHeight;
  const measured = pillWidths(layer, pills);
  const layout = fitPills(pills, measured, right - 4 - left,
    Math.min(height - 20, Math.max(52, height * 0.32)));
  const gap = layout && position(series, right, height, layout.width,
    left - 8, layout.totalHeight);
  const last = client.latestSGV;
  const latestY = last && chart.yScale(client.sbx.scaleEntry(last));
  const reference = Number.isFinite(latestY) ? latestY : height / 2;
  const placement = layout && (gap && gap.between ? gap :
    overlapPosition(series, left, layout, height, reference));
  const badge = layer.selectAll('g.activity-badge')
    .data(placement ? [placement] : []);
  badge.exit().remove();
  if (!placement) return;

  const added = badge.enter().append('g').attr('role', 'img')
    .attr('class', 'activity-badge');
  added.append('title');
  added.append('g').attr('class', 'activity-pills');
  added.append('path').attr('fill', 'none').attr('stroke', 'currentColor')
    .attr('stroke-width', 1.8).attr('stroke-linecap', 'round')
    .attr('stroke-linejoin', 'round');
  const description = [client.translate(labels.get(kind))].concat(pills)
    .join(' · ');
  const all = added.merge(badge)
    .attr('transform', 'translate(' + placement.x + ',' + placement.y + ')')
    .attr('aria-label', description);
  all.select('title').text(description);
  const glyph = layout.boxes[0];
  const size = layout.height - 4;
  all.select('path').attr('d', icon(kind)).attr('transform',
    'translate(' + (glyph.x + 2) + ',' + (glyph.y - size / 2) +
    ') scale(' + (size / 20) + ')');

  const boxes = all.select('.activity-pills').selectAll('g').data(layout.boxes);
  boxes.exit().remove();
  const newBoxes = boxes.enter().append('g');
  newBoxes.append('rect').attr('rx', 6).attr('fill', '#161616')
    .attr('fill-opacity', 0.9).attr('stroke', '#777');
  newBoxes.append('text').attr('dy', '.35em').attr('text-anchor', 'middle')
    .attr('fill', 'currentColor');
  const rendered = newBoxes.merge(boxes)
    .attr('transform', d => 'translate(' + d.x + ',' + d.y + ')');
  rendered.select('rect').attr('width', d => d.width)
    .attr('height', layout.height).attr('y', -layout.height / 2);
  rendered.select('text').attr('font-size', layout.fontSize)
    .attr('x', d => d.width / 2).text(d => d.text);
}

module.exports = { renderHistory, renderCurrent, position };
