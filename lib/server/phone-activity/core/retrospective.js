'use strict';

const { factKey } = require('./fact-key');
const { MovementProfile } = require('./movement');
const { MovementContinuity, TRAVEL_KINDS } = require('./movement-continuity');
const { latestNativeAt } = require('./activity-native');
const { strongMotion, STRONG_MOTION_SLOTS } = require('./strong-motion');
const { currentVehicleMotionAt, travelEvidenceAt } = require('./travel-evidence');

const {
  ActivityClassifier,
  unclassifiedActivitySlot,
} = require('./activity-classifier');

const RETROSPECTIVE_ACTIVITY_POLICY = Object.freeze({
  horizonMs: 3 * 3_600_000,
  maxSlots: 2160,
});
const MAX_SLOT_SESSIONS = 8;
const TRANSPORT_FALLBACK_GUARD_MS = 120_000;
const later = (a, b) =>
  a.sequence > b.sequence || (a.sequence === b.sequence && a.at > b.at);

function byTime(fixes) {
  const groups = new Map();
  for (const fix of fixes)
    groups.set(
      fix.measuredAt,
      (groups.get(fix.measuredAt) ?? '') + factKey(fix),
    );
  return groups;
}

function combine(a, b) {
  if (a.saturated) return a;
  const first = a.observations.get(b.session);
  if (!first && a.observations.size >= MAX_SLOT_SESSIONS)
    return { ...a, conflict: true, saturated: true };
  const same = (x, y) => factKey(x) === factKey(y);
  if (first && same(first, b.slot)) return a;
  const observations = new Map(a.observations);
  const immutable = new Set(a.immutable);
  if (first) immutable.add(b.session);
  else observations.set(b.session, b.slot);
  const before = a.slot.measuredAt,
    after = b.slot.measuredAt;
  let winner = a;
  let conflict = a.conflict;
  if ((before === undefined) !== (after === undefined)) {
    winner = before === undefined ? b : a;
    conflict = winner.conflict;
  } else if (a.session !== b.session && before !== after) {
    winner = (after ?? 0) > (before ?? 0) ? b : a;
    conflict = winner.conflict;
  } else if (!same(a.slot, b.slot)) {
    winner = (after ?? 0) > (before ?? 0) ? b : a;
    conflict = true;
  } else if (b.sequence > a.sequence) winner = b;
  return {
    ...winner,
    observations,
    immutable,
    conflict: conflict || immutable.has(winner.session),
  };
}

/** Retain raw facts once and classify the selected source chronologically. */
class RetrospectiveActivity {
  device = null;
  motionSource = null;
  motion = [];
  motionFence = -Infinity;
  minimumSequence = 0;
  disabled = null;
  slots = new Map();
  dirty = true;
  dirtyFrom = -Infinity;
  classifier = new ActivityClassifier();
  movement = new MovementProfile();
  continuity = new MovementContinuity();
  currentContinuity = new MovementContinuity(true);
  classified = [];
  recent = [];
  lastTransport = null;

  policy;

  constructor(policy = RETROSPECTIVE_ACTIVITY_POLICY) {
    this.policy = policy;
  }

  select(device, motionSource = device) {
    if (device === this.device && motionSource === this.motionSource) return;
    this.device = device;
    this.motionSource = motionSource;
    this.minimumSequence = 0;
    this.motion = [];
    this.motionFence = -Infinity;
    this.disabled = null;
    this.slots.clear();
    this.dirty = true;
    this.dirtyFrom = -Infinity;
  }

  setMotion(fixes) {
    fixes = fixes.filter(
      (fix) =>
        fix.device === this.motionSource && fix.measuredAt > this.motionFence,
    );
    const before = byTime(this.motion);
    const after = byTime(fixes);
    let changedAt = Infinity;
    for (const times of [before, after]) {
      for (const at of times.keys())
        if (before.get(at) !== after.get(at))
          changedAt = Math.min(at, changedAt);
    }
    if (changedAt === Infinity) return;
    this.motion = fixes;
    this.dirty = true;
    this.dirtyFrom = Math.min(
      this.dirtyFrom,
      Math.floor(changedAt / 5000) * 5000,
    );
  }

