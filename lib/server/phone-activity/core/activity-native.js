'use strict';

const NATIVE_LIKELIHOOD = 70;
function strongCandidates(observation) {
  return observation.candidates.filter(
    (candidate) =>
      observation.source === 'transition' ||
      (candidate.score !== undefined && candidate.score >= NATIVE_LIKELIHOOD),
  );
}

const GAIT = ['walk', 'run', 'on_foot'];
const TRAVEL = ['vehicle', 'bicycle'];

function nativeTravelCandidates(effective, observations) {
  const candidates = [];
  const enters = observations.filter((n) => n.transition === 'enter');
  const opposingAt = latestNativeAt(observations, [...GAIT, 'unknown']);
  for (const kind of TRAVEL) {
    const at = latestNativeAt(effective, [kind]);
    if (at === -Infinity) continue;
    const enteredAt = latestNativeAt(enters, [kind]);
    const exitAt = latestNativeAt(observations, [kind], true);
    candidates.push({
      kind,
      at,
      entered: enteredAt > Math.max(opposingAt, exitAt),
    });
  }
  return candidates.sort((a, b) => b.at - a.at);
}

/** Keep other candidates in the same native update available to baseline. */
function withoutTravelUpdates(observations) {
  return observations.map((observation) =>
    observation.source === 'update'
      ? {
          ...observation,
          candidates: observation.candidates.filter(
            ({ kind }) => kind !== 'vehicle' && kind !== 'bicycle',
          ),
        }
      : observation,
  );
}

/** Reduce transitions chronologically; an EXIT clears only its own kind. */
function effectiveNative(observations) {
  const groups = new Map();
  for (const n of observations) {
    if (!strongCandidates(n).some((c) => c.kind !== 'tilting')) continue;
    groups.set(n.measuredAt, [...(groups.get(n.measuredAt) ?? []), n]);
  }
  const active = new Map();
  let unresolved = [];
  for (const [, group] of [...groups].sort((a, b) => a[0] - b[0])) {
    const exited = new Set(
      group
        .filter((n) => n.transition === 'exit')
        .flatMap((n) => strongCandidates(n).map((c) => c.kind)),
    );
    const positive = group
      .filter((n) => n.transition !== 'exit')
      .flatMap((n) =>
        strongCandidates(n)
          .filter((c) => c.kind !== 'tilting' && !exited.has(c.kind))
          .map((c) => ({ ...n, candidates: [c] })),
      );
    const kinds = new Set(
      positive.flatMap((n) => n.candidates.map((c) => c.kind)),
    );
    const conflict =
      kinds.has('unknown') ||
      (GAIT.some((k) => kinds.has(k)) &&
        (TRAVEL.some((k) => kinds.has(k)) || kinds.has('still'))) ||
      (kinds.has('walk') && kinds.has('run')) ||
      group.some(
        (n) =>
          n.transition === 'enter' &&
          strongCandidates(n).some((c) => exited.has(c.kind)),
      );
    if (conflict) {
      active.clear();
      unresolved = group;
      continue;
    }
    for (const kind of exited) active.delete(kind);
    const hasGait = GAIT.some((kind) => kinds.has(kind));
    const hasTravel = TRAVEL.some((kind) => kinds.has(kind));
    const departing = hasGait
      ? [...GAIT, ...TRAVEL, 'still']
      : hasTravel || kinds.has('still')
        ? GAIT
        : [];
    for (const kind of departing) active.delete(kind);
    for (const n of positive) {
      const kind = n.candidates[0].kind;
      // ON_FOOT is a parent class, not a contradiction of walk/run.
      if (kind === 'on_foot' && (kinds.has('walk') || kinds.has('run')))
        continue;
      active.set(kind, n);
    }
    unresolved = active.size ? [] : group;
  }
  return active.size ? [...active.values()] : unresolved;
}

function latestNativeAt(observations, kinds, exit = false) {
  return Math.max(
    -Infinity,
    ...observations
      .filter(
        (n) =>
          (exit ? n.transition === 'exit' : n.transition !== 'exit') &&
          strongCandidates(n).some((c) => kinds.includes(c.kind)),
      )
      .map((n) => n.measuredAt),
  );
}

module.exports = {
  NATIVE_LIKELIHOOD,
  strongCandidates,
  nativeTravelCandidates,
  withoutTravelUpdates,
  effectiveNative,
  latestNativeAt,
};
