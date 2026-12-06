'use strict';

/** Assign each requested time interval a label by classified duration. */
function summarize (edges, coverage, slots, movement, breakdown = false) {
  // The history reader emits original slot boundaries, even at a page edge.
  // Clamp each overlap to both the cell and the still-unaccounted time.
  const ordered = slots.slice().sort((a, b) => a.start - b.start ||
    a.end - b.end);
  const bins = [];
  let first = 0;
  for (let i = 1; i < edges.length; i++) {
    const start = edges[i - 1];
    const end = edges[i];
    const lower = coverage ? Math.max(start, coverage.from) : end;
    const upper = coverage ? Math.min(end, coverage.to) : start;
    const duration = end - start;
    const totals = new Map();
    let cursor = lower;
    let observedMs = 0;
    while (first < ordered.length && cursor < upper) {
      const slot = ordered[first];
      if (slot.start >= upper) break;
      const from = Math.max(cursor, slot.start);
      const to = Math.min(upper, slot.end);
      if (from < to) {
        const overlap = to - from;
        const kind = slot.kind ?? 'unknown';
        totals.set(kind, (totals.get(kind) ?? 0) + overlap);
        observedMs += overlap;
        cursor = to;
      }
      // Reuse a slot that spans the next boundary without consuming it twice.
      if (slot.end > upper) break;
      first++;
    }
    const unknownMs = totals.get('unknown') ?? 0;
    const half = duration / 2;
    let kind = null;
    for (const [label, time] of totals) {
      if (time > half && (!breakdown || label !== 'unknown')) kind = label;
    }
    if (movement && !kind &&
        (totals.get('vehicle') ?? 0) + (totals.get('transport') ?? 0) > half) {
      kind = 'transport';
    }
    const resolvedKinds = totals.size - Number(unknownMs > 0);
    if (!breakdown && !kind && resolvedKinds > 1 &&
        observedMs - unknownMs >= half) {
      kind = 'mixed';
    }
    bins.push({
      start, end, kind, missingMs: duration - observedMs, unknownMs,
      ...(breakdown ? {
        kindMs: Object.fromEntries(
          [...totals].filter(([label]) => label !== 'unknown'))
      } : {}),
      ...(movement ? {
        movementMs: {
          low: totals.get('motion_low') ?? 0,
          moderate: totals.get('motion_moderate') ?? 0,
          high: totals.get('motion_high') ?? 0
        }
      } : {})
    });
  }
  return bins;
}

module.exports = summarize;
