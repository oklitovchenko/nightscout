'use strict';

const { labels, legacyBand, movementKinds } = require('./phone-activity');
const HISTORY_ICON_SIZE = 40;
const HISTORY_ICON_GAP = 2;
const HISTORY_CELL_WIDTH = HISTORY_ICON_SIZE + HISTORY_ICON_GAP;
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
const historyViewBoxes = new Map([
  ['walk', '4 1 14 22'], ['run', '2 1 18 22'],
  ['stationary', '3 0 18 23'], ['static_activity', '2 2 20 20']
]);

function iconName (kind, compact) {
  return kind === 'vehicle' ? 'transport'
    : kind === 'active_motion' ? 'static_activity'
    : (compact && compactKinds.get(kind)) || kind;
}

function iconPath (name) {
  return '/images/phone-activity/' + name + '.svg';
}

function motionBarsPath (kind) {
  // Static assets may remain in the browser cache across web builds.
  return iconPath(kind) + '?v=4#motion-bars';
}

function historyImages (bin, width) {
  const details = bin.kindDurations;
  const single = bin.kind ?? legacyBand(bin.movementMs);
  const names = bin.kind === null && details?.length
    ? [...new Set(details.map(([kind]) => iconName(kind, true)))]
      .slice(0, width === HISTORY_ICON_SIZE ? 2 : 1)
    : (single ? [iconName(single, true)] : []);
  if (!names.length) return [];
  const gap = (names.length - 1) * HISTORY_ICON_GAP;
  const slotWidth = (width - gap) / names.length;
  return names.map((name, i) => {
    const bars = movementKinds.includes(name);
    return {
      name, bars, slotWidth, height: width,
      x: -width / 2 + i * (slotWidth + HISTORY_ICON_GAP),
      // Crop blank margins. All three levels share the same scale and baseline.
      viewBox: bars ? '3 4 15 17' : historyViewBoxes.get(name) ?? '0 0 24 24'
    };
  });
}

function historyViewport (scale, cutoff, cellWidth = HISTORY_CELL_WIDTH) {
  const domain = scale.domain().map(Number);
  const to = Math.min(domain[domain.length - 1], cutoff);
  const from = Math.max(domain[0], to - HISTORY_LIMIT);
  const right = scale(to);
  const width = right - scale(from);
  const count = Math.min(MAX_HISTORY_CELLS, Math.floor(width / cellWidth));
  if (count < 1 || to <= from) return null;
  const step = cellWidth === HISTORY_CELL_WIDTH ? cellWidth
    : Math.max(cellWidth, width / MAX_HISTORY_CELLS);
  const left = right - count * step;
  const edges = Array.from({ length: count + 1 }, (_, i) =>
    Math.max(from, +scale.invert(left + i * step)));
  edges[count] = to;
  return { left, edges };
}

function historyDetails (layer, marks, details, namespace = 'activityHistory') {
  if (!details || details.empty()) return;
  const nodes = marks.nodes();
  const tooltip = details.node();
  const parent = tooltip.parentElement;
  const document = parent.ownerDocument;
  const hide = () => details.attr('hidden', '');
  const show = function () {
    details.text(this.getAttribute('aria-label')).attr('hidden', null);
    const chart = parent.getBoundingClientRect();
    const mark = this.querySelector('.activity-history-hit')
      .getBoundingClientRect();
    const { width, height } = tooltip.getBoundingClientRect();
    const left = mark.left - chart.left + (mark.width - width) / 2;
    details.style('left', Math.max(4,
      Math.min(chart.width - width - 4, left)) + 'px')
      .style('top', Math.max(4, mark.top - chart.top - height) + 'px');
  };
  const focused = document.activeElement;
  const entry = nodes.includes(focused) ? focused : nodes[0];
  layer.select(() => document).on('keydown.' + namespace, event => {
    if (event.key === 'Escape') hide();
  });
  details.on('mouseleave.activity', event => {
    if (!nodes.some(node => node.contains(event.relatedTarget)) &&
        !nodes.includes(document.activeElement)) hide();
  });
  marks.attr('tabindex', function () { return this === entry ? 0 : -1; })
    .on('mouseenter.activity', show)
    .on('mouseleave.activity', function (event) {
      if (document.activeElement !== this &&
          !tooltip.contains(event.relatedTarget)) hide();
    })
    .on('focus.activity', function () {
      layer.select('[tabindex="0"]').attr('tabindex', -1);
      this.setAttribute('tabindex', 0);
      show.call(this);
    })
    .on('blur.activity', hide)
    .on('click.activity', function () {
      this.focus();
      show.call(this);
    })
    .on('keydown.activity', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        show.call(this);
      }
      const direction = event.key === 'ArrowLeft' ? -1
        : event.key === 'ArrowRight' ? 1 : 0;
      if (direction) {
        event.preventDefault();
        nodes[nodes.indexOf(this) + direction]?.focus();
      }
    });
  if (entry === focused && details.attr('hidden') === null) show.call(entry);
  else hide();
}

