'use strict';

const { notDeleted } = require('../soft-deleted');

const HISTORY_MS = 3 * 60 * 60 * 1000;
const HISTORY_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const GPS_LOOKBACK_MS = 10 * 60 * 1000;
const MAX_ROWS = 1400;
const MAX_REPORT_BYTES = 64 * 1024;
const MAX_QUERY_MS = 2500;

const boundedReport = { $expr: { $lte: [
  { $bsonSize: '$$ROOT' }, MAX_REPORT_BYTES
] } };

/** Refresh presence and revisions first, then read only changed payloads. */
function createReader(collection) {
  let retained = new Map();

  return async function read(now, from = now - HISTORY_MS, to = now) {
    const store = collection();
    const filter = {
      ...notDeleted(),
      date: { $gte: from - GPS_LOOKBACK_MS, $lte: to },
      device: /^aaps-(activity|location):\/\//,
      $or: [
        { 'aapsActivity.schemaVersion': 4 },
        { 'aapsLocation.schemaVersion': 2 }
      ]
    };
    const metadata = await store.find(filter, {
      projection: { srvModified: 1 }, maxTimeMS: MAX_QUERY_MS
    }).limit(MAX_ROWS + 1).toArray();
    if (metadata.length > MAX_ROWS) throw new Error('Phone activity row limit');

    const next = new Map();
    const changed = [];
    for (const row of metadata) {
      const id = storageKey(row);
      const known = retained.get(id);
      if (known && Number.isSafeInteger(row.srvModified) &&
          known.srvModified === row.srvModified) {
        next.set(id, known);
      } else {
        changed.push(row._id);
      }
    }
    if (!changed.length && next.size === retained.size) return null;

    if (changed.length) {
      const rows = await store.find({
        ...filter, ...boundedReport, _id: { $in: changed }
      }, { projection: {
        date: 1, device: 1, srvModified: 1, srvCreated: 1,
        aapsActivity: 1, aapsLocation: 1
      }, maxTimeMS: MAX_QUERY_MS }).limit(changed.length).toArray();
      for (const row of rows) next.set(storageKey(row), row);
    }
    retained = next;
    return [...retained.values()];
  };
}

function storageKey(row) {
  return `${typeof row._id}:${row._id}`;
}

async function readDisabled(collection, now, stream, version) {
  const field = stream === 'activity' ? 'aapsActivity' : 'aapsLocation';
  return collection.find({
    ...notDeleted(),
    ...boundedReport,
    date: { $gte: now - HISTORY_LOOKBACK_MS - GPS_LOOKBACK_MS, $lte: now },
    device: stream === 'activity'
      ? /^aaps-activity:\/\// : /^aaps-location:\/\//,
    [`${field}.schemaVersion`]: version,
    [`${field}.status`]: 'disabled'
  }, { projection: { device: 1, [field]: 1 }, maxTimeMS: MAX_QUERY_MS })
    .sort({ date: -1 }).limit(8).toArray();
}

module.exports = {
  createReader, readDisabled, HISTORY_MS, HISTORY_LOOKBACK_MS, GPS_LOOKBACK_MS
};
