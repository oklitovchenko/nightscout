'use strict';

const { Router } = require('express');

const MAX_RANGE_MS = 3 * 60 * 60 * 1000;
const MAX_SUMMARY_RANGE_MS = 48 * 60 * 60 * 1000;
const MAX_SUMMARY_EDGES = 193;
const MAX_EDGES_LENGTH = MAX_SUMMARY_EDGES * 17 - 1;
const READ_PERMISSION = 'api:devicestatus:read';

function epochMilliseconds (value) {
  if (typeof value !== 'string' || !/^[0-9]{1,16}$/.test(value)) return NaN;
  const timestamp = Number(value);
  return Number.isSafeInteger(timestamp) ? timestamp : NaN;
}

function summaryEdges (value) {
  if (typeof value !== 'string' || value.length > MAX_EDGES_LENGTH) {
    return null;
  }
  const edges = value.split(',').map(epochMilliseconds);
  if (edges.length < 2 || edges.length > MAX_SUMMARY_EDGES ||
      edges.at(-1) - edges[0] > MAX_SUMMARY_RANGE_MS ||
      edges.some((edge, i) => !Number.isFinite(edge) ||
        (i > 0 && edge <= edges[i - 1]))) return null;
  return edges;
}

function historyRange (query) {
  const from = epochMilliseconds(query.from);
  const to = epochMilliseconds(query.to);
  return Number.isFinite(from) && Number.isFinite(to) && to > from &&
    to - from <= MAX_RANGE_MS ? [from, to] : null;
}

function unavailable (res) {
  res.status(503).json({ status: 503, message: 'Phone activity unavailable' });
}

async function sendAbortable (res, load) {
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once('close', onClose);
  try {
    const result = await load(controller.signal);
    if (!controller.signal.aborted && !res.destroyed) res.json(result);
  } catch {
    if (!controller.signal.aborted && !res.destroyed) unavailable(res);
  } finally {
    res.removeListener('close', onClose);
  }
}

function profile (query) {
  if (query.movement === '1') {
    return query.breakdown === '1' ? 'breakdown' : 'movement';
  }
  return query.activeMotion === '1';
}

module.exports = function createPhoneActivityRouter (ctx) {
  const api = Router();

  api.use(function authenticate (req, res, next) {
    res.set('Cache-Control', 'private, no-store');

    function unauthorized () {
      res.status(401).json({ status: 401, message: 'Unauthorized' });
    }

    // Reject structured credentials before the shared resolver sees them.
    const { token, secret } = req.query;
    if ((token !== undefined && typeof token !== 'string') ||
        (secret !== undefined && typeof secret !== 'string')) {
      return unauthorized();
    }

    ctx.authorization.resolveWithRequest(req, function resolved (err, auth) {
      // Unknown query tokens can resolve to anonymous default permissions.
      if (err || !auth || auth.defaults ||
          !ctx.authorization.checkMultiple(READ_PERMISSION, auth.shiros)) {
        return unauthorized();
      }
      next();
    });
  });

  api.get('/current', async function current (req, res) {
    try {
      res.json(await ctx.phoneActivity.current(profile(req.query)));
    } catch {
      unavailable(res);
    }
  });

  api.get('/history', async function history (req, res) {
    const range = historyRange(req.query);
    if (!range) {
      return res.status(400).json({
        status: 400,
        message: 'Specify from and to in epoch milliseconds, up to 3 hours'
      });
    }

    try {
      res.json(await ctx.phoneActivity.history(...range, profile(req.query)));
    } catch {
      unavailable(res);
    }
  });

  api.get('/signal', async function signal (req, res) {
    if (res.destroyed) return;
    const { from, to, edges } = req.query;
    const range = edges === undefined ? historyRange(req.query) :
      from === undefined && to === undefined ? summaryEdges(edges) : null;
    if (!range) {
      return res.status(400).json({
        status: 400,
        message: 'Specify from and to up to 3 hours, or 2 to 193 increasing ' +
          'edges up to 48 hours, in epoch milliseconds'
      });
    }

    return sendAbortable(res, abortSignal =>
      ctx.phoneActivity.signal(range, edges !== undefined, abortSignal));
  });

  api.get('/signal/current', function currentSignal (req, res) {
    if (res.destroyed) return;
    return sendAbortable(res, abortSignal =>
      ctx.phoneActivity.currentSignal(abortSignal));
  });

  api.get('/summary', async function summary (req, res) {
    if (res.destroyed) return;
    const edges = summaryEdges(req.query.edges);
    if (!edges) {
      return res.status(400).json({
        status: 400,
        message: 'Specify 2 to 193 increasing edges in epoch milliseconds, ' +
          'up to 48 hours'
      });
    }

    return sendAbortable(res, signal =>
      ctx.phoneActivity.summary(edges, signal, profile(req.query)));
  });

  return api;
};
