'use strict';

const { Router } = require('express');

const MAX_RANGE_MS = 3 * 60 * 60 * 1000;
const READ_PERMISSION = 'api:devicestatus:read';

function epochMilliseconds (value) {
  if (typeof value !== 'string' || !/^[0-9]{1,16}$/.test(value)) return NaN;
  const timestamp = Number(value);
  return Number.isSafeInteger(timestamp) ? timestamp : NaN;
}

function unavailable (res) {
  res.status(503).json({ status: 503, message: 'Phone activity unavailable' });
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
      res.json(await ctx.phoneActivity.current());
    } catch {
      unavailable(res);
    }
  });

  api.get('/history', async function history (req, res) {
    const from = epochMilliseconds(req.query.from);
    const to = epochMilliseconds(req.query.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from ||
        to - from > MAX_RANGE_MS) {
      return res.status(400).json({
        status: 400,
        message: 'Specify from and to in epoch milliseconds, up to 3 hours'
      });
    }

    try {
      res.json(await ctx.phoneActivity.history(from, to));
    } catch {
      unavailable(res);
    }
  });

  return api;
};
