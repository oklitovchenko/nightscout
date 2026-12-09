'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ejs = require('ejs');

const template = fs.readFileSync(path.join(__dirname, '../../views/service-worker.js'), 'utf8');
const origin = 'https://synthetic.test';
const version = '1'.repeat(64);
const assets = ['/css/main.css', '/bundle/js/bundle.app.js', '/js/client.js'];
const versioned = asset => asset + '?v=' + version;
const absolute = url => new URL(url, origin).href;

function mountWorker () {
  const listeners = new Map();
  const stored = new Map();
  const requests = [];
  let network = req => Promise.resolve(new Response(req.url));
  function LocalRequest (url, options) {
    return new Request(absolute(url), options);
  }
  const legacyPromise = vm.runInNewContext('Promise.allSettled = undefined; Promise');
  const self = { location: { origin }, addEventListener: (name, fn) => listeners.set(name, fn),
    skipWaiting () {} };
  const caches = { open: async () => ({
    match: async req => stored.get(req.url || req)?.clone(),
    put: async (req, response) => stored.set(req.url, response.clone())
  }) };
  const fetch = function fetch (request) {
    requests.push(request);
    return network(request);
  };
  const source = ejs.render(template, { locals: { cachebuster: 'test', clientVersion: version } });
  vm.runInNewContext(source, { self, caches, fetch, Request: LocalRequest,
    Response, URL, Promise: legacyPromise, console: { log () {}, error () {} } });
  return {
    stored, requests,
    setNetwork: load => { network = load; },
    install () {
      let result;
      listeners.get('install')({ waitUntil: promise => { result = promise; } });
      return result;
    },
    request (url, options) {
      let result;
      listeners.get('fetch')({ request: new LocalRequest(url, options),
        respondWith: response => { result = response; } });
      return result;
    }
  };
}

describe('versioned service worker assets', function () {
  it('returns a range rejection for malformed requests to cached assets', async () => {
    const worker = mountWorker();
    await worker.install();
    const response = await worker.request(versioned(assets[0]), {
      headers: { Range: 'bytes=invalid' }
    });
    assert.equal(response.status, 416);
    assert.match(response.headers.get('Content-Range'), /^\*\/\d+$/);
  });

  it('preloads the page URLs using the HTTP cache and serves those exact keys offline', async () => {
    const worker = mountWorker();
    await worker.install();
    worker.setNetwork(() => Promise.reject(new Error('offline')));
    const relevant = worker.requests.filter(req => assets.includes(new URL(req.url).pathname));
    assert.deepEqual(relevant.map(req => [req.url, req.cache]),
      assets.map(url => [absolute(versioned(url)), 'default']));
    for (const asset of assets) {
      const cached = await worker.request(versioned(asset));
      assert.equal(await cached.text(), absolute(versioned(asset)));
      assert.equal(worker.request(asset), undefined);
      assert.equal(worker.request(asset + '?v=older'), undefined);
    }
    assert.equal(worker.request('/api/v1/status.json'), undefined);
    assert.equal(worker.request('https://synthetic.test.other' + versioned(assets[0])), undefined);
    assert.equal(worker.request(versioned(assets[0]), { method: 'POST' }), undefined);
  });

  it('leaves failed or partial fetches out of the cache and retries a later load', async () => {
    const worker = mountWorker();
    const key = absolute(versioned(assets[0]));
    worker.setNetwork(req => Promise.resolve(new Response('unavailable', {
      status: req.url === key ? 503 : 200
    })));
    await worker.install();
    assert.equal(worker.stored.has(key), false);
    worker.setNetwork(() => Promise.resolve(new Response('partial', { status: 206 })));
    const range = await worker.request(key, { headers: { Range: 'bytes=0-1' } });
    assert.equal(await range.text(), 'partial');
    assert.equal(worker.stored.has(key), false);
    worker.setNetwork(() => Promise.resolve(new Response('ready')));
    assert.equal(await (await worker.request(key)).text(), 'ready');
    assert.equal(worker.stored.has(key), true);
  });
});
