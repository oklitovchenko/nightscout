'use strict';

var shiroTrie = require('shiro-trie');
var NAMESPACE_GRACE = 15000;
var NAMESPACE_RETRY = 30000;
var TRANSPORT_GRACE = 60000;

function setAuthorization (client, authorized) {
  authorized.lat = client.now || Date.now();
  authorized.shiros = authorized.permissionGroups.map(function (group) {
    var shiro = shiroTrie.new();
    group.forEach(function (permission) { shiro.add(permission); });
    return shiro;
  });
  authorized.check = function (permission) {
    return authorized.shiros.some(function (shiro) {
      return shiro.check(permission);
    });
  };
  client.authorized = authorized;
}

function recovery (client, $, reauthorize, prompt) {
  var pending = false;
  var retryTimer = null;
  var retryDelay = 1000;
  var blocked = false;
  var prompted = false;
  var issuedToken = null;

  function requestAuthentication () {
    blocked = true;
    if (!prompted) {
      prompted = true;
      prompt();
    }
  }

  function sourceToken () {
    return client.browserUtils.queryParms().token;
  }

  function currentToken () {
    return client.authorized && client.authorized.token;
  }

  function refresh () {
    if (pending || retryTimer !== null || blocked) return;
    var previousToken = currentToken();
    var token = sourceToken() || previousToken;
    if (!token) return requestAuthentication();
    pending = true;
    $.ajax('/api/v2/authorization/request/' + encodeURIComponent(token), {
      cache: false
      , timeout: 15000
      , success: function (authorized) {
        pending = false;
        if (previousToken !== currentToken()) return;
        if (!authorized || !authorized.token ||
            !Array.isArray(authorized.permissionGroups)) {
          return requestAuthentication();
        }
        setAuthorization(client, authorized);
        issuedToken = authorized.token;
        retryDelay = 1000;
        reauthorize();
      }
      , error: function (xhr) {
        pending = false;
        if (previousToken !== currentToken()) return;
        if (xhr.status === 0 || xhr.status === 408 || xhr.status === 429 ||
            xhr.status >= 500) {
          retryTimer = setTimeout(function () {
            retryTimer = null;
            refresh();
          }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 30000);
        } else {
          requestAuthentication();
        }
      }
    });
  }

  return {
    canReconnect: function () {
      return !blocked && !pending && retryTimer === null;
    }
    , reconnect: function (channel) {
      if (sourceToken()) refresh();
      else reauthorize(channel);
    }
    , recover: function (rejectedToken) {
      if (rejectedToken !== currentToken()) return;
      // A freshly issued JWT denied by a socket lacks the required access.
      if (!sourceToken() || rejectedToken === issuedToken) {
        requestAuthentication();
      } else {
        refresh();
      }
    }
    , renew: function () {
      var authorized = client.authorized;
      if (!authorized) return;
      var clockOffset = Math.abs(authorized.iat * 1000 - authorized.lat);
      var renewAt = authorized.exp * 1000 - 15 * 60 * 1000 - clockOffset;
      if (client.now > renewAt) refresh();
    }
  };
}

function connectSockets (client, $, callback, history) {
  var socket = client.socket;
  var alarmSocket = client.alarmSocket;
  var authRecovery = recovery(client, $, function (channel) {
    if (channel !== 'alarm') {
      if (socket.connected) client.authorizeSocket();
      else socket.connect();
    }
    if (channel !== 'data') {
      if (alarmSocket.connected) client.subscribeForAlarms();
      else alarmSocket.connect();
    }
  }, function () {
    client.hashauth.requestAuthentication(function () {
      client.hashauth.updateSocketAuth();
      if (callback) callback();
    });
  });

  client.authorizeSocket = function authorizeSocket () {

    console.log('Authorizing socket');
    var auth_data = {
      client: 'web'
      , browserStatusOnly: true
      , secret: client.authorized && client.authorized.token
        ? null : client.hashauth.hash()
      , token: client.authorized && client.authorized.token
      , history: history
    };

    socket.emit(
      'authorize'
      , auth_data
      , function authCallback (data) {
        if (auth_data.token !== (client.authorized &&
            client.authorized.token)) return;
        if (!data) {
          console.log('Crashed!');
          client.crashed();
          return;
        }

        if (!data.read || !hasRequiredPermission()) {
          authRecovery.recover(auth_data.token);
        } else if (callback) {
          callback();
        }
      }
    );
  }

  socket.on('connect', function() {
    console.log('Client connected to server.');
    authRecovery.reconnect('data');
  });

  socket.on('disconnect', function (reason) {
    if (reason === 'io server disconnect') {
      authRecovery.recover(client.authorized && client.authorized.token);
    }
  });

  client.subscribeForAlarms = function subscribeForAlarms () {

    var auth_data = {
      secret: client.authorized && client.authorized.token
        ? null : client.hashauth.hash()
      , jwtToken: client.authorized && client.authorized.token
    };

    alarmSocket.emit(
      'subscribe'
      , auth_data
      , function subscribeCallback (data) {
        if (auth_data.jwtToken !== (client.authorized &&
            client.authorized.token)) return;
        if (!data) {
          console.log('Crashed!');
          client.crashed();
          return;
        }

        console.log('Subscribed for alarms', data);
        var promptOnLoad = client.settings.authenticationPromptOnLoad;
        if (!data.success) {
          if (!data.read || !hasRequiredPermission() || promptOnLoad) {
            authRecovery.recover(auth_data.jwtToken);
          }
        }
      }
    );
  }

  alarmSocket.on('connect', function() {
    authRecovery.reconnect('alarm');
  });

  function hasRequiredPermission () {
    if (client.requiredPermission) {
      if (client.hashauth && client.hashauth.isAuthenticated()) {
        return true;
      } else {
        return client.authorized &&
          client.authorized.check(client.requiredPermission);
      }
    } else {
      return true;
    }
  }

  var disconnectedSince = null;
  var nextAttempt = 0;
  var transportClosedSince = null;
  authRecovery.checkConnection = function () {
    var now = Date.now();
    var manager = socket.io;
    var engine = manager && manager.engine;
    if (!socket.connected && !alarmSocket.connected && engine &&
        engine.readyState === 'closed') {
      if (transportClosedSince === null) transportClosedSince = now;
      if (now - transportClosedSince >= TRANSPORT_GRACE &&
          now >= nextAttempt && authRecovery.canReconnect() &&
          socket.active && alarmSocket.active && !manager.skipReconnect &&
          manager.reconnection() && manager._readyState === 'closed') {
        nextAttempt = now + NAMESPACE_RETRY;
        // Remove both namespace subscriptions before reopening the manager.
        socket.disconnect();
        alarmSocket.disconnect();
        socket.connect();
        alarmSocket.connect();
      }
    } else {
      transportClosedSince = null;
    }
    if (socket.connected || !alarmSocket.connected ||
        !engine || engine.readyState !== 'open') {
      disconnectedSince = null;
      return;
    }
    if (disconnectedSince === null) disconnectedSince = now;
    if (now - disconnectedSince < NAMESPACE_GRACE || now < nextAttempt ||
        !authRecovery.canReconnect()) return;
    nextAttempt = now + NAMESPACE_RETRY;
    // Rejoin only the data namespace; the shared transport stays alive.
    socket.disconnect();
    socket.connect();
  };

  return authRecovery;
}

module.exports = { set: setAuthorization, connectSockets: connectSockets };
