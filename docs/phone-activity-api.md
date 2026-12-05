# AAPS phone activity API

Nightscout classifies phone activity from existing AAPS v4 motion and v2
location documents in `devicestatus`. The API is shared by Sugar Glass,
Nightscout web, and other clients. Use the same Nightscout access token or
authorization header as for other requests. A valid credential with
`api:devicestatus:read` is required. Responses are private and uncached.

## Current state

`GET /api/v1/phone-activity/current`

```json
{
  "schemaVersion": 1,
  "algorithm": "weighted-current-v1",
  "status": "available",
  "current": {
    "start": 1800000055000,
    "end": 1800000060000,
    "measuredAt": 1800000059960,
    "kind": "phone_resting",
    "activity": "stationary",
    "reason": "classified",
    "validUntil": 1800000089960
  }
}
```

Render `current.kind` while `status` is `available` and `validUntil` is
in the future. `unknown`, `stale`, `unavailable`, and `disabled` describe
unresolved, expired, absent, and switched-off evidence. `current` can be
`null`. An `unknown` result can carry its observed interval and expiry.
Use the original timestamps. A poll cannot extend a measurement's lifetime.
Polling about every 20 seconds is sufficient for the nominal AAPS cadence.
Clear the indicator at expiry even between polls.

`kind: "active_motion"` indicates sustained strong phone motion when
there is insufficient evidence to classify gait. The response has
`status: "available"`, `activity: "unknown"` and
`reason: "strong_phone_motion"`. History clients can request this kind
explicitly.
This kind does not identify a sport, posture or wearer activity.

Vehicle transport can use corroborated Android vehicle observations when
GPS independently supports travel. The original GPS support can last at
most 75 seconds, and the confirming Android observation at most 30
seconds. Repeated Android observations cannot renew GPS time. New gait,
a vehicle exit or a credible GPS stop invalidates older transport.
New GPS reports can revoke a verdict before the next Android motion
report. Transport supported by GPS alone keeps its original GPS expiry.

## History

`GET /api/v1/phone-activity/history?from=1800000055000&to=1800000065000`

```json
{
  "schemaVersion": 1,
  "algorithm": "iphone-feature-temporal-v2",
  "from": 1800000055000,
  "to": 1800000065000,
  "coverage": { "from": 1800000055000, "to": 1800000065000 },
  "slots": [
    {
      "start": 1800000055000,
      "end": 1800000060000,
      "measuredAt": 1800000059960,
      "kind": "phone_resting",
      "activity": "stationary",
      "reason": "classified"
    }
  ],
  "gaps": [{ "from": 1800000060000, "to": 1800000065000 }]
}
```

Times are half-open UTC epoch millisecond ranges. A single request can span
up to 3 hours. Coverage clips the requested interval to the last 48 hours
and the server's current time. An entirely out-of-range request has `null`
coverage. Read adjacent windows for the 48-hour graph, preferably with one
or two requests at a time. Actual data availability depends on the raw
documents retained in MongoDB.

Slots keep their original five-second boundaries and may overlap a request
boundary. Use each slot's intersection with the viewport or bin when
summing durations. A slot with `kind: "unknown"` contributes unresolved time.
`gaps` identify times inside coverage with no slot. Keep both apart from
stationary time. The history class and current verdict use different time
windows and can legitimately differ for the same timestamp.

`kind` is `walk`, `run`, `static_activity`, `stationary`, `unknown`,
`walk_irregular`, `run_irregular`, `still_irregular`, `phone_resting`, or
`transport`. `activity` is the underlying coarse activity class.
Add `activeMotion=1` to accept the updated history algorithm
`iphone-feature-temporal-v3`. It can also return `kind: "active_motion"`,
`activity: "unknown"` and `reason: "strong_phone_motion"`.
The fallback requires four consecutive usable five-second observations,
including three strong slots and a strong final slot. Recent travel evidence
blocks this fallback. Classified transport also blocks it for up to two
minutes, unless credible GPS stops or repeated gait provide earlier evidence
of a change. Only evidence measured before the end of a slot affects it.
Omitting the parameter preserves the existing kind and reason vocabulary.

An invalid history range returns HTTP 400, an authorization failure 401,
and storage failure or archive saturation 503.

## History summary

`GET /api/v1/phone-activity/summary`

```text
edges=1800000055000,1800000060000,1800000069000
```

Pass one comma-separated `edges` parameter with 2 to 193 strictly increasing
UTC epoch millisecond values. Adjacent edges describe a half-open interval.
Unequal widths are supported. The maximum span is 48 hours. Encode the
parameter with the client's usual URL encoding.
Add `activeMotion=1` to include active movement in the duration totals,
using the same classification as `history`.

```json
{
  "schemaVersion": 1,
  "algorithm": "iphone-feature-temporal-v2",
  "coverage": { "from": 1800000055000, "to": 1800000069000 },
  "bins": [
    {
      "start": 1800000055000,
      "end": 1800000060000,
      "kind": "phone_resting",
      "missingMs": 0,
      "unknownMs": 0
    },
    {
      "start": 1800000060000,
      "end": 1800000069000,
      "kind": null,
      "missingMs": 9000,
      "unknownMs": 0
    }
  ]
}
```

The server returns one bin per requested interval in order, with the original
edges. Coverage has the same meaning as in `history`. `missingMs` includes
gaps and time outside coverage. `unknownMs` measures slots classified as
`unknown`. Both count in the full bin duration.

A kind is returned when it occupies more than half the bin duration. If
several resolved kinds together cover at least half without a majority, the
result is `mixed`. The result is `null` when there is too little evidence for
an icon. For example, five seconds of walking and 55 seconds of missing data
yield `null` in a 60-second bin.

When the chart pans or zooms, convert each visible cell boundary through its
time scale and send the new edges. Draw the returned kind. Cancel superseded
requests and discard late responses for other edges. Server-side cancellation
stops additional archive page reads and allows already shared loads to finish.
Invalid edges return HTTP 400. Authentication, cache headers, and storage
errors follow the other activity endpoints.

## Server behavior

The server uses original measurement times to correlate motion and GPS.
One AAPS installation stream can span successive phones. Device and session
boundaries stop GPS evidence from spanning an inferred replacement. The
service preserves measured altitude and discards contradictory heights at
the same timestamp. Transport classification uses the existing horizontal
GPS model. The response contains no raw observations or coordinates.

The current decision uses up to 120 seconds of activity input. Freshness
is limited by the original evidence, at most 30 seconds. Replacing a valid
known kind is subject to a 30-second cooldown within a source epoch. After
expiry, invalidation or an unknown result, fresh supported evidence can be
published immediately. Immediate recovery keeps any open cooldown deadline.
Historical replay only uses measurements made before the end of the slot.
Newly written or revised records appear on
refresh. Recent reads share a five-second storage refresh. History replays
fixed UTC pages with up to ten minutes of preceding context. Older pages
are cached for one minute.

Run the focused synthetic route and storage checks with the repository's
locked dependencies.

```sh
npx --no-install mocha tests/api.phone-activity*.test.js
```

The MongoDB test runs against an isolated loopback test database supplied
by the CI environment.
