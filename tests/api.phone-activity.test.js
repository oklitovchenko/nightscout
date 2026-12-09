'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const request = require('./fixtures/phone-activity-request');
const express = require('express');
const jwt = require('jsonwebtoken');
const createApi = require('../lib/api');
const authorize = require('../lib/authorization');
const createWares = require('../lib/middleware');

const BASE = '/api/v1/phone-activity';
const FROM = 1_740_000_000_000;
const TO = FROM + 20_000;

function fixture (authDefaultRoles = 'denied') {
  const app = express();
  const admin = randomBytes(20).toString('hex');
  const signingKey = randomBytes(32);
  const env = {
    trustProxy: 'false',
    settings: { authDefaultRoles, authFailDelay: 0 },
    enclave: {
      isApiKeySet: () => true,
      isApiKey: value => value === admin,
      signJWT: value => jwt.sign(value, signingKey),
      verifyJWT (value) {
        try {
          return jwt.verify(value, signingKey);
        } catch {
          return null;
        }
      }
    }
  };
  const calls = [];
  const current = { status: 'unavailable', current: null };
  const ctx = {
    language: { translate: message => message },
    store: { collection: () => ({}) },
    bus: { emit: () => {} },
    wares: createWares(env),
    phoneActivity: {
      async current () {
        calls.push(['current']);
        return current;
      },
      async history (from, to) {
        calls.push(['history', from, to]);
        return { from, to, intervals: [] };
      },
      async summary (edges, signal) {
        calls.push(['summary', edges, signal.aborted]);
        return { schemaVersion: 1, coverage: null, bins: [] };
      }
    }
  };
  ctx.authorization = authorize(env, ctx);
  ctx.authorization.storage.roles = [
    { name: 'readable', permissions: ['*:*:read'] },
    { name: 'activity-reader', permissions: ['api:devicestatus:read'] },
    { name: 'entries-reader', permissions: ['api:entries:read'] }
  ];

  function subject (name, role) {
    const digest = randomBytes(20).toString('hex');
    const accessToken = name + '-' + digest.slice(0, 16);
    const accessTokenDigest = createHash('sha1')
      .update(accessToken).digest('hex');
    ctx.authorization.storage.subjects.push({
      name, accessToken, digest, accessTokenDigest, roles: [role]
    });
    return accessToken;
  }

  const token = subject('watch', 'activity-reader');
  const entriesToken = subject('entries', 'entries-reader');
  const bearer = ctx.authorization.authorize(token).token;
  app.use('/api/v1', createApi(env, ctx));
  return { admin, app, bearer, calls, ctx, current, entriesToken, token };
}

