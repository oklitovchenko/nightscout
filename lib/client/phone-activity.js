'use strict';

const MINUTE = 60000;
const POLL = 20000;
const HISTORY_REFRESH = MINUTE;
const HISTORY_DELAY = 160;
const API = '/api/v1/phone-activity/';
const DISCONNECTED = 'disconnected';

const historyLabels = new Map([
  ['walk', 'Walking'], ['walk_irregular', 'Irregular walking'],
  ['run', 'Running'], ['run_irregular', 'Irregular running'],
  ['stationary', 'Stationary'], ['phone_resting', 'Phone resting'],
  ['static_activity', 'Moving in place'],
  ['active_motion', 'Active movement'],
  ['still_irregular', 'Small movements'],
  ['transport', 'In transport'], ['unknown', 'Unknown movement'],
  ['mixed', 'Mixed movement']
]);

const labels = new Map([
  ...historyLabels,
  [DISCONNECTED, 'No activity connection']
]);

function readBins (response, edges) {
  if (!response || response.schemaVersion !== 1 ||
      !Array.isArray(response.bins) ||
      response.bins.length !== edges.length - 1) return null;
  const bins = [];
  for (const [index, bin] of response.bins.entries()) {
    if (!bin || bin.start !== edges[index] || bin.end !== edges[index + 1] ||
        (bin.kind !== null && !historyLabels.has(bin.kind))) return null;
    if (bin.kind !== null) {
      bins.push({ index, start: bin.start, end: bin.end, kind: bin.kind });
    }
  }
  return bins;
}

function createFeed (request, onChange, visible, clock = Date.now,
  elapsed = clock) {
  let headers;
  let credential;
  let current = null;
  let displayUntil = null;
  let suppressed = false;
  let currentRequest;
  let historyRequest;
  let historyTimer;
  let expiryTimer;
  let nextCurrent = 0;
  let nextHistory = 0;
  let supported = false;
  let desired;
  let history = null;
  let historyEdges = null;
  let hasHistory = false;

  function cancelHistory () {
    clearTimeout(historyTimer);
    historyTimer = null;
    const pending = historyRequest;
    historyRequest = null;
    if (pending) pending.abort();
  }

  function clear (suppress = false) {
    supported = false;
    current = null;
    displayUntil = null;
    suppressed = suppress;
    clearTimeout(expiryTimer);
    history = null;
    historyEdges = null;
    hasHistory = false;
    nextHistory = 0;
    cancelHistory();
    const pending = currentRequest;
    currentRequest = null;
    if (pending) pending.abort();
    onChange();
  }

  function failed (status) {
    if (status === 401 || status === 403 || status === 404) {
      nextCurrent = elapsed() + (status === 404 ? 5 : 1) * MINUTE;
      clear(true);
    }
  }

  function expireDisplay () {
    if (displayUntil === null) return;
    const remaining = displayUntil - elapsed();
    if (remaining > 0) expireAfter(remaining);
    else onChange();
  }

  function expireAfter (delay) {
    expiryTimer = setTimeout(expireDisplay, Math.ceil(delay));
  }

  function waitForSample () {
    if (!suppressed && displayUntil === null) {
      displayUntil = elapsed() + MINUTE;
      expireAfter(MINUTE);
    }
  }

  function updateDisplay (response) {
    const sample = response.current;
    const observed = sample && Number.isSafeInteger(sample.measuredAt) &&
      sample.measuredAt > 0 && labels.has(sample.kind) &&
      sample.kind !== DISCONNECTED && sample.kind !== 'mixed' &&
      (sample.kind === 'unknown' ? response.status === 'unknown'
        : response.status === 'available');
    if (observed && (!current || sample.measuredAt > current.measuredAt)) {
      // Derive the remaining lifetime once. A local clock adjustment or a
      // retry of the same measurement cannot extend the display deadline.
      const age = Math.max(0, clock() - sample.measuredAt);
      const remaining = MINUTE - age;
      current = { kind: sample.kind, measuredAt: sample.measuredAt };
      displayUntil = elapsed() + remaining;
      clearTimeout(expiryTimer);
      if (remaining > 0) expireAfter(remaining);
    } else if (observed && sample.measuredAt === current.measuredAt) {
      current.kind = sample.kind;
    } else {
      waitForSample();
    }
  }

  function scheduleHistory () {
    if (!desired || !supported || !visible() || historyTimer ||
        historyRequest || elapsed() < nextHistory) return;
    const window = desired;
    historyTimer = setTimeout(function () {
      historyTimer = null;
      if (desired === window && supported && visible()) requestHistory(window);
    }, HISTORY_DELAY);
  }

  function setHistoryWindow (edges, preserveLiveHistory) {
    const key = edges && edges.join(',');
    if (key === desired?.key) return;
    const last = edges && edges.length - 1;
    const nearPrevious = preserveLiveHistory && edges && historyEdges &&
      edges.length === historyEdges.length &&
      Math.abs(edges[0] - historyEdges[0]) <= POLL &&
      Math.abs(edges[last] - historyEdges[last]) <= POLL;
    desired = key ? { key, edges } : undefined;
    if (!nearPrevious) {
      history = null;
      historyEdges = null;
    }
    nextHistory = 0;
    cancelHistory();
    scheduleHistory();
  }

  function requestHistory (window) {
    const xhr = request(API + 'summary', headers,
      { edges: window.key, activeMotion: '1' });
    historyRequest = xhr;
    xhr.done(function (response) {
      if (historyRequest !== xhr || desired !== window) return;
      historyRequest = null;
      const bins = readBins(response, window.edges);
      nextHistory = elapsed() + (bins ? HISTORY_REFRESH : POLL);
      if (bins) {
        history = bins;
        historyEdges = window.edges;
        hasHistory = hasHistory || bins.length > 0;
        onChange();
      }
    }).fail(function (response) {
      if (historyRequest !== xhr || desired !== window) return;
      historyRequest = null;
      if (response.status === 401 || response.status === 403) {
        failed(response.status);
      } else {
        nextHistory = elapsed() + (response.status === 404 ? 5 * MINUTE : POLL);
      }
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
    scheduleHistory();
    const now = elapsed();
    if (currentRequest || now < nextCurrent) return;
    nextCurrent = now + POLL;
    waitForSample();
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
        clear(true);
        return;
      }
      supported = true;
      suppressed = false;
      updateDisplay(response);
      onChange();
      scheduleHistory();
    }).fail(function (response) {
      if (currentRequest !== xhr) return;
      currentRequest = null;
      failed(response.status);
    });
  }

  return {
    sync,
    setHistoryWindow,
    history: () => history,
    hasHistory: () => hasHistory,
    current: function () {
      if (displayUntil !== null && elapsed() >= displayUntil) {
        return DISCONNECTED;
      }
      return current ? current.kind : null;
    }
  };
}

module.exports = { createFeed, labels };
