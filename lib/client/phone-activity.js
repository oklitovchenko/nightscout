'use strict';

const MINUTE = 60000;
const CONNECTION_MS = 3 * MINUTE;
const POLL = 20000;
const HISTORY_REFRESH = MINUTE;
const HISTORY_DELAY = 160;
const API = '/api/v1/phone-activity/';
const DISCONNECTED = 'disconnected';
const CURRENT_RMS_FRESH = MINUTE;
const CURRENT_RMS_WINDOW = 3 * MINUTE;
const CURRENT_RMS_BINS = 5;
const SIGNAL_RETRY = 5 * MINUTE;
const SIGNAL_SLOT = 5000;
const movementKinds = ['motion_low', 'motion_moderate', 'motion_high'];
const hiddenHistoryKinds = ['unknown', 'mixed', 'phone_resting', ...movementKinds];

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
  return classes.filter(([kind]) => !hiddenHistoryKinds.includes(kind))
    .sort(([aKind, aMs], [bKind, bMs]) => bMs - aMs ||
      aKind.localeCompare(bKind));
}

function readBins (response, edges) {
  if (!response || response.schemaVersion !== 1 ||
      !Array.isArray(response.bins) ||
      response.bins.length !== edges.length - 1) return null;
  const bins = [];
  for (const [index, bin] of response.bins.entries()) {
    const kind = hiddenHistoryKinds.includes(bin?.kind) ? null : bin?.kind;
    if (!bin || bin.start !== edges[index] || bin.end !== edges[index + 1] ||
        (kind !== null && !activityLabels.has(kind))) return null;
    const kindDurations = readKindDurations(bin.kindMs, bin.end - bin.start);
    if (kind !== null || kindDurations.length) {
      bins.push({ index, start: bin.start, end: bin.end,
        kind,
        ...(kindDurations.length ? { kindDurations } : {}) });
    }
  }
  return bins;
}

function readSignalBins (response, edges) {
  if (response?.schemaVersion !== 1 || response.unit !== 'm/s²' ||
      !Array.isArray(response.bins) ||
      response.bins.length !== edges.length - 1) return null;
  const bins = [];
  for (const [index, bin] of response.bins.entries()) {
    if (!bin || bin.start !== edges[index] || bin.end !== edges[index + 1]) {
      return null;
    }
    const { start, end, measuredMs, missingMs, meanRmsMps2, maxRmsMps2 } = bin;
    if (!Number.isSafeInteger(measuredMs) || measuredMs < 0 ||
        !Number.isSafeInteger(missingMs) || missingMs < 0 ||
        measuredMs + missingMs !== end - start) return null;
    if (measuredMs ? ![meanRmsMps2, maxRmsMps2].every(value =>
      Number.isFinite(value) && value >= 0)
      : meanRmsMps2 !== null || maxRmsMps2 !== null) return null;
    if (measuredMs && meanRmsMps2 > maxRmsMps2) return null;
    bins.push({ start, end, measuredMs, missingMs, meanRmsMps2, maxRmsMps2 });
  }
  return bins;
}

function sameLiveRange (previous, edges, canChangeSpan = false) {
  if (!previous || !edges) return false;
  const previousEnd = previous[previous.length - 1];
  const end = edges[edges.length - 1];
  const before = previousEnd - previous[0];
  const after = end - edges[0];
  return (canChangeSpan || Math.abs(before - after) <= POLL) &&
    previous[0] < end && edges[0] < previousEnd;
}

function latestSignalTime (response, from, to) {
  if (response?.schemaVersion !== 1 || response.unit !== 'm/s²' ||
      response.from !== from || response.to !== to ||
      !Array.isArray(response.slots)) return undefined;
  let latest = null;
  for (const slot of response.slots) {
    const { start, end, measuredAt, rmsMps2 } = slot || {};
    if (!Number.isSafeInteger(start) || end !== start + SIGNAL_SLOT ||
        !Number.isSafeInteger(measuredAt) ||
        measuredAt < Math.max(from, start) || measuredAt >= Math.min(to, end) ||
        !Number.isFinite(rmsMps2) || rmsMps2 < 0) continue;
    if (latest === null || measuredAt > latest) latest = measuredAt;
  }
  return latest;
}