describe('Phone activity read API', function () {
  it('protects the current signal using the existing read permission',
    async function () {
      const { app, bearer, ctx, entriesToken } = fixture();
      const path = BASE + '/signal/current';
      const expected = { schemaVersion: 1, unit: 'm/s²', serverTime: TO,
        measuredAt: null, bins: [] };
      ctx.phoneActivity.currentSignal = async signal => {
        assert.equal(signal.aborted, false);
        return expected;
      };
      assert.equal((await request(app, path)).status, 401);
      assert.equal((await request(app, path + '?token=' + entriesToken))
        .status, 401);
      const response = await request(app, path,
        { authorization: 'Bearer ' + bearer });
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'private, no-store');
      assert.deepEqual(JSON.parse(response.body), expected);
    });

  it('protects both signal modes and validates exclusive bounded ranges',
    async function () {
      const { app, bearer, calls, ctx, entriesToken } = fixture();
      const publicDefaults = fixture('readable').app;
      const path = BASE + '/signal?';
      const range = `from=${FROM}&to=${TO}`;
      const edgeQuery = `edges=${FROM}%2C${TO}`;
      const headers = { authorization: 'Bearer ' + bearer };
      ctx.phoneActivity.signal = async (edges, aggregate, signal) => {
        calls.push([edges, aggregate, signal.aborted]);
        return { schemaVersion: 1, unit: 'm/s²' };
      };
      for (const query of [range, edgeQuery]) {
        assert.equal((await request(publicDefaults, path + query)).status,
          401);
        for (const credentials of ['', '&token=' + entriesToken]) {
          const result = await request(app, path + query + credentials);
          assert.equal(result.status, 401);
          assert.equal(result.headers['cache-control'], 'private, no-store');
        }
      }
      for (const query of ['', range + '&' + edgeQuery,
        `from=${FROM}&from=${FROM}&to=${TO}`,
        `from=${FROM}&to=${FROM + 10_800_001}`, `edges=${TO},${FROM}`,
        `edges=${FROM},${FROM + 172_800_001}`, edgeQuery + '&' + edgeQuery,
        'edges=' + Array.from({ length: 194 }, (_, i) => FROM + i).join(',')]) {
        const result = await request(app, path + query, headers);
        assert.equal(result.status, 400);
        assert.equal(result.headers['cache-control'], 'private, no-store');
      }
      assert.deepEqual(calls, []);
      for (const query of [range, edgeQuery]) {
        const result = await request(app, path + query, headers);
        assert.equal(result.status, 200);
        assert.equal(result.headers['cache-control'], 'private, no-store');
        assert.deepEqual(JSON.parse(result.body),
          { schemaVersion: 1, unit: 'm/s²' });
      }
      assert.deepEqual(calls, [[[FROM, TO], false, false],
        [[FROM, TO], true, false]]);
      ctx.phoneActivity.signal = async () => {
        throw new Error('private storage detail');
      };
      const failure = await request(app, path + edgeQuery, headers);
      assert.equal(failure.status, 503);
      assert.equal(failure.headers['cache-control'], 'private, no-store');
      assert.deepEqual(JSON.parse(failure.body), {
        status: 503, message: 'Phone activity unavailable'
      });
      assert.equal((await request(app, path + edgeQuery, headers, 'POST'))
        .status, 404);
    });

  it('requires both scalar flags and existing read permission for breakdown',
    async function () {
      const { app, bearer, ctx } = fixture('readable');
      const headers = { authorization: 'Bearer ' + bearer };
      ctx.phoneActivity.current = async profile => ({ profile });
      ctx.phoneActivity.history = async (from, to, profile) => ({ profile });
      ctx.phoneActivity.summary = async (edges, signal, profile) =>
        ({ profile });
      for (const path of ['/current?x=1', `/history?from=${FROM}&to=${TO}`,
        `/summary?edges=${FROM},${TO}`]) {
        const optIn = BASE + path + '&movement=1&breakdown=1';
        const blocked = await request(app, optIn);
        assert.equal(blocked.status, 401);
        assert.equal(blocked.headers['cache-control'], 'private, no-store');
        for (const [query, profile] of [
          ['&movement=1&breakdown=1', 'breakdown'],
          ['&movement=1&breakdown=1&breakdown=1', 'movement'],
          ['&movement=1&breakdown=0', 'movement'],
          ['&breakdown=1&activeMotion=1', true],
          ['&breakdown=1', false]
        ]) {
          const result = await request(app, BASE + path + query, headers);
          assert.equal(result.status, 200);
          assert.equal(result.headers['cache-control'], 'private, no-store');
          assert.equal(JSON.parse(result.body).profile, profile);
        }
      }
    });

  it('returns the same current result for existing client credentials',
    async function () {
      const { admin, app, bearer, calls, current, token } = fixture();
      const responses = await Promise.all([
        request(app, BASE + `/current?token=${token}`),
        request(app, BASE + '/current.json', {
          authorization: 'Bearer ' + bearer
        }),
        request(app, BASE + '/current', { 'api-secret': admin })
      ]);
      for (const response of responses) {
        assert.equal(response.status, 200);
        assert.equal(response.headers['cache-control'], 'private, no-store');
        assert.deepEqual(JSON.parse(response.body), current);
      }
      assert.deepEqual(calls, [['current'], ['current'], ['current']]);
    });

  it('requires credentials even with anonymous read access elsewhere',
    async function () {
      const { app, calls, token } = fixture('readable');
      for (const query of ['', '?token=missing', '?token[key]=broken',
        `?token=${token}&token=${token}`, '?secret[key]=broken']) {
        const response = await request(app, BASE + '/current' + query);
        assert.equal(response.status, 401);
        assert.equal(response.headers['cache-control'], 'private, no-store');
      }
      assert.deepEqual(calls, []);
    });

  it('requires the existing devicestatus read permission', async function () {
    const { app, calls, entriesToken } = fixture();
    const response = await request(app,
      BASE + `/current?token=${entriesToken}`);
    assert.equal(response.status, 401);
    assert.deepEqual(calls, []);
  });

  it('passes bounded numeric history ranges and rejects invalid input',
    async function () {
      const { app, bearer, calls } = fixture();
      const path = BASE + '/history?';
      const headers = { authorization: 'Bearer ' + bearer };
      for (const query of ['', `from=-1&to=${TO}`, `from=1e9&to=${TO}`,
        `from=${FROM}&to=${FROM}`, `from=${TO}&to=${FROM}`,
        `from=${FROM}&to=${FROM + 10_800_001}`,
        `from=${FROM}&from=${FROM}&to=${TO}`,
        `from=${FROM}&to=9007199254740992`]) {
        const response = await request(app, path + query, headers);
        assert.equal(response.status, 400);
        assert.equal(response.headers['cache-control'], 'private, no-store');
      }
      assert.deepEqual(calls, []);

      const response = await request(app, path + `from=${FROM}&to=${TO}`,
        headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'private, no-store');
      assert.deepEqual(JSON.parse(response.body), {
        from: FROM, to: TO, intervals: []
      });
      assert.deepEqual(calls, [['history', FROM, TO]]);
    });

  it('passes irregular summary edges and keeps the raw history route',
    async function () {
      const { app, bearer, calls, ctx } = fixture();
      const middle = FROM + 7000;
      const result = {
        schemaVersion: 1,
        algorithm: 'iphone-feature-temporal-v2',
        coverage: { from: FROM, to: TO },
        bins: [
          {
            start: FROM, end: middle, kind: 'walk', missingMs: 0, unknownMs: 0
          },
          {
            start: middle, end: TO, kind: null, missingMs: 13000, unknownMs: 0
          }
        ]
      };
      ctx.phoneActivity.summary = async (edges, signal) => {
        calls.push(['summary', edges, signal.aborted]);
        return result;
      };
      const headers = { authorization: 'Bearer ' + bearer };
      const response = await request(app,
        BASE + `/summary?edges=${FROM}%2C${middle}%2C${TO}`, headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'private, no-store');
      assert.deepEqual(JSON.parse(response.body), result);

      const raw = await request(app, BASE + `/history?from=${FROM}&to=${TO}`,
        headers);
      assert.equal(raw.status, 200);
      assert.deepEqual(JSON.parse(raw.body), {
        from: FROM, to: TO, intervals: []
      });
      assert.deepEqual(calls, [
        ['summary', [FROM, middle, TO], false], ['history', FROM, TO]
      ]);
    });

  it('passes only scalar enabled profile flags to the activity service',
    async function () {
      const { app, bearer, ctx } = fixture();
      const headers = { authorization: 'Bearer ' + bearer };
      ctx.phoneActivity.history = async (from, to, activeMotion) =>
        ({ from, to, activeMotion });
      ctx.phoneActivity.summary = async (edges, signal, activeMotion) =>
        ({ edges, activeMotion });
      ctx.phoneActivity.current = async (activeMotion) => ({ activeMotion });
      const paths = [`/history?from=${FROM}&to=${TO}`,
        `/summary?edges=${FROM},${TO}`, '/current?unused=1'];
      for (const path of paths) {
        for (const [query, enabled] of [['', false], ['&activeMotion=1', true],
          ['&activeMotion=1&activeMotion=1', false],
          ['&movement=1&activeMotion=1', 'movement'],
          ['&movement=1&movement=1', false]]) {
          const response = await request(app, BASE + path + query, headers);
          assert.equal(response.status, 200);
          assert.equal(JSON.parse(response.body).activeMotion, enabled);
        }
      }
    });

  it('bounds summary edge count, length and span before invoking the service',
    async function () {
      const { app, bearer, calls } = fixture();
      const path = BASE + '/summary?';
      const headers = { authorization: 'Bearer ' + bearer };
      const excessive = Array.from({ length: 194 }, (_, i) => FROM + i);
      for (const query of ['', `edges=${FROM}`, `edges=${FROM},`,
        `edges=${FROM},${FROM}`, `edges=${TO},${FROM}`, `edges=-1,${TO}`,
        `edges=1e6,${TO}`, `edges=${FROM}.5,${TO}`,
        `edges=${FROM},9007199254740992`,
        `edges=${FROM},${FROM + 172_800_001}`,
        `edges=${FROM},${TO}&edges=${FROM},${TO}`, `edges[]=1&edges[]=2`,
        `edges=${'9'.repeat(4000)}`, `edges=${excessive.join(',')}`]) {
        const response = await request(app, path + query, headers);
        assert.equal(response.status, 400);
        assert.equal(response.headers['cache-control'], 'private, no-store');
      }
      assert.deepEqual(calls, []);

      const maximum = Array.from({ length: 193 }, (_, i) => FROM + i * 900000);
      const response = await request(app, path + 'edges=' + maximum.join(','),
        headers);
      assert.equal(response.status, 200);
      assert.deepEqual(calls, [['summary', maximum, false]]);
    });

  it('never invokes summary before authenticating and checking read access',
    async function () {
      const { app, calls, entriesToken } = fixture();
      const url = BASE + `/summary?edges=${FROM},${TO}`;
      for (const path of [url, url + `&token=${entriesToken}`]) {
        const response = await request(app, path);
        assert.equal(response.status, 401);
        assert.equal(response.headers['cache-control'], 'private, no-store');
      }
      assert.deepEqual(calls, []);
    });

  it('aborts summary and signal when the connection closes before a response',
    async function () {
      const { app, bearer, ctx } = fixture();
      const headers = { authorization: 'Bearer ' + bearer };
      for (const route of ['summary', 'signal']) {
        let disconnect, response, activeSignal;
        ctx.phoneActivity[route] = (...args) => {
          activeSignal = args[route === 'summary' ? 1 : 2];
          return new Promise(resolve => {
            activeSignal.addEventListener('abort',
              () => resolve({ bins: [] }), { once: true });
            disconnect();
          });
        };
        const result = await request(app, BASE + `/${route}?edges=${FROM},${TO}`,
          headers, 'GET', (res, socket) => {
            response = res;
            disconnect = () => socket.destroy();
          });
        assert.equal(result.closed, true);
        assert.equal(activeSignal.aborted, true);
        assert.equal(response.headersSent, false);
      }
    });

  it('sanitizes summary failures and rejects writes', async function () {
    const { app, bearer, calls, ctx } = fixture();
    ctx.phoneActivity.summary = async () => {
      throw new Error('synthetic private storage detail');
    };
    const headers = { authorization: 'Bearer ' + bearer };
    const url = BASE + `/summary?edges=${FROM},${TO}`;
    const response = await request(app, url, headers);
    assert.equal(response.status, 503);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    assert.deepEqual(JSON.parse(response.body), {
      status: 503, message: 'Phone activity unavailable'
    });
    const write = await request(app, url, headers, 'POST');
    assert.equal(write.status, 404);
    assert.deepEqual(calls, []);
  });

  it('reports a sanitized service failure and exposes no write methods',
    async function () {
      const { app, bearer, calls, ctx } = fixture();
      ctx.phoneActivity.current = async () => {
        throw new Error('synthetic private storage detail');
      };
      const headers = { authorization: 'Bearer ' + bearer };
      const response = await request(app, BASE + '/current', headers);
      assert.equal(response.status, 503);
      assert.equal(response.headers['cache-control'], 'private, no-store');
      assert.deepEqual(JSON.parse(response.body), {
        status: 503, message: 'Phone activity unavailable'
      });
      const write = await request(app, BASE + '/current', headers, 'POST');
      assert.equal(write.status, 404);
      assert.deepEqual(calls, []);
    });
});
