'use strict';

const { labels } = require('./phone-activity');
const HISTORY_ICON_SIZE = 40;
const HISTORY_CELL_WIDTH = HISTORY_ICON_SIZE + 2;
const MAX_HISTORY_CELLS = 192;
const HISTORY_LIMIT = 48 * 60 * 60 * 1000;

const compactKinds = new Map([
  ['walk_irregular', 'walk'], ['run_irregular', 'run'],
  ['still_irregular', 'stationary']
]);

function icon (kind, compact) {
  const name = (compact && compactKinds.get(kind)) || kind;
  return '/images/phone-activity/' + name + '.svg';
}

function historyViewport (scale, cutoff) {
  const domain = scale.domain().map(Number);
  const to = Math.min(domain[domain.length - 1], cutoff);
  const from = Math.max(domain[0], to - HISTORY_LIMIT);
  const right = scale(to);
  const count = Math.min(MAX_HISTORY_CELLS,
    Math.floor((right - scale(from)) / HISTORY_CELL_WIDTH));
  if (count < 1 || to <= from) return null;
  const left = right - count * HISTORY_CELL_WIDTH;
  const edges = Array.from({ length: count + 1 }, (_, i) =>
    Math.max(from, +scale.invert(left + i * HISTORY_CELL_WIDTH)));
  edges[count] = to;
  return { left, edges };
}

function renderHistory (layer, bins, scale, cutoff, y, translate, time) {
  const left = scale.range()[0];
  const right = scale(cutoff);
  const x = d => (scale(d.start) + scale(d.end)) / 2;
  const data = y === null || !bins ? [] : bins.filter(d =>
    x(d) - HISTORY_ICON_SIZE / 2 >= left &&
    x(d) + HISTORY_ICON_SIZE / 2 <= right);
  const marks = layer.selectAll('g').data(data, d => d.index);
  marks.exit().remove();
  const added = marks.enter().append('g').attr('role', 'img');
  added.append('title');
  added.append('image').attr('height', HISTORY_ICON_SIZE)
    .attr('width', HISTORY_ICON_SIZE).attr('x', -HISTORY_ICON_SIZE / 2)
    .attr('y', -HISTORY_ICON_SIZE / 2);
  const all = added.merge(marks)
    .attr('transform', d => 'translate(' + x(d) + ',' + y + ')');
  function description (d) {
    return translate(labels.get(d.kind)) + ' · ' +
      time(new Date(d.start)) + ' – ' + time(new Date(d.end));
  }
  all.attr('aria-label', description).select('title').text(description);
  all.select('image').attr('xlink:href', d => icon(d.kind, true))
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

function setCloudLayout (cloud, layout) {
  cloud.classed('activity-cloud-stack', layout.stacked)
    .classed('activity-cloud-compact', layout.compact);
}

function measureCloud (cloud, pills, glyphLayout, width, height) {
  const node = cloud.node();
  const key = JSON.stringify([pills, glyphLayout, width, height]);
  const previous = measurements.get(node);
  if (previous && previous.key === key) return previous.layouts;

  const candidates = [];
  // Try the ordinary pill size first, then a compact two-line layout.
  for (const compact of [false, true]) {
    for (const stacked of [false, true]) {
      setCloudLayout(cloud, { stacked, compact });
      const rect = node.getBoundingClientRect();
      candidates.push({ stacked, compact, width: Math.ceil(rect.width),
        height: Math.ceil(rect.height) });
    }
  }
  if (candidates.some(({ width }) => width > 0)) {
    measurements.set(node, { key, layouts: candidates });
  }
  return candidates;
}

function findRoom (layouts, series, zone, right, height) {
  let free;
  for (const layout of layouts) {
    if (layout.width > right - zone) continue;
    const spot = position(series, right + 4, height, layout.width,
      zone - 8, layout.height);
    if (!spot) continue;
    if (spot.between) return { layout, spot };
    if (!free) free = { layout, spot };
  }
  return free;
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
  const pad = Math.min(height / 2, 4 + layout.height / 2);
  return { x, y: Math.max(pad, Math.min(y, height - pad)) };
}

function renderCurrent (cloud, chart, client, kind, now) {
  if (cloud.empty()) return;
  const pills = cloud.selectAll('.activity-cloud-pills .pill:not(.hidden)')
    .nodes().map(pill => pill.textContent);
  const active = labels.has(kind);
  const glyph = cloud.select('.activity-cloud-icon');
  const wide = active && compactKinds.has(kind);
  glyph.attr('hidden', active ? null : '')
    .classed('activity-cloud-wide-icon', wide);
  if (active) {
    const description = client.translate(labels.get(kind));
    glyph.attr('src', icon(kind)).attr('alt', description)
      .attr('title', description);
  }
  const width = chart.xScale.range().pop();
  const height = chart.focusHeight;
  const visible = (active || pills.length) && width > 8 && height > 0;
  cloud.attr('hidden', visible ? null : '');
  if (!visible) return;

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
  const right = Math.max(4, width - 33);
  const zone = Math.max(4, series.length ? divider + 8 :
    Math.min(divider + 8, right - Math.min(150, width / 3)));
  const glyphLayout = active ? (wide ? 'wide' : 'normal') : 'hidden';
  const layouts = measureCloud(cloud, pills, glyphLayout, width, height);
  const free = findRoom(layouts, series, zone, right, height);
  const fitsHeight = layout => layout.height <= height - 8;
  const layout = free?.layout || layouts.find(entry =>
    entry.width <= right - zone && fitsHeight(entry)) ||
    layouts.find(entry => entry.width <= width - 8 && fitsHeight(entry)) ||
    layouts[layouts.length - 1];
  const limit = layout.width <= right - 4 ? right : width - 4;
  const left = Math.max(4, Math.min(zone, limit - layout.width));
  const last = client.latestSGV;
  const latestY = last && chart.yScale(client.sbx.scaleEntry(last));
  const reference = Number.isFinite(latestY) ? latestY : height / 2;
  const placement = free?.spot ||
    overlapPosition(series, left, layout, height, reference);
  setCloudLayout(cloud, layout);
  cloud.style('left', placement.x + 'px')
    .style('top', Math.max(0, placement.y - layout.height / 2) + 'px');
}

module.exports = {
  renderHistory, renderCurrent, historyViewport, position, HISTORY_ICON_SIZE
};
