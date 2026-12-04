'use strict';

const MINUTE = 60000;
const CHUNK = 180 * MINUTE;
const HISTORY = 16 * CHUNK;
const POLL = 20000;
const HISTORY_REFRESH = 2 * MINUTE;
const ARCHIVE_REFRESH = 5 * MINUTE;
const API = '/api/v1/phone-activity/';

const labels = new Map([
  ['walk', 'Walking'], ['walk_irregular', 'Irregular walking'],
  ['run', 'Running'], ['run_irregular', 'Irregular running'],
  ['stationary', 'Stationary'], ['phone_resting', 'Phone resting'],
  ['static_activity', 'Moving in place'],
  ['still_irregular', 'Small movements'],
  ['transport', 'In transport'], ['unknown', 'Unknown movement'],
  ['mixed', 'Mixed movement']
]);

function historySpans (response, from, to) {
  if (!response || response.schemaVersion !== 1 || response.from !== from ||
      response.to !== to || !Array.isArray(response.slots)) return null;
  const coverage = response.coverage;
  if (coverage === null) return [];
  if (!coverage || !Number.isSafeInteger(coverage.from) ||
      !Number.isSafeInteger(coverage.to) || coverage.from < from ||
      coverage.to > to || coverage.from >= coverage.to) return null;

  const spans = [];
  let end = coverage.from;
  for (const slot of response.slots) {
    if (!slot || !Number.isSafeInteger(slot.start) ||
        !Number.isSafeInteger(slot.end) || slot.start >= slot.end) continue;
    const start = Math.max(coverage.from, slot.start, end);
    const stop = Math.min(coverage.to, slot.end);
    if (start >= stop) continue;
    end = stop;
    const kind = labels.has(slot.kind) ? slot.kind : 'unknown';
    const last = spans[spans.length - 1];
    if (last && last.end === start && last.kind === kind) last.end = end;
    else spans.push({ start, end, kind });
  }
  return spans;
}

