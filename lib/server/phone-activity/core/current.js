'use strict';

const {
  ACTIVITY_BASELINE,
  ActivityClassifier,
  hasPeriodicMotion,
  unclassifiedActivitySlot,
} = require('./activity-classifier');
const { strongCandidates } = require('./activity-native');
const { factKey } = require('./fact-key');
const { VEHICLE_GPS_MAX_AGE_MS } = require('./travel-evidence');

const CURRENT_ACTIVITY_POLICY = Object.freeze({
  windowMs: 120_000,
  evidenceMaxAgeMs: 30_000,
  halfLifeMs: 30_000,
  recentMs: 20_000,
});

function family(slot) {
  if (slot.context === 'transport') return 'transport';
  return slot.activity;
}

function isGait(slot) {
  return slot.activity === 'walk' || slot.activity === 'run';
}

function ambiguousMotion(slot) {
  return (
    slot.activity === 'unknown' &&
    (slot.reason === 'unresolved_motion' || slot.reason === 'on_foot')
  );
}

function nativeGaitAt(row) {
  const { slot, raw } = row;
  const at = slot.provenance.nativeMeasuredAt;
  if (
    slot.provenance.method === 'native' &&
    !slot.provenance.nativeCarried &&
    at !== undefined &&
    at >= slot.start &&
    at < slot.end &&
    !opposesGait(raw, slot)
  )
    return at;
  return undefined;
}

function opposesGait(raw, gait) {
  return raw.native.some(
    (observation) =>
      observation.measuredAt >= raw.start &&
      observation.measuredAt < raw.end &&
      strongCandidates(observation).some(({ kind }) =>
        observation.transition === 'exit'
          ? kind === gait.activity || kind === 'on_foot'
          : ![gait.activity, 'on_foot', 'tilting'].includes(kind),
      ),
  );
}

/** A fresh periodic slot can corroborate two immediately preceding votes. */
function bridgeGait(rows) {
  const { slot: anchor, raw } = rows.at(-1);
  const previousRow = rows.at(-2);
  const beforeRow = rows.at(-3);
  if (!previousRow || !beforeRow) return anchor;
  const previous = previousRow.slot;
  const before = beforeRow.slot;
  const rms = raw.accelerometer?.features?.centeredRmsMps2 ?? 0;
  const observedAt = nativeGaitAt(previousRow);
  if (
    !ambiguousMotion(anchor) ||
    !isGait(previous) ||
    family(previous) !== family(before) ||
    previous.end !== anchor.start ||
    before.end !== previous.start ||
    observedAt === undefined ||
    nativeGaitAt(beforeRow) === undefined ||
    opposesGait(raw, previous) ||
    rms <= ACTIVITY_BASELINE.quietRms ||
    rms > ACTIVITY_BASELINE.motionCeiling ||
    !hasPeriodicMotion(raw)
  )
    return anchor;
  return {
    ...anchor,
    activity: previous.activity,
    context: previous.context,
    reason: 'classified',
    provenance: {
      ...anchor.provenance,
      method: 'native',
      nativeMeasuredAt: observedAt,
      nativeCarried: true,
    },
  };
}

/** One unresolved slot can separate otherwise consistent recent gait. */
function hasRecentGait(rows, anchor, recentMs) {
  if (!isGait(anchor)) return false;
  let edge = anchor.end;
  let support = 0;
  let gap = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { raw, slot } = rows[i];
    if (
      anchor.end - slot.end >= recentMs ||
      slot.end !== edge ||
      opposesGait(raw, anchor)
    )
      break;
    if (family(slot) === family(anchor)) support++;
    else {
      if (gap || !ambiguousMotion(slot)) break;
      gap = true;
    }
    edge = slot.start;
  }
  return gap && support >= 3;
}

function score(rows, anchor, policy) {
  const kind = family(anchor);
  let window = 0;
  let recent = 0;
  let rival = 0;
  let consecutive = 0;
  let edge = anchor.end;
  let observed = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { slot, coverage } = rows[i];
    if (slot.reason === 'conflict') break;
    observed += coverage * (slot.end - slot.start);
    if (kind === 'unknown') continue;
    const age = anchor.end - slot.end;
    const weight = coverage * 2 ** (-age / policy.halfLifeMs);
    const match = family(slot) === kind;
    if (match) window += weight;
    if (age < policy.recentMs) {
      if (match) recent += weight;
      else if (family(slot) !== 'unknown') rival += weight;
    }
    if (match && slot.end === edge) {
      consecutive++;
      edge = slot.start;
    }
  }
  const transition = consecutive >= 3 || (consecutive >= 2 && recent > rival);
  return {
    coverage: observed / policy.windowMs,
    window,
    recent,
    consecutive,
    qualified:
      anchor.context === 'phone_resting' ||
      kind === 'transport' ||
      transition ||
      hasRecentGait(rows, anchor, policy.recentMs) ||
      (kind === 'stationary' && recent >= rival && window >= 1),
  };
}