  get entries() {
    if (!this.dirty) return this.classified;
    const last = this.classified.at(-1);
    const append = last !== undefined && this.dirtyFrom >= last.end;
    if (!append) {
      this.classifier.reset();
      this.movement.reset();
      this.continuity.reset();
      this.currentContinuity.reset();
      this.recent = [];
      this.lastTransport = null;
    }
    const retained = append
      ? this.classified.filter((slot) => this.slots.has(slot.start))
      : [];
    const entering = this.ordered().filter(
      (entry) => !append || entry.slot.start >= last.end,
    );
    this.classified = [
      ...retained,
      ...entering.map((entry) => this.classify(entry)),
    ];
    this.dirtyFrom = Infinity;
    this.dirty = false;
    return this.classified;
  }

  /** Current receives at most its own raw window, without classification. */
  factsFor(report, spanMs) {
    const raw = report.current;
    if (
      report.status !== 'available' ||
      !raw ||
      report.device !== this.device
    )
      return [];
    const anchor = { ...raw };
    delete anchor.maxAgeMs;
    const conflict =
      report.sessionSequence < this.minimumSequence ||
      (this.disabled !== null &&
        !later(
          { sequence: report.sessionSequence, at: raw.start },
          this.disabled,
        ));
    const facts = [];
    for (const entry of this.slots.values()) {
      if (entry.slot.start < raw.end - spanMs || entry.slot.start > raw.start)
        continue;
      if (entry.slot.start === raw.start)
        facts.push({
          raw: anchor,
          conflict:
            conflict ||
            entry.conflict ||
            entry.immutable.has(report.sessionId) ||
            (entry.session === report.sessionId &&
              factKey(entry.slot) !== factKey(anchor)),
        });
      else if (entry.sequence <= report.sessionSequence)
        facts.push({ raw: entry.slot, conflict: entry.conflict });
    }
    if (conflict && !this.slots.has(raw.start))
      facts.push({ raw: anchor, conflict: true });
    return facts;
  }

  ordered() {
    return [...this.slots.values()].sort(
      (a, b) => a.slot.start - b.slot.start,
    );
  }

  classify(entry) {
    const raw = entry.slot;
    if (entry.conflict) this.classifier.reset();
    const slot = entry.conflict ? unclassifiedActivitySlot(raw, 'conflict')
      : this.classifier.classify(
        raw, this.motion, this.device ?? '', this.motionSource);
    this.recent.push({ raw, slot });
    if (this.recent.length > STRONG_MOTION_SLOTS) this.recent.shift();
    if (slot.context === 'transport') {
      const { gpsMeasuredAt, nativeMeasuredAt } = slot.provenance;
      const evidenceAt = gpsMeasuredAt ?? nativeMeasuredAt ?? slot.end;
      this.lastTransport = {
        end: slot.end,
        evidenceAt: Math.max(this.lastTransport?.evidenceAt ?? -Infinity,
          evidenceAt),
      };
    }
    if (this.lastTransport && this.recent.filter(({ slot }) =>
      slot.end > this.lastTransport.end &&
      ['walk', 'run'].includes(slot.activity)).length >= 2) {
      this.lastTransport = null;
    }
    const movementKind = this.movement.classify(raw, slot,
      this.motion, this.motionSource);
    const movementCarry = this.continuity.observe(movementKind, raw, slot,
      this.motion, this.motionSource);
    const currentMovementCarry = this.currentContinuity.observe(movementKind,
      raw, slot, this.motion, this.motionSource);
    const movementTravel = TRAVEL_KINDS.includes(movementKind)
      ? this.movement.lastTravel : null;
    const strong = strongMotion(this.recent) && !this.recentTravel(raw.end);
    return { ...slot, movementKind,
      ...(entry.conflict ? { duplicateConflict: true } : {}),
      ...(movementCarry ? { movementCarry } : {}),
      ...(currentMovementCarry ? { currentMovementCarry } : {}),
      ...(movementTravel ? { movementTravel } : {}),
      ...(strong ? { strongMotion: true } : {}) };
  }

