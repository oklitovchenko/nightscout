# Browser authorization recovery

On reconnect, a browser opened with a subject token in its URL exchanges
that token for a fresh JWT before authorizing its data and alarm sockets.
Both sockets share one refresh request. Renewed authorization rebuilds the
permission checks as well as the JWT, without reloading the page or changing
the subject's credentials or permissions.

Network failures, HTTP 408/429, and server errors retry after 1, 2, 4 seconds
and so on, capped at 30 seconds. Requests time out after 15 seconds. Only one
request or retry timer runs at a time. HTTP 401/403 and socket rejection of a
fresh JWT require explicit authentication rather than repeated refreshes.
Automatic recovery does not open an authentication dialog during outages
or close a dialog the user opened manually.

Without a URL token, existing JWT, saved API-secret, and anonymous behavior
remain available. A JWT can renew while the server still accepts it; a
rejected JWT cannot recover automatically without its original token.
Repeated web alarm subscriptions replace their previous ACK handler.

Run the focused regressions from the repository root:

```sh
npx --no-install mocha tests/client-core/authorization-recovery.test.js \
  tests/api3.alarm-subscription-retry.test.js
```

Tests use synthetic JWT signing keys, HTTP responses, sockets, and timers.
They cover key changes, expiry, retries, permission failures, concurrent
reconnects, listener counts, and Firefox 68 syntax. They do not establish
physical kiosk recovery; verify that separately after an approved release.
