'use strict';

const {
  currentVehicleMotionAt, travelEvidenceAt, VEHICLE_GPS_MAX_AGE_MS,
} = require('./travel-evidence');
const { PhoneRestDetector } = require('./phone-rest');
const {
  effectiveNative,
  latestNativeAt,
  nativeTravelCandidates,
  strongCandidates,
  withoutTravelUpdates,
  NATIVE_LIKELIHOOD,
} = require('./activity-native');
const { TransportContinuity } = require('./transport-continuity');

const ACTIVITY_ALGORITHM = 'iphone-feature-temporal-v2';

/** Preserve the original evidence time when a ledger slot is unresolved. */
function unclassifiedActivitySlot(raw, reason) {
  return {
    start: raw.start,
    end: raw.end,
    ...(raw.measuredAt !== undefined ? { measuredAt: raw.measuredAt } : {}),
    valid: raw.measuredAt !== undefined,
    activity: 'unknown',
    context: 'unknown',
    reason,
    provenance: {
      algorithm: ACTIVITY_ALGORITHM,
      method: 'none',
      calibrated: false,
    },
  };
}

/** Explicitly uncalibrated SI heuristics, not confidence probabilities. */
const ACTIVITY_BASELINE = {
  quietRms: 0.08,
  quietCap: 0.2,
  resolutionMultiplier: 8,
  motionCeiling: 1.5,
  minimumCoverage: 0.8,
  nativeLikelihood: NATIVE_LIKELIHOOD,
  periodicity: 0.65,
  minimumMagnitude: 7,
  maximumMagnitude: 12,
  contextSpanMs: 300_000,
  halfLifeMs: 60_000,
  contextCoverage: 0.8,
  contextShare: 0.15,
};

const HISTORICAL_CLASSIFIER_POLICY = Object.freeze({
  contextSpanMs: ACTIVITY_BASELINE.contextSpanMs,
  halfLifeMs: ACTIVITY_BASELINE.halfLifeMs,
  requireGpsForTransport: false,
});

const unknown = (reason) => ({
  activity: 'unknown',
  reason,
  method: 'none',
});

function transportNativeAt(observations) {
  let at;
  for (const observation of observations)
    if (
      observation.transition !== 'exit' &&
      strongCandidates(observation).some((candidate) =>
        ['vehicle', 'bicycle'].includes(candidate.kind),
      )
    )
      at = Math.max(at ?? -Infinity, observation.measuredAt);
  return at;
}

function nativeEvidence(observations) {
  if (
    observations.some(
      (n) =>
        n.transition === 'exit' ||
        strongCandidates(n).some((c) => c.kind === 'unknown'),
    )
  )
    return 'conflict';
  const transportAt = transportNativeAt(observations);
  if (transportAt !== undefined) {
    if (
      observations.some(
        (n) =>
          n.measuredAt >= transportAt &&
          strongCandidates(n).some((c) =>
            ['walk', 'run', 'on_foot'].includes(c.kind),
          ),
      )
    )
      return 'conflict';
    // Simultaneous native types can overlap (e.g. a still phone in a car).
    return 'transport';
  }
  const kinds = new Set();
  for (const observation of observations) {
    const strong = strongCandidates(observation);
    for (const candidate of strong) {
      if (candidate.kind === 'still') kinds.add('stationary');
      if (candidate.kind === 'walk' || candidate.kind === 'run')
        kinds.add(candidate.kind);
    }
    if (
      !strong.some((c) => ['walk', 'run'].includes(c.kind)) &&
      strong.some((c) => c.kind === 'on_foot')
    )
      kinds.add('on_foot');
  }
  if (kinds.size > 1) return 'conflict';
  return kinds.values().next().value ?? null;
}

/** Oscillation is required; a smooth correlated ramp does not prove gait. */
function hasPeriodicMotion(slot) {
  const values = slot.accelerometer?.features?.periodicity?.correlations;
  if (!values) return false;
  return values.some(
    (n, i) =>
      n !== null &&
      n >= ACTIVITY_BASELINE.periodicity &&
      (i === 0 || values[i - 1] === null || n >= values[i - 1]) &&
      (i === values.length - 1 ||
        values[i + 1] === null ||
        n >= values[i + 1]) &&
      values.some((other) => other !== null && other < 0),
  );
}

/** Replay one source/session chronologically; finalized slots are immutable. */
class ActivityClassifier {
  policy;
  entries = [];
  noise = null;
  rest = new PhoneRestDetector();
  lastGaitAt = -Infinity;
  lastTransportExitAt = -Infinity;
  device = null;
  transport = new TransportContinuity();
  vehicleGps = null;
  gaitPrior = null;
  pending = null;
  held = null;

  constructor(policy = HISTORICAL_CLASSIFIER_POLICY) {
    this.policy = policy;
  }