function createFeed (request, onChange, visible, clock = Date.now,
  elapsed = clock) {
  let headers;
  let credential;
  let current = null;
  let currentRequest;
  let historyRequest;
  let expiryTimer;
  let nextCurrent = 0;
  let supported = false;
  let slots = [];
  const chunks = new Map();
  const retryAt = new Map();

  function clear () {
    supported = false;
    current = null;
    clearTimeout(expiryTimer);
    chunks.clear();
    retryAt.clear();
    slots = [];
    const pending = [currentRequest, historyRequest];
    currentRequest = historyRequest = null;
    pending.forEach(function (xhr) { if (xhr) xhr.abort(); });
    onChange();
  }

  function failed (status) {
    if (status === 401 || status === 403 || status === 404) {
      nextCurrent = elapsed() + (status === 404 ? 5 : 1) * MINUTE;
      clear();
    }
  }

  function rebuild (floor) {
    slots = [];
    Array.from(chunks.keys()).sort((a, b) => a - b).forEach(function (from) {
      const chunk = chunks.get(from);
      if (chunk.to <= floor) chunks.delete(from);
      else slots = slots.concat(chunk.spans);
    });
  }

  function loadHistory (refreshArchive) {
    const now = clock();
    if (!supported || !visible() || historyRequest) return;
    const floor = now - HISTORY;
    for (const from of retryAt.keys()) {
      if (from + CHUNK <= floor) retryAt.delete(from);
    }
    const newest = Math.floor(now / CHUNK) * CHUNK;
    let archived;
    for (let from = newest; from + CHUNK > floor; from -= CHUNK) {
      const chunk = chunks.get(from);
      const end = from + CHUNK;
      // Late phone reports can revise the latest part of the timeline.
      const recent = end > now - HISTORY_REFRESH;
      if (now < (retryAt.get(from) || 0)) continue;
      if (!chunk || (recent && now - chunk.fetched >= HISTORY_REFRESH)) {
        loadPage(from, floor);
        return;
      }
      if (refreshArchive && !recent && now - chunk.fetched >= ARCHIVE_REFRESH) {
        archived = from;
      }
    }
    if (archived !== undefined) loadPage(archived, floor);
  }

  function loadPage (from, floor) {
    const to = from + CHUNK;
    const xhr = request(API + 'history', headers, { from, to });
    historyRequest = xhr;
    xhr.done(function (response) {
      if (historyRequest !== xhr) return;
      historyRequest = null;
      const spans = historySpans(response, from, to);
      if (spans === null) {
        retryAt.set(from, clock() + 3 * POLL);
        return;
      }
      retryAt.delete(from);
      chunks.set(from, { to, fetched: clock(), spans });
      rebuild(floor);
      onChange();
      loadHistory(false);
    }).fail(function (response) {
      if (historyRequest !== xhr) return;
      historyRequest = null;
      retryAt.set(from, clock() + 3 * POLL);
      failed(response.status);
    });
  }

  function sync (authHeaders) {
    const key = authHeaders &&
      (authHeaders.Authorization || authHeaders['api-secret']);
    if (key !== credential) {
      credential = key;
      headers = authHeaders;
      nextCurrent = 0;
      clear();
    }
    if (!key || !visible()) return;
    const now = elapsed();
    if (currentRequest || now < nextCurrent) {
      loadHistory(false);
      return;
    }
    nextCurrent = now + POLL;
    const xhr = request(API + 'current', headers);
    currentRequest = xhr;
    xhr.done(function (response) {
      if (currentRequest !== xhr) return;
      currentRequest = null;
      if (!response || response.schemaVersion !== 1) {
        failed(404);
        return;
      }
      if (response.status === 'disabled') {
        // The server withholds all activity before the disable report.
        clear();
        return;
      }
      supported = true;
      current = response.status === 'available' ? response.current : null;
      clearTimeout(expiryTimer);
      const received = clock();
      if (current && Number.isSafeInteger(current.validUntil) &&
          current.validUntil > received) {
        expiryTimer = setTimeout(function () {
          current = null;
          onChange();
        }, Math.min(current.validUntil - received, 30000));
      }
      onChange();
      loadHistory(true);
    }).fail(function (response) {
      if (currentRequest !== xhr) return;
      currentRequest = null;
      failed(response.status);
    });
  }

  return {
    sync,
    slots: () => slots,
    current: function (now) {
      return current && Number.isSafeInteger(current.validUntil) &&
        now < current.validUntil && labels.has(current.kind) &&
        current.kind !== 'unknown' ? current.kind : null;
    }
  };
}

const binMinutes = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 180, 360,
  720, 1440, 2880];

function summarize (spans, scale, cutoff) {
  const domain = scale.domain().map(Number);
  const from = domain[0];
  const last = domain[domain.length - 1];
  const to = Math.min(last, cutoff);
  const width = scale(to) - scale(from);
  if (width < 24 || to <= from || !spans.length) return [];
  const duration = (to - from) * 30 / width;
  const step = (binMinutes.find(value => value * MINUTE >= duration) ||
    binMinutes[binMinutes.length - 1]) * MINUTE;
  const bins = [];
  let first = 0;
  let stop = spans.length;
  while (first < stop) {
    const middle = Math.floor((first + stop) / 2);
    if (spans[middle].end <= from) first = middle + 1;
    else stop = middle;
  }

  for (let bin = Math.floor(from / step) * step; bin < to; bin += step) {
    const start = Math.max(bin, from);
    const end = Math.min(bin + step, to);
    if (scale(end) - scale(start) < 19) continue;
    while (first < spans.length && spans[first].end <= start) first++;
    const totals = new Map();
    let known = 0;
    for (let i = first; i < spans.length && spans[i].start < end; i++) {
      const { start: a, end: b, kind } = spans[i];
      const overlap = Math.min(b, end) - Math.max(a, start);
      if (kind !== 'unknown') known += overlap;
      totals.set(kind, (totals.get(kind) || 0) + overlap);
    }
    const half = (end - start) / 2;
    let kind = null;
    let resolvedKinds = 0;
    totals.forEach(function (total, label) {
      if (label !== 'unknown') resolvedKinds++;
      if (total > half) kind = label;
    });
    if (!kind && known >= half && resolvedKinds > 1) kind = 'mixed';
    if (kind) bins.push({ bin, start, end, kind });
  }
  return bins;
}

module.exports = { createFeed, labels, summarize };
