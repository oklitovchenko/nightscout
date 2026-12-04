'use strict';

const SPAN = 120_000;
const MEDIAN = (values) =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

function quiet(samples, count, outliers) {
  if (samples.length < count) return false;
  const rms = samples.map((s) => s.rms);
  const center = MEDIAN([...rms]);
  return (
    center <= 0.08 &&
    rms.filter((v) => v <= 0.1).length >= count - outliers &&
    MEDIAN(rms.map((v) => Math.abs(v - center))) <= 0.008 &&
    MEDIAN(samples.map((s) => s.mad)) <= 0.03 &&
    Math.max(...samples.map((s) => s.gravity)) -
      Math.min(...samples.map((s) => s.gravity)) <=
      (center > 0.06 ? 0.08 : 0.18)
  );
}

/** A low-noise phone signature, not proof of a person's pose or non-wear. */
class PhoneRestDetector {
  samples = [];
  restAfter = -Infinity;
  lastEnd = null;
  signature = null;

  reset() {
    this.samples = [];
    this.restAfter = -Infinity;
    this.lastEnd = null;
    this.signature = null;
  }

  observe(slot, base) {
    if (this.lastEnd !== null && this.lastEnd !== slot.start) this.reset();
    this.lastEnd = slot.end;
    if (this.signature && slot.end - this.signature.at > SPAN)
      this.signature = null;
    const a = slot.accelerometer;
    const f = a?.features;
    if (
      slot.end - slot.start !== 5000 ||
      slot.quality !== 'complete' ||
      slot.measuredAt === undefined ||
      !a ||
      !f ||
      !(a.coverageRatio >= 0.95 && a.coverageRatio <= 1) ||
      slot.nativeDroppedCount !== 0 ||
      (slot.steps?.count ?? 0) > 0 ||
      !['stationary', 'static_activity', 'unknown'].includes(base) ||
      !Number.isFinite(f.centeredRmsMps2) ||
      !Number.isFinite(f.magnitudeMadMps2) ||
      !Number.isFinite(f.magnitudeMeanMps2)
    ) {
      this.reset();
      return null;
    }
    if (f.centeredRmsMps2 > 0.12) {
      // Motion exits rest immediately, but a recent quiet signature survives.
      this.samples = [];
      this.restAfter = -Infinity;
      return null;
    }
    this.samples.push({
      end: slot.end,
      rms: f.centeredRmsMps2,
      mad: f.magnitudeMadMps2,
      gravity: f.magnitudeMeanMps2,
    });
    this.samples = this.samples.filter((s) => s.end > slot.end - SPAN);
    const recent = this.samples.slice(-6);
    const adaptive = quiet(recent, 6, 1)
      ? MEDIAN(recent.map((s) => s.rms))
      : this.signature?.rms;
    const excursion = Math.max(
      0.06,
      adaptive === undefined ? 0.06 : adaptive + 0.02,
    );
    const values = recent.map((s) => s.rms);
    if (
      recent.length === 6 &&
      values.filter((v) => v > excursion).length >= 2 &&
      Math.max(...values) - Math.min(...values) >= 0.025
    ) {
      this.restAfter = slot.end + SPAN;
      return 'fidgeting';
    }
    const fast =
      this.signature !== null &&
      quiet(recent, 6, 0) &&
      Math.abs(MEDIAN(recent.map((s) => s.rms)) - this.signature.rms) <=
        0.02 &&
      Math.abs(
        MEDIAN(recent.map((s) => s.gravity)) - this.signature.magnitude,
      ) <= 0.08;
    const cold =
      slot.end >= this.restAfter &&
      quiet(recent, 6, 1) &&
      quiet(this.samples, 24, 2);
    if (fast || cold) {
      // Fast matches renew time, not the anchor: drift needs full evidence.
      this.signature = cold
        ? {
            rms: MEDIAN(this.samples.map((s) => s.rms)),
            magnitude: MEDIAN(this.samples.map((s) => s.gravity)),
            at: slot.end,
          }
        : { ...this.signature, at: slot.end };
      return 'resting';
    }
    return null;
  }
}

module.exports = {
  PhoneRestDetector,
};
