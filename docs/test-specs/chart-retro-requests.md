# Chart history requests

Programmatic brush movements in live mode redraw the graph without fetching
retro device statuses. Manual dragging, touching, or clicking the context
chart still requests history. The click/touch recentering path passes its
original event to D3 so it remains distinguishable from automatic movement.
Historical mode retains its existing refresh behavior and request throttling.

Run the focused checks from the repository root:

```sh
npx --no-install mocha 'tests/client-core/chart*.test.js'
```

Tests use real D3 brush events and synthetic DOM fixtures. They cover live
scrolling, manual gestures, historical refresh, range/layout changes, and
the existing zero-height layout regressions. The live-scroll control test
stubs plugin drawing; it does not establish plugin or alarm correctness.

The change reduces unnecessary history transfers. It does not reduce the
size of a requested retro response or prove that browser OOM is eliminated.
Physical kiosk stability requires a sustained test after deployment.
