'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const express = require('express');
const jwt = require('jsonwebtoken');
const createApi = require('../lib/api');
const authorize = require('../lib/authorization');
const createWares = require('../lib/middleware');

const BASE = '/api/v1/phone-activity';
const FROM = 1_740_000_000_000;
const TO = FROM + 20_000;

// Exercise the Express stack and HTTP response without a local listener.
function request (app, url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({
      read () {},
      write (chunk, encoding, done) {
        chunks.push(chunk);
        done();
      }
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 0;
    req.push(null);

    const res = new ServerResponse(req);
    res.assignSocket(socket);
    res.on('error', reject);
    res.on('finish', () => {
      socket.destroy();
      const response = Buffer.concat(chunks).toString('utf8');
      const body = response.slice(response.indexOf('\r\n\r\n') + 4);
      resolve({ status: res.statusCode, headers: res.getHeaders(), body });
    });
    app(req, res);
  });
}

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
