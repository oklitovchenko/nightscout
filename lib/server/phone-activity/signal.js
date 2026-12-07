'use strict';

function signalSlot(entry) {
  if (!entry || entry.conflict || entry.slot.quality !== 'complete') return;
  const { start, end, accelerometer } = entry.slot;
  return {
    start, end, measuredAt: accelerometer.lastAt,
    rmsMps2: accelerometer.features.centeredRmsMps2,
    sampleCoverage: accelerometer.coverageRatio
  };
}

function summarizeSignal(edges, coverage, slots) {
  const bins = [];
  let first = 0;
  for (let i = 1; i < edges.length; i++) {
    const start = edges[i - 1];
    const end = edges[i];
    const lower = coverage ? Math.max(start, coverage.from) : end;
    const upper = coverage ? Math.min(end, coverage.to) : start;
    let measuredMs = 0;
    let mean = 0;
    let max = 0;

    while (first < slots.length && lower < upper) {
      const slot = slots[first];
      if (slot.start >= upper) break;
      const overlap = Math.min(upper, slot.end) - Math.max(lower, slot.start);
      if (overlap > 0) {
        measuredMs += overlap;
        // Update the weighted mean without multiplying a measurement by time.
        mean += (slot.rmsMps2 - mean) * (overlap / measuredMs);
        max = Math.max(max, slot.rmsMps2);
      }
      if (slot.end > upper) break;
      first++;
    }

    bins.push({
      start, end, meanRmsMps2: measuredMs ? mean : null,
      maxRmsMps2: measuredMs ? max : null,
      measuredMs, missingMs: end - start - measuredMs
    });
  }
  return bins;
}

module.exports = { signalSlot, summarizeSignal };