  get history() {
    return this.entries.map(({ slot }) => slot);
  }

  reset() {
    this.entries = [];
    this.noise = null;
    this.rest.reset();
    this.lastGaitAt = -Infinity;
    this.lastTransportExitAt = -Infinity;
    this.device = null;
    this.transport.reset();
    this.vehicleGps = null;
    this.gaitPrior = null;
    this.pending = null;
    this.held = null;
  }

  decide(slot, native, travelAt, learnNoise) {
    const unresolved = (reason) => {
      this.gaitPrior = null;
      return unknown(reason);
    };
    if (slot.measuredAt === undefined) return unresolved('missing');
    if (slot.nativeDroppedCount > 0) return unresolved('raw_required');
    if (native === 'conflict') return unresolved('conflict');
    const a = slot.accelerometer;
    const f = a?.features;
    if (
      slot.quality !== 'complete' ||
      !a ||
      !f ||
      a.coverageRatio < ACTIVITY_BASELINE.minimumCoverage
    )
      return unresolved('raw_required');
    if (
      [
        f.centeredRmsMps2,
        f.magnitudeMeanMps2,
        f.magnitudeVarianceMps4,
        f.magnitudeMadMps2,
      ].some((v) => !Number.isFinite(v) || v < 0) ||
      f.magnitudeMeanMps2 < ACTIVITY_BASELINE.minimumMagnitude ||
      f.magnitudeMeanMps2 > ACTIVITY_BASELINE.maximumMagnitude
    )
      return unresolved('raw_required');
    const resolution = a.resolutionMps2;
    if (
      resolution !== undefined &&
      (!Number.isFinite(resolution) || resolution <= 0)
    )
      return unresolved('raw_required');
    if (travelAt !== undefined) {
      this.gaitPrior = null;
      return {
        ...unknown('transport'),
        method: 'native',
        nativeAt: travelAt,
      };
    }
    const quiet = Math.min(
      ACTIVITY_BASELINE.quietCap,
      Math.max(
        ACTIVITY_BASELINE.quietRms,
        (resolution ?? 0) * ACTIVITY_BASELINE.resolutionMultiplier,
        (this.noise ?? 0) * 2,
      ),
    );
    const steps = slot.steps?.complete ? slot.steps.count : null;
    const rms = f.centeredRmsMps2;
    const oscillating = rms > quiet && hasPeriodicMotion(slot);
    if (native === 'walk' || native === 'run') {
      if (rms <= quiet) return unresolved('conflict');
      const nativeAt = Math.max(
        ...slot.native
          .filter(
            (n) =>
              n.measuredAt >= slot.start &&
              n.measuredAt < slot.end &&
              n.candidates.some(
                (c) =>
                  c.kind === native &&
                  (n.source === 'transition' ||
                    (c.score !== undefined &&
                      c.score >= ACTIVITY_BASELINE.nativeLikelihood)),
              ),
          )
          .map((n) => n.measuredAt),
      );
      this.gaitPrior = { activity: native, measuredAt: nativeAt };
      return {
        activity: native,
        reason: 'classified',
        method: 'native',
        nativeAt,
      };
    }
    if (native === 'stationary') {
      this.gaitPrior = null;
      if (
        (steps ?? 0) > 0 ||
        oscillating ||
        rms > Math.max(quiet, ACTIVITY_BASELINE.quietRms * 2)
      )
        return { ...unresolved('conflict'), stillConflict: true };
      // Learn noise only from fresh, non-conflicting native Still evidence.
      const bounded = Math.min(rms, ACTIVITY_BASELINE.quietCap / 2);
      if (learnNoise)
        this.noise =
          this.noise === null ? bounded : this.noise * 0.9 + bounded * 0.1;
      return {
        activity: 'stationary',
        reason: 'classified',
        method: 'native',
      };
    }
    const prior = this.gaitPrior;
    if (
      prior &&
      slot.end - prior.measuredAt <= 15_000 &&
      rms > quiet &&
      oscillating &&
      (steps ?? 0) > 0
    ) {
      return {
        activity: prior.activity,
        reason: 'classified',
        method: 'native',
        nativeAt: prior.measuredAt,
      };
    }
    if (native === 'on_foot') return unresolved('on_foot');
    this.gaitPrior = null;
    if ((steps ?? 0) > 0)
      return unresolved(rms <= quiet ? 'conflict' : 'on_foot');
    if (oscillating || rms > ACTIVITY_BASELINE.motionCeiling)
      return unresolved('unresolved_motion');
    if (rms <= quiet)
      return {
        activity: 'stationary',
        reason: 'classified',
        method: 'signal',
      };
    if (rms <= quiet * 1.5) return unresolved('unresolved_motion');
    return {
      activity: 'static_activity',
      reason: 'classified',
      method: 'signal',
    };
  }

