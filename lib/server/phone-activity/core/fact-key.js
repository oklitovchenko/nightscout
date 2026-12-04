'use strict';

/** Equivalent plain facts may have been serialized by different hosts. */
function factKey(fact) {
  return JSON.stringify(fact, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return value;
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

module.exports = {
  factKey,
};
