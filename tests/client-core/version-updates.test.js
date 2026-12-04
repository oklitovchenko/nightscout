'use strict';

const assert = require('assert');
const create = require('../../lib/client/version-updates');

describe('client build updates', function () {
  const oldVersion = 'a'.repeat(64), newVersion = 'b'.repeat(64);
  let window, $, requests, timers, reloads, handlers, visible, focused;
  let originalNow, prefilter;

  beforeEach(function () {
    originalNow = Date.now;
    Date.now = () => 10000;
    requests = []; timers = []; reloads = []; handlers = {};
    visible = false; focused = null;
    $ = () => ({ length: visible ? 1 : 0 });
    $.active = 1;
    $.ajaxPrefilter = fn => { prefilter = fn; };
    $.ajax = (url, options) => requests.push({ url, options });
    window = {
      URL,
      location: {
        href: 'http://localhost/?token=synthetic#graph',
        replace: url => reloads.push(url)
      },
      document: {
        querySelector: () => ({ getAttribute: () => oldVersion }),
        get activeElement() { return focused; },
        addEventListener(name, fn) { handlers['document:' + name] = fn; },
        removeEventListener(name) { delete handlers['document:' + name]; }
      },
      setTimeout(fn) { timers.push(fn); return timers.length; },
      clearTimeout() {},
      addEventListener(name, fn) { handlers[name] = fn; },
      removeEventListener(name) { delete handlers[name]; }
    };
  });

  afterEach(function () { Date.now = originalNow; });

  function respond(version) {
    const options = requests[requests.length - 1].options;
    options.success({ version }); options.complete();
  }

  function start() {
    const watcher = create($, window);
    Date.now = () => 20000;
    return watcher;
  }

  it('confirms a changed build twice and preserves the URL', function () {
    const watcher = start();
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
    watcher.check(); respond(newVersion);
    const url = new URL(reloads[0]);
    assert.equal(url.searchParams.get('_ns_client'), newVersion);
    assert.equal(url.searchParams.get('token'), 'synthetic');
    assert.equal(url.hash, '#graph');
  });

  it('defers reload while forms are open or writes are pending', function () {
    const watcher = start();
    visible = true;
    watcher.check(); respond(newVersion);
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
    visible = false;
    let finish;
    prefilter({ type: 'POST' }, {}, { always(fn) { finish = fn; } });
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
    finish();
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 1);
  });

  it('ignores background reads but protects writes with global events off',
    () => {
      const watcher = start();
      $.active = 20;
      prefilter({ type: 'GET' }, {}, {
        always() { assert.fail('read must not hold navigation'); }
      });
      let finish;
      prefilter({ type: 'PATCH', global: false }, {}, {
        always(fn) { finish = fn; }
      });
      watcher.check(); respond(newVersion);
      watcher.check(); respond(newVersion);
      assert.equal(reloads.length, 0);
      finish();
      watcher.check(); respond(newVersion);
      assert.equal(reloads.length, 1);
    });

  it('releases real jQuery writes on abort without waiting for reads', () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('', { url: 'http://localhost/' });
    const real = require('jquery')(dom.window);
    const ajax = real.ajax;
    real.ajaxTransport('+*', () => ({ send() {}, abort() {} }));
    real.ajax = function (url, options) {
      if (url === '/client-version.json') {
        requests.push({ url, options }); return;
      }
      return ajax.apply(this, arguments);
    };
    const watcher = create(real, window);
    Date.now = () => 20000;
    const read = real.ajax('/background');
    const write = real.ajax('/write', { type: 'POST', global: false });
    watcher.check(); respond(newVersion);
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
    write.abort();
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 1);
    assert.equal(read.readyState, 1);
    watcher.stop(); read.abort(); dom.window.close();
  });

  it('defers reload while editing or immediately after interaction', () => {
    const watcher = start();
    focused = { matches: () => true };
    watcher.check(); respond(newVersion);
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
    focused = null;
    handlers['document:input']();
    Date.now = () => 21000;
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
  });

  it('fences stale HTML and ignores unchanged or invalid build IDs', () => {
    window.location.href = 'http://localhost/?_ns_client=' + newVersion;
    const watcher = start();
    watcher.check(); respond(oldVersion);
    watcher.check(); respond('invalid');
    watcher.check(); respond(newVersion);
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
  });

  it('pauses hidden pages without overlapping requests', function () {
    const watcher = start();
    watcher.check(); watcher.check(); handlers.online();
    assert.equal(requests.length, 1);
    respond(newVersion);
    watcher.check(); handlers.pagehide(); respond(newVersion);
    assert.equal(reloads.length, 0);
    watcher.check(); assert.equal(requests.length, 2);
    handlers.pageshow(); respond(newVersion);
    assert.equal(reloads.length, 1);
  });

  it('requires new confirmations after a temporary server failure', () => {
    const watcher = start();
    watcher.check(); respond(newVersion);
    watcher.check();
    const options = requests[1].options;
    options.error(); options.complete();
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 0);
    watcher.check(); respond(newVersion);
    assert.equal(reloads.length, 1);
  });

  it('stays disabled without a build ID', function () {
    window.document.querySelector = () => null;
    const watcher = start(); watcher.check();
    assert.equal(requests.length, 0);
    assert.equal(timers.length, 0);
  });
});