  context(slot, quality) {
    const base = slot.activity;
    if (!['walk', 'run', 'stationary', 'static_activity'].includes(base)) {
      this.pending = this.held = null;
      return base;
    }
    const familyBase = base === 'static_activity' ? 'stationary' : base;
    if (this.held?.activity !== base) this.held = null;
    let all = 0,
      known = 0,
      family = 0,
      motion = 0,
      transitions = 0;
    const rows = new Map(
      this.entries.map((entry) => [entry.slot.start, entry]),
    );
    rows.set(slot.start, { slot, quality });
    let previous = null;
    for (
      let t = slot.end - this.policy.contextSpanMs;
      t < slot.end;
      t += 5000
    ) {
      const weight = 2 ** (-(slot.end - t - 5000) / this.policy.halfLifeMs);
      const entry = rows.get(t);
      const activity = entry?.slot.activity;
      all += weight;
      if (
        !entry ||
        activity === 'unknown' ||
        entry.slot.context === 'transport'
      ) {
        previous = null;
        continue;
      }
      const evidence = weight * entry.quality;
      known += evidence;
      if (activity === familyBase) family += evidence;
      if (activity === 'static_activity') motion += evidence;
      if (
        previous &&
        ((previous === familyBase && activity === 'static_activity') ||
          (previous === 'static_activity' && activity === familyBase))
      )
        transitions++;
      previous = activity ?? null;
    }
    const eligible =
      known / all >= ACTIVITY_BASELINE.contextCoverage &&
      family / all >= ACTIVITY_BASELINE.contextShare &&
      motion / all >= ACTIVITY_BASELINE.contextShare &&
      transitions >= 2;
    if (eligible) {
      this.pending =
        this.pending?.activity === base && this.pending.end === slot.start
          ? {
              activity: base,
              end: slot.end,
              count: this.pending.count + 1,
            }
          : { activity: base, end: slot.end, count: 1 };
      if (this.pending.count >= 2)
        this.held = {
          activity: base,
          eligibleAt: slot.end,
        };
    } else this.pending = null;
    if (!this.held || slot.end - this.held.eligibleAt > 10_000) {
      this.held = null;
      return base;
    }
    return base === 'walk'
      ? 'walk_irregular'
      : base === 'run'
        ? 'run_irregular'
        : 'still_irregular';
  }

