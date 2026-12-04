'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const AlarmSocket = require('../lib/api3/alarmSocket');

describe('alarm subscription retries', function () {
  let socket, alarm, permissions, acknowledgements, rejected, deferred;

  beforeEach(function () {
    permissions = true; acknowledgements = 0; rejected = false;
    deferred = null;
    const authorization = {
      resolve(input, callback) {
        if (deferred) { deferred.push(callback); return; }
        callback(rejected ? new Error('invalid JWT') : null, { shiros: [] });
      },
      checkMultiple() { return permissions; }
    };
    alarm = new AlarmSocket(null, { settings: {} }, {
      levels: {}, authorization,
      notifications: { ack() { acknowledgements++; } }
    });
    socket = new EventEmitter();
    socket.request = {
      headers: {}, connection: { remoteAddress: '127.0.0.1' }
    };
    socket.join = function () {};
    socket.leave = function () {};
  });

  function subscribe () {
    let response;
    alarm.subscribe(socket, { jwtToken: 'synthetic-jwt' }, result => {
      response = result;
    });
    return response;
  }

  it('handles one acknowledgement after repeated web subscriptions', () => {
    for (let i = 0; i < 3; i++) assert.equal(subscribe().success, true);
    assert.equal(socket.listenerCount('ack'), 1);
    socket.emit('ack', 0, 'synthetic-group', 5);
    assert.equal(acknowledgements, 1);
  });

  it('uses current permissions after reauthorization', () => {
    subscribe();
    permissions = false;
    subscribe();
    socket.emit('ack', 0, 'synthetic-group', 5);
    assert.equal(acknowledgements, 0);
    assert.equal(socket.listenerCount('ack'), 1);
  });

  it('does not duplicate handlers when authorization requests overlap', () => {
    deferred = [];
    subscribe();
    subscribe();
    deferred.forEach(callback => callback(null, { shiros: [] }));
    assert.equal(socket.listenerCount('ack'), 1);
    socket.emit('ack', 0, 'synthetic-group', 5);
    assert.equal(acknowledgements, 1);
  });

  it('removes the previous grant when reauthorization fails', () => {
    subscribe();
    rejected = true;
    assert.equal(subscribe().success, false);
    socket.emit('ack', 0, 'synthetic-group', 5);
    assert.equal(acknowledgements, 0);
    assert.equal(socket.listenerCount('ack'), 0);
  });
});
