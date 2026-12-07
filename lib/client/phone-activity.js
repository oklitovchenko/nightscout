'use strict';

const MINUTE = 60000;
const CONNECTION_MS = 3 * MINUTE;
const POLL = 20000;
const HISTORY_REFRESH = MINUTE;
const HISTORY_DELAY = 160;
const API = '/api/v1/phone-activity/';
const DISCONNECTED = 'disconnected';
const MIN_LEGACY_BAND_MS = 15000;
const movementKinds = ['motion_low', 'motion_moderate', 'motion_high'];

const activityLabels = new Map([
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
  ['transport', 'In transport']
]);

const labels = new Map([
  ...activityLabels,
  [DISCONNECTED, 'No activity connection']
]);

function legacyBand (durations) {
  return movementKinds.reduce((band, kind, index) =>
    durations?.[index] >= MIN_LEGACY_BAND_MS ? kind : band, null);
}

function readCurrentKind (sample, status, movement = false) {
  const kind = sample?.kind;
  if (status === 'available' && activityLabels.has(kind)) return kind;
  if (status === 'unknown' &&
      (kind === 'unknown' || (movement && kind === null))) return null;
}

function readKindDurations (kindMs, duration) {
  if (!kindMs || typeof kindMs !== 'object' || Array.isArray(kindMs)) {
    return [];
  }
  const classes = Object.entries(kindMs);
  if (classes.some(([kind, ms]) => !activityLabels.has(kind) ||
      !Number.isSafeInteger(ms) || ms <= 0) ||
      classes.reduce((sum, [, ms]) => sum + ms, 0) > duration) return [];
  return classes.sort(([aKind, aMs], [bKind, bMs]) =>
    bMs - aMs || aKind.localeCompare(bKind));
}

