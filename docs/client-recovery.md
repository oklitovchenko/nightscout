# Browser recovery

The main chart checks `/client-version.json` once a minute. The endpoint
returns a SHA-256 identity of the application bundle and main stylesheet with
`Cache-Control: no-store`. Restarting the same image keeps that identity.
Clients without this checker need one manual reload to adopt it.

Two consecutive responses must confirm a changed identity before the page
updates. The client waits while a form or dialog is visible, an editable
field has focus, another AJAX request is pending, or the user interacted in
the last five seconds. The refresh preserves query parameters and the URL
fragment. A version marker prevents repeated refreshes of stale HTML.
Versioned script and stylesheet URLs bypass cached assets. Network errors
and missing
build identities do not trigger a refresh. Service workers are optional.

Regression checks:

```sh
npx mocha tests/client-core/version-updates.test.js \
  tests/api.client-version.test.js --exit
```

Before release, use a disposable Docker server and synthetic data to check
version changes with an open form and recovery after a temporary outage.
Unit tests do not establish long-running kiosk stability.
