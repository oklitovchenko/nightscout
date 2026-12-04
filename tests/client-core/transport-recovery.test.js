'use strict';

const assert = require('assert');
const http = require('http');
const { Server } = require('socket.io');
const { Manager } = require('socket.io-client');
const authorization = require('../../lib/client/authorization');

function event(target, name) {
  return new Promise(resolve => target.once(name, resolve));
}

describe('closed browser transport recovery', function () {
  this.timeout(5000);
  let httpServer, server, manager;

  afterEach(async function () {
    if (manager) manager.disconnect();
    if (server) await new Promise(resolve => server.close(resolve));
  });

  it('restores real data and alarm namespaces after retries stop', async () => {
    httpServer = http.createServer();
    server = new Server(httpServer);
    server.on('connection', socket => {
      socket.on('authorize', (data, ack) => ack({ read: true }));
    });
    server.of('/alarm').on('connection', socket => {
      socket.on('subscribe', (data, ack) => ack({ success: true }));
    });
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    manager = new Manager('http://127.0.0.1:' + httpServer.address().port,
      { autoConnect: false, transports: ['polling'] });
    manager.reconnectionAttempts(0);
    const socket = manager.socket('/'), alarmSocket = manager.socket('/alarm');
    const client = {
      socket, alarmSocket, settings: {},
      browserUtils: { queryParms: () => ({}) },
      hashauth: { hash: () => null, requestAuthentication: assert.fail },
      crashed: assert.fail
    };
    const recovery = authorization.connectSockets(client, {}, () => {}, 6);
    let connected = Promise.all([event(socket, 'connect'),
      event(alarmSocket, 'connect')]);
    socket.connect(); alarmSocket.connect(); await connected;
    const handlers = socket.listeners('connect').length;
    const failed = event(manager, 'reconnect_failed');
    server.engine.clients[Object.keys(server.engine.clients)[0]].close();
    await failed;
    assert.equal(socket.connected, false);
    assert.equal(alarmSocket.connected, false);
    assert.equal(manager.skipReconnect, false);
    assert.equal(manager.engine.readyState, 'closed');
    // A stalled reconnect flag must not prevent the namespace restart.
    manager._reconnecting = true;
    const now = Date.now;
    try {
      Date.now = () => 100000;
      recovery.checkConnection();
      connected = Promise.all([event(socket, 'connect'),
        event(alarmSocket, 'connect')]);
      Date.now = () => 160000;
      recovery.checkConnection();
    } finally { Date.now = now; }
    await connected;
    assert.equal(socket.listeners('connect').length, handlers);
    const received = event(socket, 'synthetic-update');
    server.emit('synthetic-update', { sequence: 1 });
    assert.deepEqual(await received, { sequence: 1 });
    assert.equal(alarmSocket.connected, true);
  });
});
