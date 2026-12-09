'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const ioClient = require('socket.io-client');
const createData = require('../lib/data/ddata');
const startWebsocket = require('../lib/server/websocket');

function ids (statuses) {
  return statuses.map(status => status._id);
}

function nextUpdate (socket, event = 'dataUpdate') {
  return once(socket, event, { signal: AbortSignal.timeout(2000) })
    .then(([data]) => data);
}

describe('Opt-in browser device statuses', function () {
  const at = Date.now() - 10000;
  const activity = {
    _id: 'activity', mills: at + 1000, device: 'aaps-activity://test',
    aapsActivity: { status: 'available' }, openaps: null
  };
  const location = {
    _id: 'location', mills: at + 2000, device: 'location-test',
    aapsLocation: { status: 'available' }, openaps: null
  };
  const prefixOnly = {
    _id: 'prefix', mills: at + 2500, device: 'aaps-location://test',
    openaps: null
  };
  const regular = {
    _id: 'normal', mills: at, device: 'openaps://test',
    uploader: { battery: 64 }, aapsActivity: null, aapsLocation: null
  };
  let bus;
  let ctx;
  let server;
  let sockets;
  let releaseAuthorization;

  beforeEach(async function () {
    sockets = [];
    bus = new EventEmitter();
    const ddata = createData();
    ddata.devicestatus = [regular, activity, location, prefixOnly];
    ctx = {
      bus, ddata,
      authorization: {
        checkMultiple (permission, roles) {
          return permission === 'api:*:read' && roles.includes('read');
        },
        resolve ({ token }, callback) {
          switch (token) {
            case 'deferred-reader':
              releaseAuthorization = () => callback(null, { shiros: ['read'] });
              bus.emit('authorization-held');
              break;
            case 'reader':
              callback(null, { shiros: ['read'] });
              break;
            default:
              callback(null, { shiros: [] });
          }
        }
      }
    };
    server = http.createServer();
    startWebsocket({
      name: 'synthetic', version: '1.0.0', settings: { enable: [] },
      enclave: { isApiKeySet: () => true }
    }, ctx, server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    bus.emit('data-processed');
  });

  afterEach(async function () {
    for (const socket of sockets) socket.disconnect();
    const closed = once(server, 'close');
    bus.emit('teardown');
    await closed;
  });

  async function connect () {
    const socket = ioClient('http://127.0.0.1:' + server.address().port, {
      reconnection: false, transports: ['polling']
    });
    sockets.push(socket);
    await once(socket, 'connect', { signal: AbortSignal.timeout(2000) });
    return socket;
  }

  async function authorize (socket, options) {
    const [snapshot, auth] = await Promise.all([
      nextUpdate(socket),
      socket.timeout(2000).emitWithAck('authorize', {
        token: 'reader', ...options
      })
    ]);
    assert.equal(auth.read, true);
    assert.equal(auth.write, false);
    return snapshot;
  }

  async function retro (socket, options) {
    const [data, ack] = await Promise.all([
      nextUpdate(socket, 'retroUpdate'),
      socket.timeout(2000).emitWithAck('loadRetro', options)
    ]);
    assert.equal(ack.result, 'success');
    return ids(data.devicestatus);
  }

  it('filters an opted-in initial snapshot and history beside legacy readers',
    async function () {
      const browser = await connect();
      const legacy = await connect();
      const browserSnapshot = await authorize(browser, {
        browserStatusOnly: true
      });
      const legacySnapshot = await authorize(legacy, {
        browserStatusOnly: 'true'
      });
      const original = ['normal', 'activity', 'location', 'prefix'];
      assert.deepEqual(ids(browserSnapshot.devicestatus), ['normal']);
      assert.deepEqual(ids(legacySnapshot.devicestatus), original);
      assert.deepEqual(await retro(browser, {}), ['normal']);
      assert.deepEqual(await retro(legacy, { browserStatusOnly: true }),
        ['normal']);
      assert.deepEqual(await retro(legacy, {}), original);
    });

  it('filters before matching timestamps and delivers only one browser delta',
    async function () {
      const browser = await connect();
      const legacy = await connect();
      await authorize(browser, { browserStatusOnly: true });
      await authorize(legacy, {});
      const browserFrames = [];
      browser.on('dataUpdate', data => browserFrames.push(data));
      const newActivity = {
        ...activity, _id: 'new-activity', mills: at + 5000
      };
      const legacyUpdate = nextUpdate(legacy);
      ctx.ddata.devicestatus = [...ctx.ddata.devicestatus, newActivity];
      bus.emit('data-processed');
      assert.deepEqual(ids((await legacyUpdate).devicestatus), ['new-activity']);

      // A normal AAPS report with a time already held by the motion stream
      // must still reach the opted-in browser.
      const browserUpdate = nextUpdate(browser);
      ctx.ddata.devicestatus = [...ctx.ddata.devicestatus, {
        ...regular, _id: 'fresh-charge', mills: activity.mills,
        uploader: { battery: 72 }
      }];
      bus.emit('data-processed');
      const delta = await browserUpdate;
      assert.equal(delta.delta, true);
      assert.deepEqual(ids(delta.devicestatus), ['fresh-charge']);
      assert.equal(delta.devicestatus[0].uploader.battery, 72);
      assert.equal(browserFrames.length, 1);
    });

  it('disallows retro and room delivery while reauthorizing or read-denied',
    async function () {
      const browser = await connect();
      await authorize(browser, { browserStatusOnly: true });
      const frames = [];
      browser.on('dataUpdate', data => frames.push(data));
      const held = once(bus, 'authorization-held', {
        signal: AbortSignal.timeout(2000)
      });
      browser.emit('authorize', { token: 'deferred-reader' });
      await held;
      const denied = () => browser.timeout(2000).emitWithAck('loadRetro',
        { browserStatusOnly: true });

      ctx.ddata.sgvs = [{ mills: at + 6000, sgv: 116 }];
      bus.emit('data-processed');
      assert.equal((await denied()).result, 'Not permitted');
      const auth = await browser.timeout(2000).emitWithAck('authorize', {
        token: 'no-read', browserStatusOnly: true
      });
      releaseAuthorization();
      assert.equal(auth.read, false);
      ctx.ddata.sgvs = [...ctx.ddata.sgvs, { mills: at + 7000, sgv: 117 }];
      bus.emit('data-processed');
      assert.equal((await denied()).result, 'Not permitted');
      assert.deepEqual(frames, []);
    });

  it('changes rooms cleanly and uses legacy mode on a fresh connection',
    async function () {
      const browser = await connect();
      await authorize(browser, {});
      await authorize(browser, { browserStatusOnly: true });
      const frames = [];
      browser.on('dataUpdate', data => frames.push(data));
      ctx.ddata.devicestatus = [...ctx.ddata.devicestatus, {
        ...activity, _id: 'motion', mills: at + 7500
      }];
      bus.emit('data-processed');
      await retro(browser, {});
      assert.deepEqual(frames, []);

      browser.disconnect();
      const fresh = await connect();
      const snapshot = await authorize(fresh, {});
      assert.ok(ids(snapshot.devicestatus).includes('motion'));
    });
});