function normalizeCurrentFacts(input) {
  const start = input.current.end - input.policy.windowMs;
  const rows = new Map();
  for (const fact of input.facts) {
    const { raw } = fact;
    if (
      raw.start < start ||
      raw.start > input.current.start ||
      raw.end > input.current.end ||
      raw.start % 5000 !== 0 ||
      raw.end !== raw.start + 5000
    )
      continue;
    const previous = rows.get(raw.start);
    if (!previous) rows.set(raw.start, fact);
    else if (fact.conflict || factKey(raw) !== factKey(previous.raw))
      rows.set(raw.start, { raw, conflict: true });
  }
  const anchor = rows.get(input.current.start);
  const raw = { ...input.current };
  delete raw.maxAgeMs;
  rows.set(raw.start, {
    raw,
    conflict:
      !!anchor && (anchor.conflict || factKey(anchor.raw) !== factKey(raw)),
  });
  return [...rows.values()].sort((a, b) => a.raw.start - b.raw.start);
}

/** Strong phone motion is a display context, not inferred gait or posture. */
function strongMotion(rows, anchor) {
  if (anchor.context !== 'unknown' ||
      !['unresolved_motion', 'raw_required'].includes(anchor.reason)) {
    return false;
  }
  const recent = rows.slice(-4);
  const usable = ({ raw, coverage }) => {
    const features = raw.accelerometer?.features;
    return coverage >= ACTIVITY_BASELINE.minimumCoverage &&
      raw.nativeDroppedCount === 0 &&
      features?.magnitudeMeanMps2 >= ACTIVITY_BASELINE.minimumMagnitude &&
      features.magnitudeMeanMps2 <= 30;
  };
  const strong = (row) => row.raw.accelerometer.features.centeredRmsMps2 > 2;
  return recent.length === 4 && recent.every((row, index) =>
    usable(row) && row.slot.reason !== 'conflict' &&
    row.slot.context !== 'transport' &&
    (!index || recent[index - 1].raw.end === row.raw.start)) &&
    strong(recent.at(-1)) && recent.filter(strong).length >= 3;
}

/** Replay only finalized facts at or before the original current anchor. */
function analyseCurrentActivity(input) {
  const { source, motionSource, now, current, policy } = input;
  const { end, measuredAt } = current;
  if (
    measuredAt === undefined ||
    !Number.isFinite(now) ||
    end > now ||
    now > measuredAt + current.maxAgeMs
  )
    return null;
  const windowStart = end - policy.windowMs;
  const classifier = new ActivityClassifier({
    contextSpanMs: policy.windowMs,
    halfLifeMs: policy.halfLifeMs,
    requireGpsForTransport: true,
  });
  let motion = input.motion;
  const rows = normalizeCurrentFacts(input).map(({ raw, conflict }) => {
    if (conflict) {
      classifier.reset();
      // A conflict fences off earlier GPS evidence as well as motion votes.
      motion = motion.filter((fix) => fix.measuredAt >= raw.end);
    }
    return {
      raw,
      slot: conflict
        ? unclassifiedActivitySlot(raw, 'conflict')
        : classifier.classify(raw, motion, source, motionSource),
      coverage:
        !conflict &&
        raw.quality === 'complete' &&
        raw.measuredAt !== undefined
          ? (raw.accelerometer?.coverageRatio ?? 0)
          : 0,
    };
  });
  const anchor = bridgeGait(rows);
  rows[rows.length - 1] = { ...rows.at(-1), slot: anchor };
  const { qualified, coverage, ...support } = score(rows, anchor, policy);
  const moving = strongMotion(rows, anchor);
  const validUntil = Math.min(
    measuredAt + current.maxAgeMs,
    (anchor.provenance.gpsMeasuredAt ?? Infinity) + policy.evidenceMaxAgeMs,
    (anchor.provenance.nativeMeasuredAt ?? Infinity) +
      policy.evidenceMaxAgeMs,
    (anchor.provenance.vehicleGpsMeasuredAt ?? Infinity) +
      VEHICLE_GPS_MAX_AGE_MS,
  );
  if (now > validUntil) return null;
  return {
    source,
    algorithm: 'weighted-current-v1',
    anchorQuality: current.quality,
    slot: moving
      ? { ...anchor, context: 'active_motion', reason: 'strong_phone_motion' }
      : qualified || anchor.activity === 'unknown'
        ? anchor
        : unclassifiedActivitySlot(current, 'unresolved_motion'),
    windowStart,
    validUntil,
    coverage,
    confidence: qualified || moving ? 'supported' : 'unresolved',
    support,
  };
}

module.exports = {
  CURRENT_ACTIVITY_POLICY,
  normalizeCurrentFacts,
  analyseCurrentActivity,
};
