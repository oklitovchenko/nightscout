'use strict';

const MINUTE = 60000;
const CONNECTION_MS = 3 * MINUTE;
const POLL = 20000;
const HISTORY_REFRESH = MINUTE;
const HISTORY_DELAY = 160;
const API = '/api/v1/phone-activity/';
const DISCONNECTED = 'disconnected';

const historyLabels = new Map([
  ['walk', 'Walking'], ['walk_irregular', 'Irregular walking'],
  ['run', 'Running'], ['run_irregular', 'Irregular running'],
  ['stationary', 'Stationary'], ['phone_resting', 'Phone resting'],
  ['motion_low', 'Phone movement · low'],
  ['motion_moderate', 'Phone movement · medium'],
  ['motion_high', 'Phone movement · high'],
  ['vehicle', 'Phone in a vehicle'], ['bicycle', 'Cycling'],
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
    const durations = ['low', 'moderate', 'high']
      .map(level => bin.movementMs?.[level]);
    const movementMs = durations.every(ms => Number.isSafeInteger(ms) &&
      ms >= 0) && durations.reduce((sum, ms) => sum + ms, 0) <=
      bin.end - bin.start ? durations : undefined;
    if (bin.kind !== null || movementMs?.some(ms => ms >= 15000)) {
      bins.push({ index, start: bin.start, end: bin.end,
        kind: bin.kind,
        ...(movementMs ? { movementMs } : {}) });
    }
  }
  return bins;
}

function createFeed (request, onChange, visible, clock = Date.now,
  elapsed = clock) {
  let headers;
  let credential;
  let current = null;
  let newestMovement = null;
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
    newestMovement = null;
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
      displayUntil = elapsed() + CONNECTION_MS;
      expireAfter(CONNECTION_MS);
    }
  }

  function lastObservation (response) {
    const { serverTime, status, current: sample } = response;
    if (!Number.isSafeInteger(serverTime)) return;
    if (status === 'stale' && sample === null) {
      if (!current || current.receivedAt !== undefined) {
        displayUntil = elapsed();
      }
      return;
    }
    if (!sample || !Number.isSafeInteger(sample.receivedAt) ||
        !Number.isSafeInteger(sample.measuredAt) || sample.measuredAt <= 0 ||
        sample.receivedAt > serverTime || sample.measuredAt > serverTime ||
        sample.receivedAt < sample.measuredAt - 5000 ||
        sample.receivedAt - sample.measuredAt >= CONNECTION_MS ||
        !historyLabels.has(sample.kind) || sample.kind === 'mixed' ||
        (sample.kind === 'unknown' ? status !== 'unknown'
          : status !== 'available')) {
      waitForSample();
      return;
    }
    const { kind, measuredAt, receivedAt } = sample;
    const prior = newestMovement;
    if (prior) {
      if (receivedAt < prior.receivedAt ||
          (receivedAt === prior.receivedAt && measuredAt < prior.measuredAt)) {
        return;
      }
      if (measuredAt === prior.measuredAt) {
        if (receivedAt === prior.receivedAt && current === prior) {
          current.kind = kind;
        }
        return;
      }
    } else if (current && measuredAt <= current.measuredAt) {
      return;
    }
    // A clock correction can lower the measured time with a new receipt.
    const now = elapsed();
    let expiresAt = now + CONNECTION_MS - (serverTime - receivedAt);
    if (receivedAt === prior?.receivedAt) {
      expiresAt = Math.min(expiresAt, prior.expiresAt);
    }
    if (current && current.receivedAt === undefined && expiresAt <= now) {
      return;
    }
    current = newestMovement = { kind, measuredAt, receivedAt, expiresAt };
    displayUntil = expiresAt;
    clearTimeout(expiryTimer);
    if (expiresAt > now) expireAfter(expiresAt - now);
  }

  function updateDisplay (response) {
    if (response.schemaVersion === 2) {
      lastObservation(response);
      return;
    }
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
      if (current?.receivedAt !== undefined && remaining <= 0) return;
      current = { kind: sample.kind, measuredAt: sample.measuredAt };
      displayUntil = elapsed() + remaining;
      clearTimeout(expiryTimer);
      if (remaining > 0) expireAfter(remaining);
    } else if (observed && sample.measuredAt === current.measuredAt &&
        current.receivedAt === undefined) {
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
      { edges: window.key, activeMotion: '1', movement: '1' });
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
    const xhr = request(API + 'current', headers, { movement: '1' });
    currentRequest = xhr;
    xhr.done(function (response) {
      if (currentRequest !== xhr) return;
      currentRequest = null;
      if (!response || ![1, 2].includes(response.schemaVersion)) {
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
    observedAt: () => current?.receivedAt === undefined
      ? null : current.measuredAt,
    current: function () {
      if (displayUntil !== null && elapsed() >= displayUntil) {
        return DISCONNECTED;
      }
      return current ? current.kind : null;
    }
  };
}

module.exports = { createFeed, labels };
