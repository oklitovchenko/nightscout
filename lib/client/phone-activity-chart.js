'use strict';

const { labels } = require('./phone-activity');
const HISTORY_ICON_SIZE = 40;
const HISTORY_CELL_WIDTH = HISTORY_ICON_SIZE + 2;
const MAX_HISTORY_CELLS = 192;
const HISTORY_LIMIT = 48 * 60 * 60 * 1000;
const FORECAST_DIVIDER_INSET = 8;
const FORECAST_AXIS_INSET = 33;
const MIN_FORECAST_WIDTH = 170;
const FORECAST_MARK_PADDING = 5;

const compactKinds = new Map([
  ['walk_irregular', 'walk'], ['run_irregular', 'run'],
  ['still_irregular', 'stationary']
]);
const levels = new Map([
  ['motion_low', '1'], ['motion_moderate', '2'], ['motion_high', '3'],
  ['bicycle', '🚲']
]);

function icon (kind, compact) {
  const name = ['vehicle', 'bicycle'].includes(kind) ? 'transport'
    : kind === 'active_motion' || levels.has(kind) ? 'static_activity'
    : (compact && compactKinds.get(kind)) || kind;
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
  added.append('text').attr('class', 'activity-history-level')
    .attr('text-anchor', 'middle').attr('y', 16).attr('aria-hidden', 'true');
  const all = added.merge(marks)
    .attr('transform', d => 'translate(' + x(d) + ',' + y + ')');
  function description (d) {
    const duration = (d.movementMs || []).flatMap((ms, i) =>
      ms ? [`${i + 1}/3 · ${ms / 1000} ${translate('sec')}`] : []).join(' · ');
    const label = d.kind === null
      ? 'Phone movement during part of the interval' : labels.get(d.kind);
    return translate(label) + ' · ' +
      time(new Date(d.start)) + ' – ' + time(new Date(d.end)) +
      (duration ? ' · ' + duration : '');
  }
  all.attr('aria-label', description).select('title').text(description);
  all.select('image').attr('xlink:href', d =>
    icon(d.kind ?? 'static_activity', true))
    .attr('opacity', d => d.kind === 'unknown' ? 0.55 : 1);
  all.select('.activity-history-level').text(d => levels.get(d.kind) ||
    (d.movementMs?.some(ms => ms >= 15000) ? '•' : ''));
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

function forecastBands (forecasts, left, right) {
  const from = left - FORECAST_MARK_PADDING;
  const to = right + FORECAST_MARK_PADDING;
  const bands = [];
  for (const points of forecasts) {
    const atLeft = interpolate(points, from);
    const atRight = interpolate(points, to);
    const ys = points.filter(p => p.x >= from && p.x <= to).map(p => p.y);
    if (atLeft !== null) ys.push(atLeft);
    if (atRight !== null) ys.push(atRight);
    if (ys.length) bands.push({
      low: Math.min(...ys) - FORECAST_MARK_PADDING,
      high: Math.max(...ys) + FORECAST_MARK_PADDING
    });
  }
  return bands;
}

function position (forecasts, width, height, badgeWidth, nowX,
  badgeHeight = 22, aboveOnly = false) {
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
    const bands = forecastBands(forecasts, x, x + badgeWidth);
    bands.sort((a, b) => a.low - b.low);
    if (aboveOnly) {
      const ceiling = Math.min(bottom, bands[0]?.low ?? bottom);
      if (ceiling - top >= needed) return { x, y: ceiling - needed / 2 };
      continue;
    }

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

function forecastWidth (width, layout) {
  const controls = (layout?.width || 0) + FORECAST_DIVIDER_INSET +
    FORECAST_AXIS_INSET;
  // Leave room for time labels and preserve a history column on tiny plots.
  return Math.min(Math.max(MIN_FORECAST_WIDTH, controls),
    Math.max(width - 64, width / 2));
}

function leastOverlap (series, x, layout, height, reference) {
  const parts = layout.parts?.length ? layout.parts :
    [{ left: 0, right: layout.width, top: 0, bottom: layout.height }];
  const bands = parts.flatMap(part =>
    forecastBands(series, x + part.left, x + part.right)
      .map(band => ({ ...band, part })));
  const limit = Math.max(0, height - layout.height);
  const clamp = top => Math.max(0, Math.min(top, limit));
  const preferred = clamp(reference - layout.height / 2);
  let best = { x, y: preferred + layout.height / 2, overlap: Infinity };
  // The overlap changes slope when an edge of a part crosses a band edge.
  const edges = bands.flatMap(({ low, high, part }) =>
    [low - part.bottom, low - part.top, high - part.bottom,
      high - part.top].map(clamp));
  const candidates = [preferred, 0, limit, ...edges];
  for (const top of candidates) {
    const overlap = bands.reduce((sum, { low, high, part }) => sum +
      Math.max(0, Math.min(high, top + part.bottom) -
        Math.max(low, top + part.top)), 0);
    if (overlap < best.overlap) {
      best = { x, y: top + layout.height / 2, overlap };
    }
  }
  return best;
}

const measurements = new WeakMap();

function prepareCurrent (cloud, client, kind, observedAt, time) {
  if (cloud.empty()) return [];
  const pills = cloud.selectAll('.activity-cloud-pills .pill:not(.hidden)');
  const active = labels.has(kind);
  const glyph = cloud.select('.activity-cloud-icon');
  const wide = active && compactKinds.has(kind);
  glyph.attr('hidden', active ? null : '')
    .classed('activity-cloud-wide-icon', wide);
  const label = cloud.select('.activity-cloud-observation');
  const hasTime = active && kind !== 'disconnected' && Number.isFinite(observedAt);
  const timeText = hasTime ? time(new Date(observedAt)) : '';
  label.attr('hidden', hasTime ? null : '')
    .text(hasTime ? [levels.get(kind), timeText].filter(Boolean).join(' · ') : '');
  if (active) {
    const description = client.translate(labels.get(kind));
    const title = hasTime ? client.translate('Last observed') + ' ' +
      timeText + ' · ' + description : description;
    glyph.attr('src', icon(kind)).attr('alt', title).attr('title', title);
  }
  const visible = active || !pills.empty();
  cloud.attr('hidden', visible ? null : '');
  if (!visible) return [];

  const node = cloud.node();
  const document = node.ownerDocument;
  const details = pills.nodes().map(pill => {
    const reference = pill.classList.contains('iob') ? 'delta' : 'timeago';
    const detail = document.querySelector('.primary .pill.' + reference);
    const typography = detail && document.defaultView.getComputedStyle(detail);
    return { pill, fontSize: typography?.fontSize || '',
      lineHeight: typography?.lineHeight || '' };
  });
  const key = JSON.stringify([active, wide,
    details.map(({ pill, fontSize, lineHeight }) =>
      [pill.textContent, fontSize, lineHeight])]);
  const previous = measurements.get(node);
  if (previous?.key === key && details.every(({ pill, fontSize, lineHeight }) =>
    pill.style.fontSize === fontSize && pill.style.lineHeight === lineHeight)) {
    return previous.layouts;
  }
  details.forEach(({ pill, fontSize, lineHeight }) => {
    pill.style.fontSize = fontSize;
    pill.style.lineHeight = lineHeight;
  });
  const wasRow = cloud.classed('activity-cloud-row');
  const elements = [...(active ? glyph.nodes() : []), ...pills.nodes()];
  const layouts = (details.length > 1 ? [false, true] : [false]).map(row => {
    cloud.classed('activity-cloud-row', row);
    const rect = node.getBoundingClientRect();
    const parts = elements.map(element => element.getBoundingClientRect())
      .filter(box => box.width > 0 && box.height > 0).map(box => ({
        left: box.left - rect.left, right: box.right - rect.left,
        top: box.top - rect.top, bottom: box.bottom - rect.top
      }));
    return { row, width: Math.ceil(rect.width), height: Math.ceil(rect.height),
      parts };
  });
  cloud.classed('activity-cloud-row', wasRow);
  if (layouts[0].width > 0) measurements.set(node, { key, layouts });
  return layouts;
}

function planCurrent (layouts, chart, client, divider, width, split) {
  const height = chart.focusHeight;
  if (!layouts.length || width <= 8 || height <= 0) {
    return { forecastWidth: forecastWidth(width) };
  }
  const forecasts = new Map();
  for (const point of chart.getForecastData()) {
    const key = point.forecastType || point.color;
    const time = +point.mills;
    const y = chart.yScale(client.sbx.scaleEntry(point));
    if (!Number.isFinite(time) || !Number.isFinite(y)) continue;
    if (!forecasts.has(key)) forecasts.set(key, []);
    forecasts.get(key).push({ time, y });
  }
  forecasts.forEach(points => points.sort((a, b) => a.time - b.time));
  const right = Math.max(4, width - FORECAST_AXIS_INSET);
  const last = client.latestSGV;
  const latestY = last && chart.yScale(client.sbx.scaleEntry(last));
  const reference = Number.isFinite(latestY) ? latestY : height / 2;

  let fallback;
  for (const layout of layouts) {
    const reserved = forecastWidth(width, layout);
    const scale = split ?
      chart.xScale.copy().range([0, width - reserved, width]) : chart.xScale;
    const series = Array.from(forecasts.values(), points =>
      points.map(({ time, y }) => ({ x: scale(time), y })));
    const preferred = scale(divider) + FORECAST_DIVIDER_INSET;
    const zone = Math.max(4, series.length ? preferred :
      Math.min(preferred, right - Math.min(150, width / 3)));
    const spot = aboveOnly => position(series, right + 4, height, layout.width,
      zone - FORECAST_DIVIDER_INSET, layout.height, aboveOnly);
    const free = layout.width <= right - zone &&
      ((layout.row && spot(true)) || spot(false));
    if (free) return { layout, placement: free, forecastWidth: reserved };

    const fits = layout.width <= width - 8 && layout.height <= height;
    const limit = layout.width <= right - 4 ? right : width - 4;
    const left = Math.max(4, Math.min(zone, limit - layout.width));
    const placement = leastOverlap(series, left, layout, height, reference);
    if (!fallback || (fits && !fallback.fits) ||
        (fits === fallback.fits &&
          placement.overlap < fallback.placement.overlap)) {
      fallback = { layout, placement, forecastWidth: reserved, fits,
        overlaps: placement.overlap > 0 };
    }
  }
  return fallback;
}

function renderCurrent (cloud, plan) {
  const { layout, placement, overlaps } = plan;
  cloud.attr('hidden', layout ? null : '');
  if (!layout) return;
  cloud.classed('activity-cloud-row', layout.row)
    .classed('activity-cloud-overlap', Boolean(overlaps))
    .style('left', placement.x + 'px')
    .style('top', Math.max(0, placement.y - layout.height / 2) + 'px');
}

module.exports = {
  renderHistory, prepareCurrent, planCurrent, renderCurrent,
  historyViewport, position, HISTORY_ICON_SIZE
};
