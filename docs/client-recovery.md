# Browser recovery

The main chart checks `/client-version.json` once a minute. The endpoint
returns a SHA-256 identity of the application bundle, main stylesheet and
main-page template with
`Cache-Control: no-store`. Restarting the same image keeps that identity.
Clients without this checker need one manual reload to adopt it.

Two consecutive responses must confirm a changed identity before the page
updates. The client waits while a form or dialog is visible, an editable
field has focus, an AJAX write is pending, or the user interacted in
the last five seconds. The refresh preserves query parameters and the URL
fragment. A version marker prevents repeated refreshes of stale HTML.
Background GET requests do not block refreshes. Writes are tracked even
when their jQuery global events are disabled, and released on completion
or abort. Versioned script and stylesheet URLs bypass cached assets.
Network errors and missing build identities do not trigger a refresh.
Service workers are optional.

The authorization layer retains its existing reconnect and JWT recovery.
When only the data socket is disconnected while the alarm socket and
shared transport remain connected, the existing clock checks its state.
After a fifteen-second grace period, it rejoins only the data namespace,
at most once every thirty seconds. Socket.IO handles normal transport
retries. If both active namespaces remain disconnected with a closed
transport for a minute, the watchdog removes their subscriptions and
reconnects both, at most once every thirty seconds. An opening transport,
explicitly disabled reconnection, pending authorization, and authentication
failures prevent these attempts. No permissions or credentials change.

Regression checks:

```sh
npx mocha tests/client-core/version-updates.test.js \
  tests/client-core/authorization-recovery.test.js \
  tests/client-core/transport-recovery.test.js \
  tests/api.client-version.test.js --exit
```

Before release, use a disposable Docker server and synthetic data to check
version changes with an open form, recovery after a temporary outage, and
a disconnected data namespace while alarms remain connected. Unit tests
do not establish long-running kiosk stability.
