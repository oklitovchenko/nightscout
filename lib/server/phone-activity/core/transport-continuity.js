'use strict';

const NATIVE_TRANSPORT_HOLD_MS = 15_000;

/** Context only, anchored to original evidence rather than derived labels. */
class TransportContinuity {
  at = -Infinity;
  end = -Infinity;
  candidates = [];

  reset() {
    this.at = this.end = -Infinity;
    this.candidates = [];
  }

  evidenceAt(end) {
    return end >= this.at && end - this.at <= NATIVE_TRANSPORT_HOLD_MS
      ? this.at
      : null;
  }

  supportedAt(start, end, fence) {
    return (
      start === this.end && this.at > fence && this.evidenceAt(end) !== null
    );
  }

  corroborates(start, next, fence) {
    return (
      start === this.end &&
      this.candidates.some(
        (prior) =>
          prior.kind === next.kind &&
          prior.at > fence &&
          next.at - prior.at <= NATIVE_TRANSPORT_HOLD_MS,
      )
    );
  }

  advance(slot, candidates, nativeAt, fence, usable) {
    const contiguous = slot.start === this.end && usable;
    const canHold =
      usable && (slot.accelerometer?.coverageRatio ?? 0) >= 0.95;
    const next = usable ? candidates.filter(({ at }) => at > fence) : [];
    this.candidates = next.length
      ? next
      : contiguous
        ? this.candidates.filter(({ at }) => at > fence)
        : [];
    if (!contiguous || !canHold || this.at <= fence) this.at = -Infinity;
    this.end = slot.end;
    if (canHold && nativeAt !== undefined && nativeAt > fence)
      this.at = nativeAt;
    return this.evidenceAt(slot.end);
  }
}

module.exports = {
  NATIVE_TRANSPORT_HOLD_MS,
  TransportContinuity,
};
