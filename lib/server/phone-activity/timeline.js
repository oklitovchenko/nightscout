'use strict';

const { RetrospectiveActivity } = require('./core');
const { parseActivity, parseLocation } = require('./reports');
const { HISTORY_MS, GPS_LOOKBACK_MS } = require('./storage');

const GPS_SOURCE = 'aaps';

function byTime(a, b) {
  return a.reportedAt - b.reportedAt;
}

function transitionTime(report) {
  return report.sessionReason === 'clock_correction' &&
    Number.isSafeInteger(report.receivedAt)
    ? Math.max(report.reportedAt, report.receivedAt) : report.reportedAt;
}

function buildTimeline(rows, now, barriers = {}) {
  const reports = [];
  const fixes = [];
  let disabledAt = barriers.activity ?? -Infinity;
  let gpsDisabledAt = barriers.location ?? -Infinity;
  for (const row of rows) {
    const report = parseActivity(row, now);
    if (report) {
      const observation = { ...report, receivedAt: row.srvCreated };
      if (transitionTime(observation) <= now) reports.push(observation);
    }
    const location = parseLocation(row, now);
    if (location && location.reportedAt <= now) {
      if (location.fix) fixes.push(location.fix);
      if (location.status === 'disabled') {
        gpsDisabledAt = Math.max(gpsDisabledAt, location.reportedAt);
      }
    }
  }

  // Wall-clock changes can make queued lower-sequence reports appear newer
  // than a correction or disabled report. Compare session sequence first.
  const fences = new Map();
  const firstReport = new Map();
  for (const report of reports) {
    const key = sessionKey(report);
    const first = firstReport.get(key);
    if (!first || byTime(first, report) > 0) firstReport.set(key, report);
    if (report.status === 'disabled' ||
        report.sessionReason === 'clock_correction') {
      const prev = fences.get(report.device);
      const preferredTime = prev && (report.status === 'disabled'
        ? byTime(prev, report) < 0 : byTime(prev, report) > 0);
      if (!prev || report.sessionSequence > prev.sessionSequence ||
          report.sessionSequence === prev.sessionSequence &&
            ((report.status === 'disabled' && prev.status !== 'disabled') ||
              (report.status === prev.status && preferredTime))) {
        fences.set(report.device, report);
      }
    }
  }
  const ordered = reports.filter((report) => {
    const fence = fences.get(report.device);
    return !fence || report.sessionSequence >= fence.sessionSequence ||
      report.reportedAt < fence.reportedAt ||
      (fence.sessionReason === 'clock_correction' &&
        report.receivedAt < fence.receivedAt) ||
      startsAfterFence(firstReport.get(sessionKey(report)), fence);
  }).sort((a, b) => transitionTime(a) - transitionTime(b) ||
    Number(a.status === 'disabled') - Number(b.status === 'disabled') ||
    a.sessionSequence - b.sessionSequence ||
    a.device.localeCompare(b.device) || a.sessionId.localeCompare(b.sessionId));

  for (const report of ordered) {
    if (report.status === 'disabled') {
      disabledAt = Math.max(disabledAt, report.reportedAt);
    }
  }

  const motion = buildMotion(fixes, Math.max(gpsDisabledAt, disabledAt));
  const segments = [];
  let segment;
  let previous;
  let newestWindow = -Infinity;
  for (const report of ordered) {
    if (report.status === 'disabled' || report.reportedAt <= disabledAt) {
      continue;
    }
    const start = Math.max(disabledAt, report.slots[0].start);
    const changedSource = !previous || report.device !== previous.device ||
        (report.sessionId !== previous.sessionId &&
          (report.sessionReason !== 'observation_start' ||
            report.sessionSequence <= previous.sessionSequence));
    const clockCorrection = previous?.device === report.device &&
      report.sessionReason === 'clock_correction' &&
      report.sessionSequence > previous.sessionSequence;
    if (changedSource && start <= newestWindow && !clockCorrection) {
      // Delayed reports can amend their original epoch, not replace its owner.
      const owner = segments.findLast((candidate) =>
        start >= candidate.start && start < candidate.end &&
        candidate.reports.some(({ device, sessionId }) =>
          device === report.device && sessionId === report.sessionId));
      if (owner) owner.reports.push(report);
      continue;
    }
    if (changedSource) {
      if (clockCorrection) {
        for (const older of segments) {
          if (older.end > start) older.end = Math.max(older.start, start);
        }
      } else if (segment) segment.end = Math.max(segment.start, start);
      segment = { start, end: Infinity, reports: [], motion: null };
      segments.push(segment);
      newestWindow = -Infinity;
    }
    segment.reports.push(report);
    if (start >= newestWindow) {
      newestWindow = start;
      previous = report;
    }
  }
  for (let i = 0; i < segments.length; i++) {
    segment = segments[i];
    const start = i === 0 && disabledAt === -Infinity
      ? segment.start - GPS_LOOKBACK_MS : segment.start;
    segment.motion = motion.filter((fix) =>
      fix.measuredAt >= start && fix.measuredAt < segment.end);
  }
  const last = ordered.at(-1);
  const latest = last?.status === 'disabled' ? last : previous;
  return { segments, latest, disabledAt, gpsDisabledAt };
}

function sessionKey(report) {
  return `${report.device}\0${report.sessionId}`;
}

function startsAfterFence(first, fence) {
  // A same-model replacement may restart its counter. A session that starts
  // after the server received the barrier can resume without manual binding.
  const start = first.slots?.[0].start;
  return first.sessionReason === 'observation_start' &&
    Number.isSafeInteger(fence.receivedAt) &&
    start >= fence.receivedAt && first.receivedAt >= start;
}

function buildMotion(fixes, after) {
  const ordered = fixes.filter((fix) => fix.measuredAt > after)
    .sort((a, b) => a.measuredAt - b.measuredAt ||
      a.device.localeCompare(b.device));
  const motion = [];
  let device;
  let continuity;
  for (let i = 0; i < ordered.length;) {
    const first = ordered[i];
    let stop = i + 1;
    while (ordered[stop]?.measuredAt === first.measuredAt) stop++;
    const sameTime = ordered.slice(i, stop);
    i = stop;
    // Two device reports for the same measurement time cannot form a fix.
    if (sameTime.some((fix) => fix.device !== first.device)) continue;
    if (device !== first.device) {
      device = first.device;
      continuity = first.measuredAt;
    }
    const heights = new Set(sameTime.map((fix) => fix.altitudeM)
      .filter(Number.isFinite));
    const altitudeM = heights.size === 1 ? heights.values().next().value
      : undefined;
    for (const fix of sameTime) {
      motion.push({ ...fix, altitudeM, device: GPS_SOURCE, continuity });
    }
  }
  return motion;
}

function createLedger(segment, now, lookahead = 0) {
  const horizonMs = HISTORY_MS + GPS_LOOKBACK_MS + lookahead;
  const ledger = new RetrospectiveActivity({
    horizonMs, maxSlots: horizonMs / 5000
  });
  ledger.select(segment.reports[0].device, GPS_SOURCE);
  ledger.merge(segment.reports.map((report) => ({
    ...report,
    slots: report.slots.filter((slot) =>
      slot.start >= segment.start && slot.end <= segment.end)
  })), now);
  ledger.setMotion(segment.motion);
  return ledger;
}

module.exports = { buildTimeline, createLedger, GPS_SOURCE };
