# AAPS phone activity API

Nightscout classifies phone activity from existing AAPS v4 motion and v2
location documents in `devicestatus`. The API is shared by Sugar Glass,
Nightscout web, and other clients. Use the same Nightscout access token or
authorization header as for other requests. A valid credential with
`api:devicestatus:read` is required. Responses are private and uncached.

## Movement profile

Append `movement=1` to `/current`, `/history`, and `/summary` for
`phone-movement-v4`. Existing requests retain their prior contracts,
including the `activeMotion=1` history and summary option.

Current and retrospective classifications use the same fixed UTC history
page and base classifier. Gait and motion bands use up to a minute of
consecutive slots.

An observed but unresolved current slot can continue a compatible,
confirmed non-travel class. Support decays to 0.35 at 90 seconds from the
last direct measurement and the class is withdrawn below 0.35. Current
may continue through a short reported gap or one Android STILL conflict
when accelerometer data remains compatible with the previous class.
A new classified slot replaces the previous state immediately. Repeated
sensor conflicts, conflicting copies of the same slot, opposing movement,
travel evidence and source changes end continuation. A new physical
measurement can confirm that the connection is live even when its
sensors disagree. A missing slot, a conflicting copy and a repeated
receipt cannot renew it. During a reported gap the response uses the
last eligible measured slot and receipt. A class can therefore expire
without either timestamp moving. A direct observation with no later
report uses the receipt deadline. Travel requires fresh GPS support at
classification time. A credible stop after the measurement or a GPS
source change revokes the travel observation.

History can refine an unresolved observed interval when the same direct
class brackets it within 20 seconds and all intervening slots support
continuity. History leaves gaps and conflicting slots unresolved. A trace
can therefore be clarified across UTC pages.
Current replies use only causal inference and keep the latest measured
and first receipt times distinct from the supporting observation.

Inferred slots can include an optional `inference` object. For
`method: "continuity"`, `evidenceAt` is the original class measurement
and `weight` is an uncalibrated score. For `method: "fixed_lag"`,
`evidenceAt` and `confirmedAt` are the previous and following direct
measurements. The kind and reason vocabulary stays the same.

| Kind | Evidence |
| --- | --- |
| `walk`, `run` | Two supported consecutive gait slots. |
| `walk_irregular`, `run_irregular` | Two qualified bouts separated by measured quiet, movement in place, or another gait in the preceding minute. |
| `motion_low`, `motion_moderate`, `motion_high` | Device centered RMS of at least 0.2, 2, or 6 m/s² respectively in three of four usable slots, including the latest slot. |
| `stationary` | Little measured movement and unknown posture. |
| `phone_resting` | Sustained quiet device signature. |
| `vehicle`, `bicycle` | Corroborated Android activity or an enter event, with independent GPS movement. |
| `transport` | Travel evidence with unresolved mode. |
| `unknown` | Insufficient or conflicting measured evidence. |

The three bands describe device motion. Body placement can affect the
result, and a phone left on a table conveys only that the phone is still.
The bands do not measure exertion, energy expenditure, or glucose response.
Transport evidence suppresses generic movement when the mode is uncertain.
New vehicle observations can use a corroborating GPS measurement up to
75 seconds old within its original source epoch and without contrary evidence.

`GET /api/v1/phone-activity/current?movement=1` returns schema version 2.
`serverTime` records the response time. A non-null `current` observation
has `receivedAt` for its first server receipt and `measuredAt` for its
original measurement. Use measurement time to place observations on the
chart. At three minutes after first receipt the response is `stale` with
`current: null`. Repeated observations do not refresh that deadline.
Observations arriving three minutes late or more cannot restore activity
connection. A delayed report from a replaced phone can update its past
segment. Disabled sharing clears current data.

History and summary retain schema version 1. Band slots have reason
`device_motion_band` and keep the underlying coarse `activity`.
Summary bins include `movementMs` with durations for `low`, `moderate`,
and `high` motion bands. Gait, missing, and unresolved slots do not
contribute to those three durations. The durations are available even
when one activity does not describe the whole bin.
Vehicle and unresolved travel also count together toward a generic
transport majority. Cycling is kept distinct.

### Detailed movement display

Use `movement=1&breakdown=1` on the same three routes. This opt-in uses
the v4 classifier, schema versions, credentials and freshness rules.

- A fresh unclassified current observation has `status: "unknown"` and
  `current.kind: null`. Its original timestamps preserve the connection
  state. History uses `kind: null` for unclassified five-second slots.
  A class confirmed by temporal inference is returned with its `inference`
  metadata in either route.