function renderHistory (layer, bins, scale, cutoff, y, translate, locale,
  details) {
  const left = scale.range()[0];
  const right = scale(cutoff);
  const x = d => (scale(d.start) + scale(d.end)) / 2;
  const iconWidth = d => Math.min(HISTORY_ICON_SIZE,
    Math.round(scale(d.end) - scale(d.start)) - HISTORY_ICON_GAP);
  const data = y === null || !bins ? [] : bins.filter(d => {
    const half = iconWidth(d) / 2;
    return half > 0 && x(d) - half >= left && x(d) + half <= right;
  });
  const marks = layer.selectAll('g').data(data, d => d.index);
  marks.exit().remove();
  const added = marks.enter().append('g').attr('role', 'img');
  if (details && !details.empty()) {
    added.append('rect').attr('class', 'activity-history-hit')
      .attr('height', HISTORY_ICON_SIZE).attr('y', -HISTORY_ICON_SIZE / 2)
      .attr('fill', 'transparent').attr('pointer-events', 'all')
      .attr('aria-hidden', 'true');
  } else {
    added.append('title');
  }
  added.append('text').attr('class', 'activity-history-level')
    .attr('text-anchor', 'end').attr('y', -10)
    .attr('aria-hidden', 'true');
  const all = added.merge(marks).order()
    .attr('transform', d => 'translate(' + x(d) + ',' + y + ')');
  const seconds = new Intl.NumberFormat(locale?.replace('_', '-'),
    { maximumFractionDigits: 3, useGrouping: false });
  const durationText = ms => seconds.format(ms / 1000) + ' ' + translate('sec');
  function description (d) {
    if (d.kindDurations?.length) {
      return d.kindDurations.map(([kind, ms]) => {
        const level = movementKinds.indexOf(kind) + 1;
        const name = translate(labels.get(kind));
        return name + (level ? ' · ' + level + '/3' : '') +
          ' · ' + durationText(ms);
      }).join(', ');
    }
    const duration = (d.movementMs || []).flatMap((ms, i) =>
      ms ? [`${i + 1}/3 · ${durationText(ms)}`] : []).join(' · ');
    const label = d.kind === null
      ? 'Phone movement during part of the interval' : labels.get(d.kind);
    return translate(label) + (duration ? ' · ' + duration : '');
  }
  all.attr('aria-label', description).select('title').text(description);
  all.select('.activity-history-hit')
    .attr('width', d => iconWidth(d) + HISTORY_ICON_GAP)
    .attr('x', d => -(iconWidth(d) + HISTORY_ICON_GAP) / 2);
  const icons = all.selectAll('.activity-history-icon')
    .data(d => historyImages(d, iconWidth(d)))
    .join(enter => {
      const viewport = enter.insert('svg', 'text')
        .attr('class', 'activity-history-icon')
        .attr('overflow', 'hidden')
        .attr('aria-hidden', 'true');
      viewport.append('image').attr('width', 24).attr('height', 24);
      viewport.append('use');
      return viewport;
    })
    .attr('width', d => d.slotWidth).attr('height', d => d.height)
    .attr('x', d => d.x).attr('y', d => -d.height / 2)
    .attr('viewBox', d => d.viewBox);
  icons.select('image')
    .attr('xlink:href', d => d.bars ? null : iconPath(d.name));
  icons.select('use')
    .attr('xlink:href', d => d.bars ? motionBarsPath(d.name) : null);
  all.select('.activity-history-level').attr('x', d => iconWidth(d) / 2 - 2)
    .attr('y', d => 10 - iconWidth(d) / 2)
    .text(d => (iconWidth(d) >= 16 && !d.kindDurations?.length &&
      !movementKinds.includes(d.kind) && d.kind !== 'bicycle' &&
      legacyBand(d.movementMs)) ? '•' : '');
  historyDetails(layer, all, details);
}

function signalIntensity (rms) {
  if (rms >= 6) return 'high';
  if (rms >= 2) return 'moderate';
  return rms >= 0.2 ? 'low' : 'quiet';
}