function readBins (response, edges) {
  if (!response || response.schemaVersion !== 1 ||
      !Array.isArray(response.bins) ||
      response.bins.length !== edges.length - 1) return null;
  const bins = [];
  for (const [index, bin] of response.bins.entries()) {
    const kind = ['unknown', 'mixed'].includes(bin?.kind) ? null : bin?.kind;
    if (!bin || bin.start !== edges[index] || bin.end !== edges[index + 1] ||
        (kind !== null && !activityLabels.has(kind))) return null;
    const durations = ['low', 'moderate', 'high']
      .map(level => bin.movementMs?.[level]);
    const movementMs = durations.every(ms => Number.isSafeInteger(ms) &&
      ms >= 0) && durations.reduce((sum, ms) => sum + ms, 0) <=
      bin.end - bin.start ? durations : undefined;
    const kindDurations = readKindDurations(bin.kindMs, bin.end - bin.start);
    if (kind !== null || kindDurations.length || legacyBand(movementMs)) {
      bins.push({ index, start: bin.start, end: bin.end,
        kind,
        ...(kindDurations.length ? { kindDurations } : {}),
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
  let newestMovementTime = -Infinity;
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

  function setMovementExpiry (deadline) {
    displayUntil = deadline;
    clearTimeout(expiryTimer);
    const remaining = deadline - elapsed();
    if (remaining > 0) expireAfter(remaining);
  }

  function waitForSample () {
    if (!suppressed && displayUntil === null) {
      displayUntil = elapsed() + CONNECTION_MS;
      expireAfter(CONNECTION_MS);
    }
  }

  function lastObservation (response) {
    const { serverTime, status, current: sample } = response;
    if (sample === null && (status === 'stale' || status === 'unavailable')) {
      newestMovementTime = serverTime;
      if (status === 'stale' && (!current || current.receivedAt !== undefined)) {
        setMovementExpiry(elapsed());
      }
      return;
    }
    const kind = readCurrentKind(sample, status, true);
    if (!sample || !Number.isSafeInteger(sample.receivedAt) ||
        !Number.isSafeInteger(sample.measuredAt) || sample.measuredAt <= 0 ||
        sample.receivedAt > serverTime || sample.measuredAt > serverTime ||
        sample.receivedAt < sample.measuredAt - 5000 ||
        sample.receivedAt - sample.measuredAt >= CONNECTION_MS ||
        kind === undefined) {
      waitForSample();
      return;
    }
    const { measuredAt, receivedAt } = sample;
    newestMovementTime = serverTime;
    const now = elapsed();
    let expiresAt = now + CONNECTION_MS - (serverTime - receivedAt);
    const prior = newestMovement;
    if (prior) {
      const earlier = receivedAt < prior.receivedAt ||
        (receivedAt === prior.receivedAt && measuredAt < prior.measuredAt);
      if (earlier) {
        // Conflict can revoke the displayed sample and fall back to the
        // last trustworthy receipt. Keep the newer sample for replay checks.
        if (current === prior && kind === null && sample.reason === 'conflict' &&
            measuredAt <= prior.measuredAt) {
          prior.kind = null;
          prior.revoked = true;
          prior.expiresAt = Math.min(prior.expiresAt, expiresAt);
          setMovementExpiry(Math.min(displayUntil, prior.expiresAt));
        }
        return;
      }
      if (measuredAt === prior.measuredAt) {
        if (receivedAt === prior.receivedAt && current === prior &&
            !prior.revoked) {
          current.kind = kind;
        }
        return;
      }
    } else if (current && measuredAt <= current.measuredAt) {
      return;
    }
    // A clock correction can lower the measured time with a new receipt.
    if (receivedAt === prior?.receivedAt) {
      expiresAt = Math.min(expiresAt, prior.expiresAt);
    }
    if (current && current.receivedAt === undefined && expiresAt <= now) {
      return;
    }
    current = newestMovement = { kind, measuredAt, receivedAt, expiresAt };
    setMovementExpiry(expiresAt);
  }

  function updateDisplay (response) {
    if (response.schemaVersion === 2) {
      lastObservation(response);
      return;
    }
    const sample = response.current;
    const kind = readCurrentKind(sample, response.status);
    const observed = sample && Number.isSafeInteger(sample.measuredAt) &&
      sample.measuredAt > 0 && kind !== undefined;
    if (observed && (!current || sample.measuredAt > current.measuredAt)) {
      // Derive the remaining lifetime once. A local clock adjustment or a
      // retry of the same measurement cannot extend the display deadline.
      const age = Math.max(0, clock() - sample.measuredAt);
      const remaining = MINUTE - age;
      if (current?.receivedAt !== undefined && remaining <= 0) return;
      current = { kind, measuredAt: sample.measuredAt };
      displayUntil = elapsed() + remaining;
      clearTimeout(expiryTimer);
      if (remaining > 0) expireAfter(remaining);
    } else if (observed && sample.measuredAt === current.measuredAt &&
        current.receivedAt === undefined) {
      current.kind = kind;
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
      { edges: window.key, activeMotion: '1', movement: '1', breakdown: '1' });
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
      newestMovementTime = -Infinity;
      clear();
    }
    if (!key || !visible()) return;
    scheduleHistory();
    const now = elapsed();
    if (currentRequest || now < nextCurrent) return;
    nextCurrent = now + POLL;
    waitForSample();
    const xhr = request(API + 'current', headers,
      { movement: '1', breakdown: '1' });
    currentRequest = xhr;
    xhr.done(function (response) {
      if (currentRequest !== xhr) return;
      currentRequest = null;
      if (!response || ![1, 2].includes(response.schemaVersion)) {
        failed(404);
        return;
      }
      const movement = response.schemaVersion === 2;
      if (movement && (!Number.isSafeInteger(response.serverTime) ||
          response.serverTime <= newestMovementTime)) return;
      if (response.status === 'disabled') {
        // The server withholds all activity before the disable report.
        if (movement) newestMovementTime = response.serverTime;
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

module.exports = { createFeed, labels, legacyBand, movementKinds };
