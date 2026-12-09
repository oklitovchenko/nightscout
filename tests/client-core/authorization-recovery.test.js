'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const jwt = require('jsonwebtoken');
const acorn = require('acorn');
const { createRequire } = require('module');

const filename = path.resolve(__dirname, '../../lib/client/authorization.js');
const source = fs.readFileSync(filename, 'utf8');

describe('browser authorization recovery', function () {
  let auth, client, requests, timers, prompts, loaded;

  function socket () {
    return {
      connected: true, handlers: {}, sent: [], connections: 0,
      on(event, handler) {
        assert.ok(!this.handlers[event], 'duplicate socket handler');
        this.handlers[event] = handler;
      },
      emit(event, data, reply) { this.sent.push({ event, data, reply }); },
      disconnect() { this.connected = false; },
      connect() { this.connections++; }
    };
  }

  function grant (key, groups) {
    return {
      token: jwt.sign({ sub: 'synthetic-client' }, key, { expiresIn: '8h' }),
      permissionGroups: groups || [['api:entries:read']],
      iat: client.now / 1000, exp: client.now / 1000 + 28800
    };
  }

  function respond (key, groups) {
    const authorized = grant(key || 'replacement-test-key', groups);
    requests[requests.length - 1].options.success(authorized);
    return authorized;
  }

  function reply (socket, response) {
    socket.sent[socket.sent.length - 1].reply(response);
  }

  beforeEach(function () {
    requests = []; timers = []; prompts = 0; loaded = 0;
    const exports = {};
    vm.runInNewContext(source, {
      module: exports, require: createRequire(filename), Date,
      console: { log() {} },
      setTimeout(fn, delay) {
        timers.push({ fn, delay }); return timers.length;
      }
    }, { filename });
    auth = exports.exports;
    client = {
      now: Date.now(), settings: {},
      browserUtils: { queryParms: () => ({ token: 'synthetic-access-token' }) },
      socket: socket(), alarmSocket: socket(),
      hashauth: {
        hash: () => null, isAuthenticated: () => false,
        requestAuthentication() { prompts++; }, updateSocketAuth() {}
      },
      crashed() { assert.fail('unexpected crash notification'); }
    };
    auth.set(client, grant('old-test-key'));
    client.recovery = auth.connectSockets(client, {
      ajax(url, options) { requests.push({ url, options }); }
    }, () => { loaded++; }, 24);
  });

  it('replaces a JWT rejected by a new signing key for both sockets', () => {
    const old = client.authorized.token;
    assert.throws(() => jwt.verify(old, 'replacement-test-key'));
    client.socket.handlers.connect();
    client.alarmSocket.handlers.connect();
    assert.equal(requests.length, 1);
    const fresh = respond();
    assert.ok(jwt.verify(fresh.token, 'replacement-test-key'));
    assert.equal(client.socket.sent.length, 1);
    assert.equal(client.alarmSocket.sent.length, 1);
    assert.equal(client.socket.sent[0].data.token, fresh.token);
    assert.equal(client.alarmSocket.sent[0].data.jwtToken, fresh.token);
    assert.equal(client.socket.sent[0].data.history, 24);
    assert.equal(client.socket.sent[0].data.browserStatusOnly, true);
    assert.equal(client.alarmSocket.sent[0].data.browserStatusOnly, undefined);
    reply(client.socket, { read: true });
    reply(client.alarmSocket, { success: true, read: true });
    assert.equal(loaded, 1);
    assert.equal(prompts, 0);
    assert.ok(client.authorized.check('api:entries:read'));
    assert.ok(!client.authorized.check('api:treatments:create'));
  });

  it('retries transient failures with a capped, single retry timer', () => {
    client.socket.handlers.connect();
    [0, 502, 503, 408, 429, 500, 503].forEach((status, i) => {
      requests[i].options.error({ status });
      client.socket.handlers.connect();
      client.alarmSocket.handlers.connect();
      client.recovery.renew();
      assert.equal(requests.length, i + 1);
      assert.equal(timers[i].delay, Math.min(1000 * 2 ** i, 30000));
      timers[i].fn();
    });
    respond();
    assert.equal(prompts, 0);
    assert.equal(client.socket.sent.length, 1);
    assert.equal(requests[0].options.timeout, 15000);
    assert.strictEqual(requests[0].options.cache, false);
  });

  [401, 403].forEach(status => {
    it('keeps HTTP ' + status + ' explicit without repeated prompts', () => {
      client.socket.handlers.connect();
      requests[0].options.error({ status });
      client.alarmSocket.handlers.connect();
      client.recovery.renew();
      assert.equal(requests.length, 1);
      assert.equal(prompts, 1);
      assert.equal(timers.length, 0);
      assert.equal(client.socket.sent.length, 0);
    });
  });

  it('stops renewing a fresh JWT without the required permissions', () => {
    client.requiredPermission = 'api:treatments:create';
    client.socket.handlers.connect();
    respond();
    reply(client.socket, { read: true });
    reply(client.alarmSocket, { success: false, read: false });
    assert.equal(prompts, 1);
    assert.equal(requests.length, 1);
    assert.equal(loaded, 0);
  });

  it('preserves permission checks when renewing expired JWTs', () => {
    client.authorized.exp = client.now / 1000 - 1;
    client.recovery.renew();
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.endsWith('synthetic-access-token'));
    respond();
    assert.ok(client.authorized.check('api:entries:read'));
    assert.ok(client.authorized.shiros.length);
    assert.equal(client.authorized.lat, client.now);
  });

  it('uses a valid JWT without a URL token and prompts on rejection', () => {
    client.browserUtils.queryParms = () => ({});
    client.socket.handlers.connect();
    assert.equal(requests.length, 0);
    reply(client.socket, { read: true });
    assert.equal(loaded, 1);
    reply(client.socket, { read: false });
    client.alarmSocket.handlers.connect();
    reply(client.alarmSocket, { success: false, read: false });
    assert.equal(prompts, 1);
  });

  it('can renew a still-valid JWT without a source token', () => {
    client.browserUtils.queryParms = () => ({});
    client.authorized.exp = client.now / 1000 + 100;
    client.recovery.renew();
    assert.ok(requests[0].url.endsWith(client.authorized.token));
    respond();
    assert.ok(client.authorized.check('api:entries:read'));
  });

  it('requires authentication when an expired JWT has no source token', () => {
    client.browserUtils.queryParms = () => ({});
    client.authorized.exp = client.now / 1000 - 1;
    client.recovery.renew();
    requests[0].options.error({ status: 401 });
    client.recovery.renew();
    assert.equal(prompts, 1);
    assert.equal(requests.length, 1);
  });

  it('recovers one shared request after simultaneous socket rejections', () => {
    client.authorizeSocket();
    client.subscribeForAlarms();
    const late = client.socket.sent[0].reply;
    reply(client.socket, { read: false });
    reply(client.alarmSocket, { success: false, read: false });
    assert.equal(requests.length, 1);
    respond();
    late({ read: false });
    assert.equal(prompts, 0);
    assert.equal(requests.length, 1);
  });

  it('reconnects a data socket disconnected by the server', () => {
    client.socket.connected = false;
    client.socket.handlers.disconnect('io server disconnect');
    respond();
    assert.equal(client.socket.connections, 1);
    assert.equal(prompts, 0);
  });

  it('does not replace a newer authorization with a late AJAX response', () => {
    client.socket.handlers.connect();
    const newer = grant('manual-test-key');
    auth.set(client, newer);
    respond();
    assert.equal(client.authorized.token, newer.token);
    assert.equal(client.socket.sent.length, 0);
  });

  it('preserves anonymous and API-secret fallback', () => {
    client.authorized = undefined;
    client.browserUtils.queryParms = () => ({});
    client.hashauth.hash = () => 'synthetic-secret-hash';
    client.socket.handlers.connect();
    assert.equal(client.socket.sent[0].data.secret, 'synthetic-secret-hash');
    reply(client.socket, { read: false });
    assert.equal(prompts, 1);
    assert.equal(requests.length, 0);
  });

  it('retains one handler per socket event after repeated recovery', () => {
    for (let i = 0; i < 3; i++) {
      client.socket.handlers.connect();
      respond('key-' + i);
      reply(client.socket, { read: true });
      reply(client.alarmSocket, { success: true, read: true });
    }
    assert.deepEqual(Object.keys(client.socket.handlers),
      ['connect', 'disconnect']);
    assert.deepEqual(Object.keys(client.alarmSocket.handlers), ['connect']);
    assert.equal(prompts, 0);
  });

  function checkDisconnected (advance) {
    const original = Date.now;
    let now = original();
    Date.now = () => now;
    try {
      client.socket.io = { engine: { readyState: 'open' } };
      client.socket.connected = false;
      advance(seconds => { now += seconds * 1000; });
    } finally { Date.now = original; }
  }

  it('rejoins a stuck data namespace without touching alarms', function () {
    checkDisconnected(advance => {
      client.recovery.checkConnection();
      assert.equal(client.socket.connections, 0);
      advance(15); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 1);
      assert.equal(client.alarmSocket.connections, 0);
      advance(15); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 1);
      advance(15); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 2);
      client.socket.connected = true;
      advance(30); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 2);
    });
  });

  it('leaves shared transport recovery to Socket.IO', function () {
    checkDisconnected(advance => {
      client.recovery.checkConnection();
      client.socket.io.engine.readyState = 'closed';
      advance(60); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 0);
      client.socket.io.engine.readyState = 'open';
      client.alarmSocket.connected = false;
      advance(60); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 0);
    });
  });

  function closeTransport () {
    client.alarmSocket.connected = false;
    client.socket.active = client.alarmSocket.active = true;
    Object.assign(client.socket.io, {
      _readyState: 'closed', skipReconnect: false,
      reconnection: () => true
    });
    client.socket.io.engine.readyState = 'closed';
  }

  it('reopens stalled transport once per retry interval after a grace period',
    () => {
      checkDisconnected(advance => {
        closeTransport();
        client.recovery.checkConnection();
        advance(59); client.recovery.checkConnection();
        assert.equal(client.socket.connections, 0);
        advance(1); client.recovery.checkConnection();
        assert.equal(client.socket.connections, 1);
        assert.equal(client.alarmSocket.connections, 1);
        advance(15); client.recovery.checkConnection();
        assert.equal(client.socket.connections, 1);
        advance(15); client.recovery.checkConnection();
        assert.equal(client.socket.connections, 2);
      });
    });

  it('leaves opening, disabled and intentionally inactive transports alone',
    () => {
      checkDisconnected(advance => {
        closeTransport();
        client.recovery.checkConnection(); advance(60);
        client.socket.io._readyState = 'opening';
        client.recovery.checkConnection();
        client.socket.io._readyState = 'closed';
        client.socket.io.skipReconnect = true;
        client.recovery.checkConnection();
        client.socket.io.skipReconnect = false;
        client.socket.io.reconnection = () => false;
        client.recovery.checkConnection();
        client.socket.io.reconnection = () => true;
        client.socket.active = false;
        client.recovery.checkConnection();
        assert.equal(client.socket.connections, 0);
        assert.equal(client.alarmSocket.connections, 0);
      });
    });

  it('does not restart transport after explicit authorization denial', () => {
    checkDisconnected(advance => {
      closeTransport();
      client.recovery.checkConnection();
      client.recovery.reconnect('data');
      advance(60); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 0);
      requests[0].options.error({ status: 403 });
      advance(60); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 0);
      assert.equal(prompts, 1);
    });
  });

  it('does not rejoin while authorization is pending or denied', () => {
    checkDisconnected(advance => {
      client.recovery.checkConnection();
      client.recovery.reconnect('data');
      advance(30); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 0);
      requests[0].options.error({ status: 403 });
      advance(60); client.recovery.checkConnection();
      assert.equal(client.socket.connections, 0);
      assert.equal(prompts, 1);
    });
  });

  it('parses within the Firefox 68 ECMAScript syntax level', () => {
    acorn.parse(source, { ecmaVersion: 2019 });
  });
});