function renderSignal (layer, bins, scale, cutoff, top, height, translate,
  locale, details) {
  const left = scale.range()[0];
  const right = scale(cutoff);
  const samples = height ? (bins || []).filter(bin => bin.measuredMs > 0 &&
    scale(bin.start) < right && scale(bin.end) > left) : [];
  const maximum = Math.ceil(samples.reduce((max, bin) =>
    Math.max(max, bin.maxRmsMps2, bin.meanRmsMps2), 1));
  const floor = top + height - 4;
  const startX = bin => Math.max(left, scale(bin.start));
  const endX = bin => Math.min(right, scale(bin.end));
  const center = bin => (startX(bin) + endX(bin)) / 2;
  const width = bin => endX(bin) - startX(bin);
  const inset = bin => Math.min(1, width(bin) / 4);
  const y = value => floor - value / maximum * (height - 19);
  const barTop = bin => Math.min(floor - 1, y(bin.meanRmsMps2));
  const numbers = new Intl.NumberFormat(locale?.replace('_', '-'),
    { maximumFractionDigits: 2, useGrouping: false });
  const amplitude = value => value >= 1000 ? value.toExponential(1)
    : numbers.format(value);
  const units = translate('m/s²');
  const label = samples.length
    ? 'RMS · 0–' + amplitude(maximum) + ' ' + units
    : 'RMS · ' + translate('No accelerometer measurements');
  layer.selectAll('.activity-signal-label').data(height ? [label] : []).join('text')
    .attr('class', 'activity-signal-label').attr('x', left + 6)
    .attr('y', top + 11).text(value => value);

  const marks = layer.selectAll('.activity-signal-bin').data(samples, d => d.start);
  marks.exit().remove();
  const added = marks.enter().append('g').attr('class', 'activity-signal-bin')
    .attr('role', 'img');
  added.append('rect').attr('class', 'activity-history-hit')
    .attr('fill', 'transparent').attr('pointer-events', 'all');
  added.append('rect').attr('class', 'activity-signal-bar');
  added.append('line').attr('class', 'activity-signal-peak');
  const all = added.merge(marks).order()
    .attr('data-intensity', bin => signalIntensity(bin.meanRmsMps2))
    .classed('activity-signal-partial', bin => bin.missingMs > 0)
    .attr('aria-label', bin => {
      const mean = amplitude(bin.meanRmsMps2) + ' ' + units;
      const peak = amplitude(bin.maxRmsMps2) + ' ' + units;
      const coverage = numbers.format(bin.measuredMs * 100 / (bin.end - bin.start));
      return translate('Mean RMS') + ' ' + mean + ' · ' +
        translate('Peak RMS') + ' ' + peak + ' · ' +
        translate('Signal coverage') + ' ' + coverage + '%';
    });
  all.select('.activity-history-hit').attr('x', startX).attr('y', top + 13)
    .attr('width', width).attr('height', height - 13);
  all.select('.activity-signal-bar')
    .attr('x', bin => startX(bin) + inset(bin)).attr('y', barTop)
    .attr('width', bin => width(bin) - 2 * inset(bin))
    .attr('height', bin => floor - barTop(bin));
  all.select('.activity-signal-peak')
    .attr('x1', center).attr('x2', center).attr('y1', bin => y(bin.maxRmsMps2))
    .attr('y2', barTop)
    .attr('display', bin => y(bin.maxRmsMps2) < barTop(bin) ? null : 'none');
  historyDetails(layer, all, details, 'activitySignal');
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

function prepareCurrent (cloud, client, kind) {
  if (cloud.empty()) return [];
  const pills = cloud.selectAll('.activity-cloud-pills .pill:not(.hidden)');
  const active = labels.has(kind);
  const motion = movementKinds.includes(kind);
  const image = cloud.select('img.activity-cloud-icon');
  const bars = cloud.select('svg.activity-cloud-icon');
  const wide = active && compactKinds.has(kind);
  image.attr('hidden', active && !motion ? null : '')
    .classed('activity-cloud-wide-icon', wide);
  const description = active ? client.translate(labels.get(kind)) : '';
  image.attr('src', active && !motion ? iconPath(iconName(kind)) : null)
    .attr('alt', motion ? '' : description)
    .attr('title', active && !motion ? description : null);
  bars.attr('hidden', motion ? null : '')
    .attr('aria-label', motion ? description : null);
  bars.select('title').text(motion ? description : '');
  bars.select('use').attr('xlink:href', motion ? motionBarsPath(kind) : null);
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
  const glyph = motion ? bars : image;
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
  renderHistory, renderSignal, prepareCurrent, planCurrent, renderCurrent,
  historyViewport, position, HISTORY_ICON_SIZE
};