  classify(input, motion = [], device = '', motionSource = device) {
    if (this.device !== null && this.device !== device) this.reset();
    this.device = device;
    const cached = this.entries.find(
      ({ slot }) => slot.start === input.start,
    );
    if (cached) return cached.slot;
    if (
      input.end !== input.start + 5000 ||
      input.start % 5000 !== 0 ||
      !Number.isSafeInteger(input.start) ||
      (input.measuredAt !== undefined &&
        (!Number.isSafeInteger(input.measuredAt) ||
          input.measuredAt < input.start ||
          input.measuredAt >= input.end))
    )
      throw new RangeError('Invalid five-second feature window');
    if (this.entries.length && input.start < this.entries.at(-1).slot.end)
      throw new RangeError(
        'Activity windows must be replayed chronologically',
      );
    if (this.entries.length && input.start !== this.entries.at(-1).slot.end) {
      this.pending = null;
      this.held = null;
      this.gaitPrior = null;
      this.vehicleGps = null;
    }
    const observations = input.native.filter(
      (n) => n.measuredAt >= input.start && n.measuredAt < input.end,
    );
    const exitAt = latestNativeAt(observations, ['vehicle', 'bicycle'], true);
    this.lastTransportExitAt = Math.max(this.lastTransportExitAt, exitAt);
    this.lastGaitAt = Math.max(
      this.lastGaitAt,
      latestNativeAt(observations, ['walk', 'run', 'on_foot']),
    );
    const gpsAt = travelEvidenceAt(motion, motionSource, input.end);
    const current = this.policy.requireGpsForTransport;
    const vehicleMotion = current
      ? currentVehicleMotionAt(motion, motionSource, input.end) : null;
    const effective = effectiveNative(observations);
    const native = nativeEvidence(effective);
    const candidates = native === 'transport'
        ? nativeTravelCandidates(effective, observations)
          .filter((candidate) => !current || candidate.kind === 'vehicle')
        : [];
    const steps = (input.steps?.count ?? 0) > 0;
    const fence = Math.max(
      this.lastGaitAt,
      this.lastTransportExitAt,
      latestNativeAt(observations, ['unknown']),
    );
    const vehicleFence = Math.max(fence, vehicleMotion?.stoppedAt ?? -Infinity);
    if (this.vehicleGps && (!vehicleMotion ||
        vehicleMotion.epoch !== this.vehicleGps.epoch ||
        vehicleFence >= this.vehicleGps.at ||
        input.end - this.vehicleGps.at > VEHICLE_GPS_MAX_AGE_MS)) {
      this.vehicleGps = null;
    }
    const independentAt = vehicleMotion?.movingAt ?? -Infinity;
    const joinedAt = independentAt > vehicleFence ? independentAt
      : this.vehicleGps?.at ?? -Infinity;
    const travelAt = candidates.find((candidate) =>
      (!current && candidate.entered) ||
      ((!current || Number.isFinite(joinedAt)) && !steps &&
        this.transport.corroborates(input.start, candidate, vehicleFence)),
    )?.at;
    const baseline =
      native === 'transport' && travelAt === undefined
        ? nativeEvidence(effectiveNative(withoutTravelUpdates(observations)))
        : native;
    let decision = this.decide(
      input,
      baseline,
      travelAt,
      gpsAt === null &&
        !this.transport.supportedAt(input.start, input.end, fence),
    );
    const newerGait =
      gpsAt !== null &&
      Math.max(this.lastGaitAt, this.lastTransportExitAt) >= gpsAt;
    const nativeTransport =
      decision.reason === 'transport' && decision.method === 'native';
    if (current && nativeTransport && independentAt > vehicleFence) {
      this.vehicleGps = { at: independentAt, epoch: vehicleMotion.epoch };
    }
    const conflictingGait =
      this.policy.requireGpsForTransport &&
      (decision.activity === 'walk' ||
        decision.activity === 'run' ||
        (steps && hasPeriodicMotion(input)));
    const gpsTransport =
      input.measuredAt !== undefined &&
      gpsAt !== null &&
      !newerGait &&
      !conflictingGait &&
      ['classified', 'unresolved_motion', 'transport'].includes(
        decision.reason,
      );
    const carriedAt = this.transport.advance(
      input,
      candidates,
      nativeTransport ? decision.nativeAt : undefined,
      vehicleFence,
      !steps &&
        ['classified', 'unresolved_motion', 'transport'].includes(
          decision.reason,
        ),
    );
    const carried = !nativeTransport && !gpsTransport && carriedAt !== null &&
      (!current || Number.isFinite(joinedAt));
    if (current && (steps || !nativeTransport && !carried &&
        !gpsTransport && ['conflict', 'missing', 'raw_required']
          .includes(decision.reason))) this.vehicleGps = null;
    const transport = nativeTransport || gpsTransport || carried;
    const gpsOnly = gpsTransport && (current || !nativeTransport);
    if (transport) {
      this.gaitPrior = null;
      this.pending = this.held = null;
      if (gpsOnly) decision = unknown('transport');
    }
    const rest =
      !transport &&
      ['classified', 'unresolved_motion'].includes(decision.reason)
        ? this.rest.observe(input, decision.activity)
        : (this.rest.reset(), null);
    if (rest === 'fidgeting')
      decision = {
        activity: 'static_activity',
        reason: 'classified',
        method: 'signal',
      };
    if (rest === 'resting')
      decision = {
        activity: 'stationary',
        reason: 'classified',
        method: 'signal',
      };
    let result = {
      start: input.start,
      end: input.end,
      ...(input.measuredAt !== undefined
        ? { measuredAt: input.measuredAt }
        : {}),
      valid: input.measuredAt !== undefined,
      activity: decision.activity,
      reason: decision.reason,
      context: decision.activity,
      provenance: {
        algorithm: ACTIVITY_ALGORITHM,
        method: carried ? 'native' : decision.method,
        calibrated: false,
        ...(decision.stillConflict ? { stillConflict: true } : {}),
        ...(carried
          ? { nativeMeasuredAt: carriedAt, nativeCarried: true }
          : {}),
        ...(gpsOnly ? { gpsMeasuredAt: gpsAt } : {}),
        ...(current && !gpsOnly && (nativeTransport || carried)
          ? { vehicleGpsMeasuredAt: joinedAt } : {}),
        ...(!carried && decision.nativeAt !== undefined
          ? { nativeMeasuredAt: decision.nativeAt }
          : {}),
      },
    };
    result = {
      ...result,
      context: transport
        ? 'transport'
        : rest === 'resting'
          ? 'phone_resting'
          : rest === 'fidgeting'
            ? 'still_irregular'
            : this.context(result, input.accelerometer?.coverageRatio ?? 0),
    };
    this.entries.push({
      slot: result,
      quality: input.accelerometer?.coverageRatio ?? 0,
    });
    this.entries = this.entries.filter(
      ({ slot }) => slot.end > input.end - this.policy.contextSpanMs,
    );
    return result;
  }
}

module.exports = {
  ACTIVITY_ALGORITHM,
  unclassifiedActivitySlot,
  ACTIVITY_BASELINE,
  HISTORICAL_CLASSIFIER_POLICY,
  hasPeriodicMotion,
  ActivityClassifier,
};
