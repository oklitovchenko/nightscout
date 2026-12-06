'use strict';

const {
  GPS_EVIDENCE_MAX_AGE_MS,
  isMotionEvidenceFix,
} = require('./motion-facts');

/** Uncalibrated land-travel heuristics, never a probability or vehicle type. */
const MOTION_POLICY = {
  horizonsMs: [90_000, 180_000, 600_000],
  freshMs: GPS_EVIDENCE_MAX_AGE_MS,
  travelMps: 7,
  slowMps: 2.5,
  uncertaintyFactor: 2,
  minimumSpanMs: 40_000,
  maximumPositionMps: 100,
  minimumTrendFit: 0.8,
  recentMotionMps: 3,
};

const positioned = (p) =>
  Number.isFinite(p.latitude) &&
  Math.abs(p.latitude) <= 90 &&
  Number.isFinite(p.longitude) &&
  Math.abs(p.longitude) <= 180;

const sameFact = (a, b) =>
  a.device === b.device &&
  a.measuredAt === b.measuredAt &&
  a.accuracyM === b.accuracyM &&
  a.speedMps === b.speedMps &&
  a.latitude === b.latitude &&
  a.longitude === b.longitude &&
  a.courseDeg === b.courseDeg;

/** Great-circle distance handles antimeridian and curved-road samples. */
function distance(a, b) {
  const rad = Math.PI / 180;
  const lat = (b.latitude - a.latitude) * rad;
  const lon = (b.longitude - a.longitude) * rad;
  const h =
    Math.sin(lat / 2) ** 2 +
    Math.cos(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.sin(lon / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

/** First observation at or after time; excludes equal-time/future evidence. */
function lowerBound(points, at) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const middle = (lo + hi) >>> 1;
    if (points[middle].measuredAt < at) lo = middle + 1;
    else hi = middle;
  }
  return lo;
}

/** One sorted index per immutable batch, instead of sorting for every slot. */
class MotionEvidenceIndex {
  speeds;
  fastSpeeds;
  positions;
  high;

  constructor(facts) {
    const groups = new Map();
    const conflicts = new Set();
    for (const fact of facts) {
      if (!isMotionEvidenceFix(fact)) continue;
      const old = groups.get(fact.measuredAt);
      if (old && !sameFact(old, fact)) conflicts.add(fact.measuredAt);
      groups.set(fact.measuredAt, fact);
    }
    const points = [...groups.values()]
      .filter((p) => !conflicts.has(p.measuredAt))
      .sort((a, b) => a.measuredAt - b.measuredAt);
    this.speeds = points.filter(
      (p) => Number.isFinite(p.speedMps) && p.speedMps >= 0,
    );
    this.fastSpeeds = this.speeds.filter(
      (p) => p.speedMps >= MOTION_POLICY.travelMps,
    );
    let origin;
    this.positions = points.filter(positioned).map((p) => {
      const lat = (p.latitude * Math.PI) / 180;
      const lon = (p.longitude * Math.PI) / 180;
      const xyz = [
        Math.cos(lat) * Math.cos(lon),
        Math.cos(lat) * Math.sin(lon),
        Math.sin(lat),
      ].map((v) => v * 6_371_000);
      origin ??= xyz;
      return {
        ...p,
        vector: xyz.map((v, i) => v - origin[i]),
        weight: 1 / Math.max(10, p.accuracyM) ** 2,
      };
    });
    const prefix = [0];
    for (const point of this.speeds)
      prefix.push(
        prefix.at(-1) + (point.speedMps >= MOTION_POLICY.travelMps ? 1 : 0),
      );
    this.high = prefix;
  }

  at(end) {
    const speedEnd = lowerBound(this.speeds, end);
    const positionEnd = lowerBound(this.positions, end);
    const last = this.speeds[speedEnd - 1];
    const before = this.speeds[speedEnd - 2];
    if (
      last &&
      before &&
      end - last.measuredAt <= MOTION_POLICY.freshMs &&
      last.speedMps <= MOTION_POLICY.slowMps &&
      before.speedMps <= MOTION_POLICY.slowMps &&
      last.measuredAt - before.measuredAt >= 10_000 &&
      last.measuredAt - before.measuredAt <= 60_000
    )
      return null;
    if (this.spatiallySlow(positionEnd, end)) return null;
    const fastEnd = lowerBound(this.fastSpeeds, end);
    const latestFast = this.fastSpeeds[fastEnd - 1];
    const previousFast = this.fastSpeeds[fastEnd - 2];
    for (const horizon of MOTION_POLICY.horizonsMs) {
      const from = lowerBound(this.speeds, end - horizon);
      const count = speedEnd - from;
      const fast = this.high[speedEnd] - this.high[from];
      const first = this.speeds[from];
      const pair =
        latestFast &&
        previousFast &&
        latestFast.accuracyM <= 25 &&
        previousFast.accuracyM <= 25 &&
        latestFast.measuredAt - previousFast.measuredAt >= 10_000 &&
        latestFast.measuredAt - previousFast.measuredAt <= 45_000;
      if (
        latestFast &&
        first &&
        end - latestFast.measuredAt <= MOTION_POLICY.freshMs &&
        (pair ||
          (count >= 3 &&
            fast * 3 >= count * 2 &&
            latestFast.measuredAt - first.measuredAt >=
              MOTION_POLICY.minimumSpanMs))
      )
        return latestFast.measuredAt;
      const trajectory = this.trajectory(positionEnd, end, horizon);
      if (trajectory !== null) return trajectory;
    }
    return null;
  }

  spatiallySlow(to, end) {
    const from = lowerBound(this.positions, end - 90_000);
    const last = this.positions[to - 1],
      first = this.positions[from];
    if (
      !last ||
      !first ||
      to - from < 3 ||
      end - last.measuredAt > MOTION_POLICY.freshMs ||
      last.measuredAt - first.measuredAt < MOTION_POLICY.minimumSpanMs
    )
      return false;
    let upper = 0;
    for (let i = from; i < to; i++) {
      const point = this.positions[i];
      upper = Math.max(
        upper,
        distance(point, last) +
          MOTION_POLICY.uncertaintyFactor *
            (Math.max(10, point.accuracyM) + Math.max(10, last.accuracyM)),
      );
    }
    return (
      upper / ((last.measuredAt - first.measuredAt) / 1000) <=
      MOTION_POLICY.slowMps
    );
  }

  /** A stop stays visible to an older verdict after a new fix arrives. */
  recentStopAt(positionEnd, end, since = end - MOTION_POLICY.horizonsMs[0]) {
    let stoppedAt = -Infinity;
    for (let i = lowerBound(this.speeds, end) - 1; i >= 1; i--) {
      const speed = this.speeds[i];
      const prior = this.speeds[i - 1];
      if (speed.measuredAt < since) break;
      const span = speed.measuredAt - prior.measuredAt;
      if (span >= 10_000 && span <= 60_000 &&
          speed.accuracyM <= 25 && prior.accuracyM <= 25 &&
          speed.speedMps <= MOTION_POLICY.slowMps &&
          prior.speedMps <= MOTION_POLICY.slowMps) {
        stoppedAt = speed.measuredAt;
        break;
      }
    }
    for (let i = positionEnd - 1; i >= 2; i--) {
      const at = this.positions[i].measuredAt;
      if (at < since || at <= stoppedAt) break;
      if (this.spatiallySlow(i + 1, at + 1)) return at;
    }
    return stoppedAt;
  }

  /** Weaker movement evidence is used only with corroborated vehicle votes. */
  vehicleContext(end, stopSince) {
    const positionEnd = lowerBound(this.positions, end);
    const latest = this.positions[positionEnd - 1];
    const stoppedAt = this.recentStopAt(positionEnd, end, stopSince);
    if (!latest || stoppedAt >= latest.measuredAt || latest.accuracyM > 80 ||
        end - latest.measuredAt > MOTION_POLICY.freshMs) {
      return { stoppedAt, movingAt: -Infinity };
    }
    if (latest.accuracyM <= 25 && latest.speedMps >= MOTION_POLICY.travelMps) {
      return { stoppedAt, movingAt: latest.measuredAt };
    }
    // Use a conservative displacement bound that cannot be supplied by
    // position repeats, stale fixes or the reported speed of a coarse fix.
    for (let i = positionEnd - 2; i >= 0; i--) {
      const earlier = this.positions[i];
      const seconds = (latest.measuredAt - earlier.measuredAt) / 1000;
      if (seconds > 60 || earlier.measuredAt <= stoppedAt) break;
      if (seconds < 15 || earlier.accuracyM > 80) continue;
      const error = MOTION_POLICY.uncertaintyFactor *
        (Math.max(10, latest.accuracyM) + Math.max(10, earlier.accuracyM));
      const meters = distance(earlier, latest);
      if (meters / seconds <= MOTION_POLICY.maximumPositionMps &&
          (meters - error) / seconds >= MOTION_POLICY.recentMotionMps) {
        return { stoppedAt, movingAt: latest.measuredAt };
      }
    }
    return { stoppedAt, movingAt: -Infinity };
  }

  cyclingAt(end, after) {
    const index = lowerBound(this.speeds, end);
    const latest = this.speeds[index - 1];
    const since = Math.max(after, end - 45_000);
    const plausible = (fix) => fix && fix.measuredAt > since &&
      fix.accuracyM <= 25 && fix.speedMps >= 2 && fix.speedMps <= 14;
    if (!plausible(latest)) return -Infinity;
    for (let i = index - 2; i >= 0 && plausible(this.speeds[i]); i--) {
      if (latest.measuredAt - this.speeds[i].measuredAt >= 8000) {
        return latest.measuredAt;
      }
    }
    return -Infinity;
  }

  fit(from, to) {
    const first = this.positions[from],
      last = this.positions[to - 1];
    if (
      !first ||
      !last ||
      to - from < 4 ||
      last.measuredAt - first.measuredAt < MOTION_POLICY.minimumSpanMs
    )
      return null;
    let weight = 0,
      time = 0,
      time2 = 0,
      square = 0,
      error = 0;
    let largest = 0,
      second = 0;
    for (let i = from; i < to; i++) {
      const w = this.positions[i].weight;
      if (w >= largest) {
        second = largest;
        largest = w;
      } else second = Math.max(second, w);
    }
    // One claimed-precise fix cannot dominate independent corroboration.
    const cap = second * 4;
    const sums = [0, 0, 0],
      products = [0, 0, 0];
    for (let i = from; i < to; i++) {
      const p = this.positions[i],
        w = Math.min(p.weight, cap);
      const t = (p.measuredAt - first.measuredAt) / 1000;
      weight += w;
      time += w * t;
      time2 += w * t * t;
      error += w * Math.max(10, p.accuracyM);
      for (let axis = 0; axis < 3; axis++) {
        const v = p.vector[axis];
        sums[axis] += w * v;
        products[axis] += w * t * v;
        square += w * v * v;
      }
    }
    const evaluate = (skip) => {
      const w = skip ? Math.min(skip.weight, cap) : 0;
      const t = skip ? (skip.measuredAt - first.measuredAt) / 1000 : 0;
      const totalWeight = weight - w;
      const totalTime = time - w * t;
      const variance =
        time2 - w * t * t - (totalTime * totalTime) / totalWeight;
      let total = square,
        covariance = 0,
        norm = 0;
      for (let axis = 0; axis < 3; axis++) {
        const v = skip?.vector[axis] ?? 0;
        const sum = sums[axis] - w * v;
        const product = products[axis] - w * t * v;
        total -= w * v * v;
        norm += sum * sum;
        covariance += (product - (totalTime * sum) / totalWeight) ** 2;
      }
      total -= norm / totalWeight;
      if (!(variance > 0) || !(total > 0)) return null;
      const start = skip === first ? this.positions[from + 1] : first;
      const finish = skip === last ? this.positions[to - 2] : last;
      const span = (finish.measuredAt - start.measuredAt) / 1000;
      if (span < MOTION_POLICY.minimumSpanMs / 1000) return null;
      const speed = Math.sqrt(covariance) / variance;
      const accuracy =
        (error - w * Math.max(10, skip?.accuracyM ?? 10)) / totalWeight;
      return {
        speed,
        r2: Math.min(1, covariance / variance / total),
        lower: speed - (4 * accuracy) / span,
        maxSpeed: speed,
      };
    };
    const result = evaluate();
    if (!result) return null;
    // No individual observation may be the sole cause of inferred travel.
    // Subtracting moments keeps every leave-one-out check O(1).
    for (let i = from; i < to; i++) {
      const independent = evaluate(this.positions[i]);
      if (!independent) return null;
      result.speed = Math.min(result.speed, independent.speed);
      result.maxSpeed = Math.max(result.maxSpeed, independent.speed);
      result.r2 = Math.min(result.r2, independent.r2);
      result.lower = Math.min(result.lower, independent.lower);
    }
    return result;
  }

  trajectory(to, end, horizon) {
    const recentFrom = lowerBound(this.positions, end - 90_000);
    const accuracies = this.positions
      .slice(recentFrom, to)
      .map((p) => p.accuracyM)
      .sort((a, b) => a - b);
    const median = accuracies[Math.floor(accuracies.length / 2)];
    if (median === undefined) return null;
    for (let i = to - 1; i >= recentFrom; i--) {
      const endpoint = this.positions[i];
      if (end - endpoint.measuredAt > MOTION_POLICY.freshMs) break;
      // Skip only poor endpoints, never rewind over credible contrary data.
      if (endpoint.accuracyM > Math.max(10, median) * 4) continue;
      const fitFrom = lowerBound(
        this.positions,
        endpoint.measuredAt - 90_000,
      );
      const recent = this.fit(fitFrom, i + 1);
      if (
        !recent ||
        recent.r2 < MOTION_POLICY.minimumTrendFit ||
        recent.speed < MOTION_POLICY.recentMotionMps
      )
        return null;
      const from = lowerBound(this.positions, endpoint.measuredAt - horizon);
      const trend = this.fit(from, i + 1);
      if (!trend) return null;
      if (
        trend.r2 >= MOTION_POLICY.minimumTrendFit &&
        trend.maxSpeed <= MOTION_POLICY.maximumPositionMps &&
        trend.lower >= MOTION_POLICY.travelMps
      )
        return endpoint.measuredAt;
      return null;
    }
    return null;
  }
}

module.exports = {
  MOTION_POLICY,
  MotionEvidenceIndex,
};