  recentTravel(end) {
    const observations = this.recent.flatMap(({ raw }) => raw.native);
    if (Number.isFinite(latestNativeAt(observations, ['vehicle', 'bicycle']))) {
      return true;
    }
    const gps = currentVehicleMotionAt(this.motion, this.motionSource, end);
    const movingAt = Math.max(gps?.movingAt ?? -Infinity,
      travelEvidenceAt(this.motion, this.motionSource, end) ?? -Infinity);
    const gaitAt = latestNativeAt(observations, ['walk', 'run', 'on_foot']);
    const stoppedAt = gps?.stoppedAt ?? -Infinity;
    if (this.lastTransport && stoppedAt >= this.lastTransport.evidenceAt) {
      this.lastTransport = null;
    }
    return movingAt > Math.max(gaitAt, stoppedAt) ||
      end - (this.lastTransport?.end ?? -Infinity) <=
        TRANSPORT_FALLBACK_GUARD_MS;
  }

  merge(reports, now) {
    const selected = reports.filter(
      (report) => report.device === this.device,
    );
    const correction = selected.reduce(
      (sequence, report) =>
        report.sessionReason === 'clock_correction'
          ? Math.max(sequence, report.sessionSequence)
          : sequence,
      this.minimumSequence,
    );
    if (correction > this.minimumSequence) {
      this.motionFence = Math.max(
        this.motionFence,
        ...this.motion.map((f) => f.measuredAt),
      );
      this.motion = [];
      this.minimumSequence = correction;
      this.disabled = null;
      this.slots.clear();
      this.dirty = true;
      this.dirtyFrom = -Infinity;
    }
    for (const report of selected) {
      if (report.sessionSequence < this.minimumSequence) continue;
      if (report.status === 'disabled') {
        const barrier = {
          sequence: report.sessionSequence,
          at: report.reportedAt,
        };
        if (!this.disabled || later(barrier, this.disabled)) {
          this.disabled = barrier;
          this.dirty = true;
          this.dirtyFrom = -Infinity;
        }
      }
    }
    for (const report of selected) {
      if (
        report.status === 'disabled' ||
        report.sessionSequence < this.minimumSequence ||
        (this.disabled &&
          !later(
            { sequence: report.sessionSequence, at: report.reportedAt },
            this.disabled,
          ))
      )
        continue;
      for (const slot of report.slots ?? []) {
        if (
          slot.end <= now - this.policy.horizonMs ||
          slot.end > now ||
          (this.disabled &&
            report.sessionSequence === this.disabled.sequence &&
            slot.start <= this.disabled.at)
        )
          continue;
        const next = {
          slot,
          session: report.sessionId,
          sequence: report.sessionSequence,
          conflict: false,
          observations: new Map([[report.sessionId, slot]]),
          immutable: new Set(),
        };
        const retained = this.slots.get(slot.start);
        const merged = retained ? combine(retained, next) : next;
        if (merged !== retained) {
          this.slots.set(slot.start, merged);
          this.dirty = true;
          this.dirtyFrom = Math.min(this.dirtyFrom, slot.start);
        }
      }
    }
    for (const [at, entry] of this.slots) {
      const { slot, sequence } = entry;
      if (
        slot.end <= now - this.policy.horizonMs ||
        slot.end > now ||
        sequence < this.minimumSequence ||
        (this.disabled && !later({ sequence, at: slot.start }, this.disabled))
      ) {
        this.slots.delete(at);
        this.dirty = true;
        // A normal horizon shift only prunes the published prefix.
        if (slot.end > now - this.policy.horizonMs)
          this.dirtyFrom = -Infinity;
      }
    }
    const ordered = [...this.slots.keys()].sort((a, b) => a - b);
    for (const at of ordered.slice(
      0,
      Math.max(0, ordered.length - this.policy.maxSlots),
    )) {
      this.slots.delete(at);
      this.dirty = true;
    }
  }
}

module.exports = {
  RETROSPECTIVE_ACTIVITY_POLICY,
  RetrospectiveActivity,
};
