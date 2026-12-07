'use strict';

const { latestNativeAt } = require('./activity-native');
const { ACTIVITY_BASELINE } = require('./activity-classifier');
const { currentVehicleMotionAt } = require('./travel-evidence');

const MIN_SUPPORT = 0.35;
const CURRENT_SUPPORT_MS = 90_000;
const HISTORY_SUPPORT_MS = 30_000 * Math.log2(1 / MIN_SUPPORT);
const HISTORY_LAG_MS = 20_000;
const TRAVEL_KINDS = ['bicycle', 'vehicle', 'transport'];
const BANDS = {
  motion_low: [0.15, 2.5],
  motion_moderate: [1.5, 7.5],
  motion_high: [4.5, Infinity],
};

function movementWeight(now, measuredAt) {
  const age = Math.max(0, now - measuredAt);
  return MIN_SUPPORT ** (age / CURRENT_SUPPORT_MS);
}

function carrySupported(now, measuredAt, maxAge = CURRENT_SUPPORT_MS) {
  return now - measuredAt <= maxAge;
}

function hasTravelCue(fixes, source, evidenceAt, end) {
  // A later low-quality fix cannot undo an already observed travel cue.
  return fixes.some(({ device, measuredAt }) => device === source &&
    measuredAt > evidenceAt && measuredAt < end &&
    currentVehicleMotionAt(fixes, source, measuredAt + 1)?.movingAt >
      evidenceAt);
}

function hasCurrentMovementFence(fixes, source, evidenceAt, end) {
  const before = currentVehicleMotionAt(fixes, source, evidenceAt + 1);
  const after = currentVehicleMotionAt(fixes, source, end);
  return (before && after && before.epoch !== after.epoch) ||
    hasTravelCue(fixes, source, evidenceAt, end);
}

function compatible(kind, raw, slot, stillConflict) {
  const accel = raw.accelerometer;
  const features = accel?.features;
  const rms = features?.centeredRmsMps2;
  const magnitude = features?.magnitudeMeanMps2;
  if (raw.measuredAt === undefined || raw.quality !== 'complete' ||
      raw.nativeDroppedCount || !(accel?.coverageRatio >= 0.8) ||
      !(magnitude >= 7 && magnitude <= 30) || !Number.isFinite(rms) ||
      (slot.reason === 'conflict' && !stillConflict) ||
      slot.context === 'transport' ||
      latestNativeAt(raw.native, TRAVEL_KINDS) > -Infinity) return false;

  const gait = kind.split('_')[0];
  const quiet = kind === 'stationary' || kind === 'phone_resting';
  if (quiet) {
    return rms <= 0.12 && !(raw.steps?.count > 0) &&
      latestNativeAt(raw.native, ['walk', 'run', 'on_foot']) === -Infinity;
  }
  if (slot.activity === 'stationary' ||
      (!stillConflict && latestNativeAt(raw.native, ['still']) > -Infinity)) {
    return false;
  }
  if (gait === 'walk' || gait === 'run') {
    const opposite = gait === 'walk' ? 'run' : 'walk';
    return rms > 0.12 && rms <= ACTIVITY_BASELINE.motionCeiling &&
      slot.activity !== opposite &&
      latestNativeAt(raw.native, [opposite]) === -Infinity &&
      latestNativeAt(raw.native, [gait, 'on_foot'], true) === -Infinity;
  }
  const band = BANDS[kind];
  return !!band && rms >= band[0] && rms <= band[1];
}

class MovementContinuity {
  confirmed = null;
  lastEnd = undefined;
  usedStillConflict = false;

  constructor(tolerateInterruptions = false) {
    this.tolerateInterruptions = tolerateInterruptions;
  }

  reset() {
    this.confirmed = null;
    this.lastEnd = undefined;
    this.usedStillConflict = false;
  }

  observe(kind, raw, slot, fixes, source) {
    if (!this.tolerateInterruptions && this.lastEnd !== raw.start) {
      this.confirmed = null;
    }
    this.lastEnd = raw.end;
    if (kind !== 'unknown') {
      this.usedStillConflict = false;
      this.confirmed = TRAVEL_KINDS.includes(kind) ? null :
        { kind, evidenceAt: raw.measuredAt };
      return null;
    }
    const prior = this.confirmed;
    const maxAge = this.tolerateInterruptions ? CURRENT_SUPPORT_MS
      : HISTORY_SUPPORT_MS;
    const fenced = this.tolerateInterruptions ? hasCurrentMovementFence
      : hasTravelCue;
    const stillConflict = this.tolerateInterruptions &&
      !this.usedStillConflict && slot.provenance.stillConflict === true;
    const missing = this.tolerateInterruptions && slot.reason === 'missing' &&
      raw.measuredAt === undefined && raw.nativeDroppedCount === 0;
    if (prior && carrySupported(raw.end, prior.evidenceAt, maxAge) &&
        (missing || compatible(prior.kind, raw, slot, stillConflict)) &&
        !fenced(fixes, source, prior.evidenceAt, raw.end)) {
      if (stillConflict) this.usedStillConflict = true;
      return prior;
    }
    this.confirmed = null;
    return null;
  }
}

/** Revise only compatible observed slots bracketed by independent evidence. */
function smoothMovement(slots) {
  const result = [...slots];
  let left = -1;
  for (let right = 0; right < slots.length; right++) {
    const anchor = slots[right];
    const { movementKind: kind, measuredAt } = anchor;
    if (kind === 'unknown' && anchor.movementCarry) continue;
    if (left >= 0 && right - left > 1 && kind !== 'unknown' &&
        measuredAt - slots[left].measuredAt <= HISTORY_LAG_MS &&
        kind === slots[left].movementKind) {
      const bridge = slots.slice(left + 1, right);
      if (anchor.start === bridge.at(-1).end && bridge.every((slot) =>
        slot.movementCarry?.kind === kind &&
        slot.movementCarry.evidenceAt === slots[left].measuredAt)) {
        for (let i = left + 1; i < right; i++) {
          result[i] = { ...slots[i], movementBridge: {
            kind, evidenceAt: slots[left].measuredAt, confirmedAt: measuredAt
          } };
        }
      }
    }
    left = kind === 'unknown' ? -1 : right;
  }
  return result;
}

module.exports = {
  MovementContinuity, smoothMovement, movementWeight, carrySupported,
  HISTORY_LAG_MS, TRAVEL_KINDS, hasCurrentMovementFence
};