- Each summary bin includes `kindMs`, a sparse object with the exact
  milliseconds assigned to each class inside the bin. For a minute split
  evenly between walking and a vehicle, `kind` is `null` and `kindMs` is
  `{"walk":30000,"vehicle":30000}`. Chart clients can present those actual
  classes and durations.
- `kind` names a majority class when one exists, including the merged
  vehicle/transport majority. Otherwise it is `null`. `kindMs` keeps the
  individual classes. Its durations plus `unknownMs` and
  `missingMs` equal the bin duration. The corresponding three band totals
  are also reported as `movementMs`.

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

## Measured motion signal

`GET /api/v1/phone-activity/signal` exposes the AAPS feature
`accelerometer.features.centeredRmsMps2` in m/s². It uses the same
`api:devicestatus:read` permission, `private, no-store` policy, 48-hour
horizon, source selection and disabled-sharing fence as history.

Pass either `from` and `to` (up to 3 hours), or `edges` (2 to 193
strictly increasing values across up to 48 hours). All ranges are half-open
and use UTC epoch milliseconds. The server stops traversing archive pages
when a request is abandoned. The normal HTTP 400, 401 and 503 rules apply.

Both modes return `schemaVersion: 1`, `unit: "m/s²"` and `coverage`.
Coverage clips the requested times to the latest 48 hours and the current
server time. It is `null` outside that horizon. It describes the time range
the endpoint can serve. Actual measurement coverage is reported separately.

With `from=1800000050000&to=1800000060000`, a synthetic response is:

```json
{
  "schemaVersion": 1,
  "unit": "m/s²",
  "coverage": { "from": 1800000050000, "to": 1800000060000 },
  "from": 1800000050000,
  "to": 1800000060000,
  "slots": [
    {
      "start": 1800000050000,
      "end": 1800000055000,
      "measuredAt": 1800000054960,
      "rmsMps2": 1.25,
      "sampleCoverage": 1
    }
  ],
  "gaps": [{ "from": 1800000055000, "to": 1800000060000 }]
}
```

Slots keep their original five-second boundaries. Clip drawing to coverage.
`measuredAt` is the timestamp of the last accelerometer sample. A later
Android or step event cannot move it. `sampleCoverage` is the fraction of
40 ms sampling cells with a real sample. Only complete, validated
accelerometer slots contribute. Identical copies count once. A disputed
slot, a partial measurement or an absent slot produces a gap inside
coverage. A genuine RMS of zero remains a valid measurement.

With `edges=1800000050000,1800000060000,1800000070000`, the same records
produce these `bins` when the request is within the available time horizon:

```json
[
  {
    "start": 1800000050000,
    "end": 1800000060000,
    "meanRmsMps2": 1.25,
    "maxRmsMps2": 1.25,
    "measuredMs": 5000,
    "missingMs": 5000
  },
  {
    "start": 1800000060000,
    "end": 1800000070000,
    "meanRmsMps2": null,
    "maxRmsMps2": null,
    "measuredMs": 0,
    "missingMs": 10000
  }
]
```

The response includes every requested bin in order. The mean weights each
five-second RMS by its time overlap with the covered portion of the bin.
The maximum uses the same contributing slots. `measuredMs` counts the
interval covered by eligible slots. It does not estimate accelerometer
uptime. `measuredMs + missingMs` equals the full bin width. Both RMS
values are null when `measuredMs` is zero. Draw partial bins separately so
the line does not imply continuity across unseen measurements.

The signal measures device acceleration, including changes when the phone
rotates or vibrates. It can coexist with walking or vehicle classifications
at the same time. The endpoint contains no raw sensor samples, GPS values
or device identifiers. It does not change the activity classifier.

### Current signal

`GET /api/v1/phone-activity/signal/current` returns the latest valid RMS
anchor and its five 36-second bins in one read. The response contains
`schemaVersion: 1`, `unit: "m/s²"`, `serverTime`, `measuredAt`, and
`bins`. Each bin follows the same format as the `edges` response above.
The last bin ends at the original accelerometer `measuredAt`. With no
eligible sample younger than 60 seconds, or after sharing is disabled,
`measuredAt` is `null` and `bins` is empty. Authorization and caching
rules are the same as for `/signal`.

The Nightscout browser can send `browserStatusOnly: true` when
authorizing its Socket.IO connection and requesting `loadRetro`. The
browser receives its normal statuses without the raw phone activity or
location reports. Other sockets keep the default view. Browser activity
and RMS continue to use the activity endpoints.

AndroidAPS can pass `excludePhoneTelemetry=1` to
`GET /api/v3/devicestatus/history/<cursor>` for a device status view
without the separate AAPS motion or location reports. Nightscout applies
the filter before the page limit. Authorization and the response shape
are unchanged. Insertions and tombstones in other device streams remain
visible. Clients reading motion or location use the default history view.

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