function currentRmsEdges (measuredAt) {
  const start = measuredAt - CURRENT_RMS_WINDOW;
  const step = CURRENT_RMS_WINDOW / CURRENT_RMS_BINS;
  return Array.from({ length: CURRENT_RMS_BINS + 1 }, (_, i) => start + i * step);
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
  let expiryTimer;
  let nextCurrent = 0;
  let supported = false;
  let wantsCurrentRms = false;
  let currentRmsRequest;
  let currentRmsSample;
  let currentRmsTimer;
  let nextCurrentRms = 0;
  let legacyRmsUntil = 0;
  let serverClock;
  const history = createWindowFeed('summary', readBins, {
    activeMotion: '1', movement: '1', breakdown: '1'
  });
  const signal = createWindowFeed('signal', readSignalBins, {});

  function clear (suppress = false) {
    supported = false;
    current = null;
    newestMovement = null;
    displayUntil = null;
    suppressed = suppress;
    clearTimeout(expiryTimer);
    history.reset();
    signal.reset();
    const pendingRms = currentRmsRequest;
    currentRmsRequest = null;
    currentRmsSample = null;
    nextCurrentRms = 0;
    serverClock = null;
    clearTimeout(currentRmsTimer);
    if (pendingRms) pendingRms.abort();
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

  function createWindowFeed (route, read, params) {
    const isSignal = route === 'signal';
    let pending;
    let pendingWindow;
    let timer;
    let nextRead = 0;
    let unavailableUntil = 0;
    let desired;
    let bins = null;
    let cachedWindow = null;
    let available = false;

    function cancel () {
      clearTimeout(timer);
      timer = null;
      const xhr = pending;
      pending = null;
      pendingWindow = null;
      if (xhr) xhr.abort();
    }

    function reset () {
      cancel();
      bins = null;
      cachedWindow = null;
      available = false;
      nextRead = 0;
      unavailableUntil = 0;
    }

    function schedule () {
      if (!desired || !supported || !visible() || timer || pending ||
          elapsed() < Math.max(nextRead, unavailableUntil)) return;
      const window = desired;
      timer = setTimeout(function () {
        timer = null;
        if (desired === window && supported && visible()) load(window);
      }, HISTORY_DELAY);
    }

    function setWindow (edges, preserveLive, focusRange) {
      const key = edges && edges.join(',');
      if (key === desired?.key && focusRange === desired?.focusRange) return;
      const canChangeSpan = focusRange !== undefined;
      const cachedEdges = cachedWindow?.edges;
      const keepWindow = preserveLive && cachedWindow?.focusRange === focusRange &&
        sameLiveRange(cachedEdges, edges, canChangeSpan);
      desired = key ? { key, edges, focusRange } : undefined;
      if (!keepWindow) {
        bins = null;
        cachedWindow = null;
      }
      // The chart can fit a different number of icon cells at the same zoom.
      // Keep the old icons by time, but request the new cell boundaries.
      if (!keepWindow || (canChangeSpan && (edges.length !== cachedEdges.length ||
          !sameLiveRange(cachedEdges, edges)))) nextRead = 0;
      // The live divider advances while a request is in flight. Its result
      // still has valid absolute times. A different zoom cancels it below.
      const pendingEdges = pendingWindow?.edges;
      if (preserveLive && pendingWindow?.focusRange === focusRange &&
          sameLiveRange(pendingEdges, edges) &&
          (!canChangeSpan || edges.length === pendingEdges.length) &&
          Math.abs(edges[edges.length - 1] - pendingEdges[pendingEdges.length - 1]) <=
          HISTORY_REFRESH) return;
      cancel();
      schedule();
    }

    function load (window) {
      const xhr = request(API + route, headers, { edges: window.key, ...params });
      pending = xhr;
      pendingWindow = window;
      xhr.done(function (response) {
        if (pending !== xhr) return;
        pending = null;
        pendingWindow = null;
        const data = read(response, window.edges);
        nextRead = elapsed() + (data ? HISTORY_REFRESH : POLL);
        if (!data) return;
        bins = data;
        cachedWindow = window;
        // An empty but valid response also confirms that RMS is supported.
        available = available || isSignal || data.length > 0;
        onChange();
      }).fail(function (response) {
        if (pending !== xhr) return;
        pending = null;
        pendingWindow = null;
        if (response.status === 401 || response.status === 403) {
          failed(response.status);
        } else if (response.status === 404 && isSignal) {
          unavailableUntil = elapsed() + 5 * MINUTE;
        } else {
          nextRead = elapsed() + (response.status === 404 ? 5 * MINUTE : POLL);
        }
      });
    }

    return {
      setWindow, schedule, reset,
      bins: () => bins, available: () => available,
      awaitingWindow: () => Boolean(desired && desired !== cachedWindow)
    };
  }

  function scheduleHistory () {
    history.schedule();
    signal.schedule();
  }

  function signalTime () {
    return serverClock ? serverClock.time + (elapsed() - serverClock.receivedAt)
      : clock();
  }

  function currentRmsFailed (xhr, status) {
    if (currentRmsRequest !== xhr) return;
    currentRmsRequest = null;
    if (status === 401 || status === 403) {
      failed(status);
    } else if (status === 404) {
      nextCurrentRms = elapsed() + SIGNAL_RETRY;
    }
  }

  function showCurrentRms (sample) {
    clearTimeout(currentRmsTimer);
    currentRmsSample = sample;
    if (sample) currentRmsTimer = setTimeout(onChange, sample.expires - elapsed());
    onChange();
  }

  function acceptCurrentRms (response, measuredAt, edges, deadline, legacy = false) {
    const bins = readSignalBins(response, edges);
    if (!bins) return;
    if (!bins[bins.length - 1].measuredMs) {
      // Only the separate legacy reads can lose their anchor between requests.
      if (legacy && currentRmsSample) showCurrentRms(null);
      return;
    }
    const previous = currentRmsSample;
    const expires = previous?.measuredAt === measuredAt
      ? Math.min(deadline, previous.expires) : deadline;
    if (expires > elapsed()) showCurrentRms({ measuredAt, start: edges[0], bins, expires });
  }

  function requestLegacyRmsBins (measuredAt) {
    if (!wantsCurrentRms || !visible() ||
        signalTime() - measuredAt >= CURRENT_RMS_FRESH) return;
    const previous = currentRmsSample;
    if (previous?.measuredAt === measuredAt &&
        previous.bins.every(bin => !bin.missingMs)) return;
    const edges = currentRmsEdges(measuredAt);
    const xhr = request(API + 'signal', headers, { edges: edges.join(',') });
    currentRmsRequest = xhr;
    xhr.done(function (response) {
      if (currentRmsRequest !== xhr) return;
      currentRmsRequest = null;
      const deadline = elapsed() + CURRENT_RMS_FRESH -
        Math.max(0, signalTime() - measuredAt);
      acceptCurrentRms(response, measuredAt, edges, deadline, true);
    }).fail(response => currentRmsFailed(xhr, response.status));
  }

  function requestLegacyRms () {
    const to = Math.floor(signalTime() / SIGNAL_SLOT) * SIGNAL_SLOT;
    const from = to - CURRENT_RMS_FRESH;
    const xhr = request(API + 'signal', headers, { from, to });
    currentRmsRequest = xhr;
    xhr.done(function (response) {
      if (currentRmsRequest !== xhr) return;
      currentRmsRequest = null;
      const measuredAt = latestSignalTime(response, from, to);
      if (measuredAt !== null && measuredAt !== undefined) {
        requestLegacyRmsBins(measuredAt);
      } else if (measuredAt === null && currentRmsSample) {
        showCurrentRms(null);
      }
    }).fail(response => currentRmsFailed(xhr, response.status));
  }

  function requestCurrentRms () {
    const now = elapsed();
    if (!wantsCurrentRms || !supported || !visible() || currentRmsRequest ||
        now < nextCurrentRms) return;
    nextCurrentRms = now + POLL;
    if (now < legacyRmsUntil) {
      requestLegacyRms();
      return;
    }
    const xhr = request(API + 'signal/current', headers, {});
    currentRmsRequest = xhr;
    xhr.done(function (response) {
      if (currentRmsRequest !== xhr) return;
      currentRmsRequest = null;
      if (response?.schemaVersion !== 1 || response.unit !== 'm/s²' ||
          !Number.isSafeInteger(response.serverTime) || response.serverTime <= 0) return;
      const { measuredAt, serverTime, bins } = response;
      if (measuredAt === null && Array.isArray(bins) && !bins.length) {
        if (currentRmsSample) showCurrentRms(null);
      } else if (Number.isSafeInteger(measuredAt) &&
          measuredAt >= CURRENT_RMS_WINDOW && measuredAt <= serverTime) {
        // A delayed first reply cannot make its observation more recent.
        const deadline = now + CURRENT_RMS_FRESH - (serverTime - measuredAt);
        acceptCurrentRms(response, measuredAt, currentRmsEdges(measuredAt), deadline);
      }
    }).fail(function (response) {
      if (currentRmsRequest !== xhr) return;
      if (response.status !== 404 && response.status !== 405) {
        currentRmsFailed(xhr, response.status);
        return;
      }
      // A rollback can restore the old two-request contract.
      currentRmsRequest = null;
      legacyRmsUntil = elapsed() + SIGNAL_RETRY;
      if (wantsCurrentRms && supported && visible()) requestLegacyRms();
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
    requestCurrentRms();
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
      if (movement) {
        serverClock = { time: response.serverTime, receivedAt: elapsed() };
      }
      updateDisplay(response);
      onChange();
      scheduleHistory();
      requestCurrentRms();
    }).fail(function (response) {
      if (currentRequest !== xhr) return;
      currentRequest = null;
      failed(response.status);
    });
  }

  return {
    sync,
    setCurrentRmsVisible: visible => { wantsCurrentRms = visible; },
    currentRms: () => currentRmsSample && elapsed() < currentRmsSample.expires
      ? currentRmsSample : null,
    setHistoryWindow: history.setWindow,
    history: history.bins,
    hasHistory: history.available,
    setSignalWindow: signal.setWindow,
    signal: signal.bins,
    hasSignal: signal.available,
    isSignalUpdating: signal.awaitingWindow,
    current: function () {
      if (displayUntil !== null && elapsed() >= displayUntil) {
        return DISCONNECTED;
      }
      return current ? current.kind : null;
    }
  };
}

module.exports = { createFeed, labels, movementKinds };
