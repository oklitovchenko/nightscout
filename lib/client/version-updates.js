'use strict';

var CHECK_INTERVAL = 60000;
var REQUEST_TIMEOUT = 10000;
var QUIET_PERIOD = 5000;

module.exports = function versionUpdates ($, window) {
  var document = window.document;
  var meta = document.querySelector('meta[name="nightscout-client-version"]');
  var loadedVersion = meta && meta.getAttribute('content');
  var timer = null;
  var pending = false;
  var stopped = false;
  var paused = false;
  var candidate = null;
  var confirmations = 0;
  var lastInteraction = Date.now();
  var writes = 0;

  $.ajaxPrefilter(function (options, original, xhr) {
    if (stopped || /^(GET|HEAD|OPTIONS)$/i.test(options.type)) return;
    writes++;
    xhr.always(function () { writes--; });
  });

  function schedule () {
    if (!stopped && !paused) timer = window.setTimeout(check, CHECK_INTERVAL);
  }

  function canReload () {
    var focused = document.activeElement;
    return Date.now() - lastInteraction >= QUIET_PERIOD &&
      !pending && writes === 0 &&
      !$('form:visible, .ui-dialog:visible').length &&
      !(focused && focused.matches('input, textarea, select, ' +
        '[contenteditable="true"]'));
  }

  function check () {
    if (pending || stopped || paused ||
        !/^[a-f0-9]{64}$/.test(loadedVersion || '')) {
      return;
    }
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    pending = true;
    $.ajax('/client-version.json', {
      cache: false, dataType: 'json', timeout: REQUEST_TIMEOUT,
      success: function (result) {
        var version = result && result.version;
        if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
          candidate = null;
          confirmations = 0;
          return;
        }
        if (version === loadedVersion) {
          candidate = null;
          confirmations = 0;
          return;
        }
        confirmations = candidate === version
          ? Math.min(confirmations + 1, 2) : 1;
        candidate = version;
      },
      error: function () {
        candidate = null;
        confirmations = 0;
      },
      complete: function () {
        pending = false;
        if (!stopped && !paused && confirmations >= 2 && canReload()) {
          var url = new window.URL(window.location.href);
          // The marker also fences stale HTML when session storage is absent.
          if (url.searchParams.get('_ns_client') !== candidate) {
            url.searchParams.set('_ns_client', candidate);
            stopped = true;
            window.location.replace(url.href);
            return;
          }
        }
        schedule();
      }
    });
  }

  function interacted () { lastInteraction = Date.now(); }

  function pause () {
    paused = true;
    if (timer !== null) window.clearTimeout(timer);
  }

  function resume () {
    paused = false;
    check();
  }

  function stop () {
    stopped = true;
    if (timer !== null) window.clearTimeout(timer);
    window.removeEventListener('online', check);
    window.removeEventListener('pagehide', pause);
    window.removeEventListener('pageshow', resume);
    document.removeEventListener('input', interacted, true);
    document.removeEventListener('pointerdown', interacted, true);
    document.removeEventListener('keydown', interacted, true);
    document.removeEventListener('touchstart', interacted, true);
  }

  if (/^[a-f0-9]{64}$/.test(loadedVersion || '')) {
    window.addEventListener('online', check);
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', resume);
    document.addEventListener('input', interacted, true);
    document.addEventListener('pointerdown', interacted, true);
    document.addEventListener('keydown', interacted, true);
    document.addEventListener('touchstart', interacted, true);
    schedule();
  }

  return { check: check, stop: stop };
};
