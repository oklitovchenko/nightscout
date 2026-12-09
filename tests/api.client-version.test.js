'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const register = require('../lib/server/client-version');

describe('client build identity', function () {
  let directory, bundle;
  beforeEach(function () {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-version-'));
    bundle = path.join(directory, 'bundle.js');
  });
  afterEach(function () { fs.rmSync(directory, { recursive: true }); });

  function app() {
    const server = express(); register(server, bundle); return server;
  }

  it('identifies bundle contents independently of server restarts', () => {
    fs.writeFileSync(bundle, 'synthetic-bundle-a');
    const first = app().locals.clientVersion;
    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal(app().locals.clientVersion, first);
    fs.writeFileSync(bundle, 'synthetic-bundle-b');
    assert.notEqual(app().locals.clientVersion, first);
  });

  it('exposes only a noncached client build identity', async function () {
    fs.writeFileSync(bundle, 'synthetic-bundle');
    const server = app();
    const response = await request(server).get('/client-version.json');
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(response.body, { version: server.locals.clientVersion });
  });

  it('detects stylesheet changes with an unchanged JavaScript bundle', () => {
    fs.writeFileSync(bundle, 'synthetic-bundle');
    const stylesheet = path.join(directory, 'main.css');
    fs.writeFileSync(stylesheet, 'body { color: green; }');
    const first = express(); register(first, bundle, stylesheet);
    fs.writeFileSync(stylesheet, 'body { color: yellow; }');
    const second = express(); register(second, bundle, stylesheet);
    assert.notEqual(first.locals.clientVersion, second.locals.clientVersion);
  });

  it('detects template-only changes and remains stable across restarts', () => {
    fs.writeFileSync(bundle, 'synthetic-bundle');
    const template = path.join(directory, 'index.html');
    fs.writeFileSync(template, '<head></head>');
    const first = express(); register(first, bundle, null, template);
    const same = express(); register(same, bundle, null, template);
    assert.equal(first.locals.clientVersion, same.locals.clientVersion);
    fs.writeFileSync(template, '<head><meta name="color-scheme" ' +
      'content="dark light"></head>');
    const second = express(); register(second, bundle, null, template);
    assert.notEqual(first.locals.clientVersion, second.locals.clientVersion);
  });

  it('returns unavailable when a required template is missing', async () => {
    fs.writeFileSync(bundle, 'synthetic-bundle');
    const server = express();
    register(server, bundle, null, path.join(directory, 'missing.html'));
    const response = await request(server).get('/client-version.json');
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { version: null });
  });

  it('changes the asset version when only the browser loader changes', () => {
    fs.writeFileSync(bundle, 'synthetic-bundle');
    const loader = path.join(directory, 'client.js');
    fs.writeFileSync(loader, 'synthetic-loader-a');
    const first = express(); register(first, bundle, null, null, loader);
    fs.writeFileSync(loader, 'synthetic-loader-b');
    const second = express(); register(second, bundle, null, null, loader);
    assert.notEqual(first.locals.clientVersion, second.locals.clientVersion);
  });

  it('returns unavailable when a required stylesheet is missing', async () => {
    fs.writeFileSync(bundle, 'synthetic-bundle');
    const server = express();
    register(server, bundle, path.join(directory, 'missing.css'));
    const response = await request(server).get('/client-version.json');
    assert.equal(response.status, 503);
  });

  it('returns unavailable when the client bundle is missing', async () => {
    const response = await request(app()).get('/client-version.json');
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { version: null });
  });
});
