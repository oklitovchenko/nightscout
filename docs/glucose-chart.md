# Glucose chart

CGM readings use a monotone D3 curve in both the main chart and overview,
independently of orientation. Before drawing, each valid segment uses a
centered three-minute moving average (90 seconds on either side), followed
by monotone interpolation.
The first and last readings stay unchanged, including the live endpoint.
Sparse five-minute readings therefore retain their original values.
This display filter reduces minute-to-minute jaggedness; it can soften
short excursions. Curve colors and the warning halo follow the displayed
values; current readings, alarms and tooltips retain measured values.
Gaps longer than ten minutes, invalid values,
and sensor-error values below 39 mg/dL break the line. An isolated reading
remains a point rather than disappearing.

The gradient follows time along the curve using the existing theme colors.
Transitions are centered on threshold crossings of the rendered monotone
curve in the active chart scale. Each fade spans at most
fifteen seconds on either side and shrinks for shorter color runs. Full
yellow therefore remains between transitions, including jumps across two
thresholds. HSL intermediate stops keep transitions bright.
In the Colors theme, transitions into red finish at the threshold crossing;
transitions out begin there. Even short very low or very high excursions
therefore retain their full red interval. At wide time ranges, a short
excursion can still occupy less than one pixel; zoom in to inspect it.
The Colors theme uses red below 3 mmol/L, orange from there to the lower
target, and green inside the target range. Above the upper target it uses
yellow until +2 mmol/L, orange from +2 through +4 mmol/L, and red above +4.
These display bands do not diagnose severe hypoglycemia or ketoacidosis;
the latter cannot be determined from glucose alone.
The offsets use the existing mg/dL conversion constant,
independently of display units. This applies to both glucose charts;
alarm thresholds and treatment data are unchanged. Default remains gray,
and the colorblind-friendly theme retains its existing palette.
A soft halo behind the main line highlights readings outside the target
range. It shares the gradient and is clipped to the plot.

Meter readings, raw readings, treatments and forecasts retain their markers.
Hovering near the main line shows the nearest original reading. The overview
retains its selected-range emphasis through a clipped overlay rather than
a mask on the history layer. Its black background and half-opacity
colors and labels keep it quieter than the main chart in both orientations.
The SVG renderer sets its own black fill and dimming, so inherited page
colors or unavailable overview stylesheet rules cannot turn it white.
The main page declares its supported color schemes so Android WebView
can honor page styling instead of algorithmically recoloring the SVG.
The declaration is page-scoped; other application pages are unchanged.
Changing units or scale redraws the same filtered line. Smoothing does not
modify stored data, current glucose, deltas, alarms, forecast points or
treatment anchors.

The renderer compresses repeated gradient stops and uses one blurred path
for all visible segments. Normal CGM samples do not each create a separate
SVG marker or hover target.

Focused regression checks:

```sh
npx mocha tests/client-core/glucose-line.test.js \
  tests/client-core/chart-*.test.js --exit
```

Before release, inspect a synthetic Docker dataset in both orientations,
including a data gap, low/high excursions, tooltips and range changes.
A browser preview does not establish long-running kiosk stability.

## Bolus badges

Visible bolus doses use unfilled rounded fuchsia rectangles with larger
bold white numbers without a unit suffix. A soft halo follows each outline.
A translucent black SVG underlay dims chart strokes inside each badge,
including shared sums, while leaving text sharp and the outline hollow.
It does not depend on CSS backdrop filters on older kiosk browsers.
Each original event retains a dot and a strictly vertical connector at its
original time. Captions first use free vertical space without overlapping
other badges. When space is exhausted, nearby captions merge into a
`Σ` sum, keeping a separate connector for every included event,
including events with identical timestamps. Grouping is recomputed in
screen pixels when zooming or resizing; records and doses are unchanged.
Shared captions list original times and doses in a native hover title and
cannot be dragged as if they represented a single treatment. Individual
anchor tooltips and edit gestures remain attached to the original events.
Labels sit above or below the curve and reserve space for carb labels and
forecasts. Placement derives narrow bounds from the same D3 Bezier curves
used for the smoothed line in the active scale. The bounds include stroke
padding and are cached until the rendered paths or plot size change.
No native SVG path-length or point queries run during caption placement.
This keeps curve avoidance available on slower browsers without blocking
their main thread. Placement avoids strokes where space allows.
Disconnected paths retain their gaps. In a fully packed plot labels use
the least obstructed vertical
position. A shared mask keeps connectors outside captions and carb labels.
Very small plots retain ordinary treatment markers. Hidden small-dose
labels retain their configured behavior.

Bolus layout does not change plot height or the glucose scale.
The overview retains its dimmed glucose curve. Badge layout is recomputed
when the main chart redraws after changing its time range or size.

## Landscape summary

The summary reserves a bounded area above the chart. Clock and glucose
share a fitted font size and are centered within their own boxes. Plugin
pills wrap into a narrower column using the full summary height, including
the space between the reading details and chart. Clock and glucose grow
to their available width and height. Pills shrink to the central area;
extra-long content scales down without extending into the plot. The time
range stays under the clock. Larger delta and reading-age pills share a
row under glucose, fitting their combined width without changing the
range-control font.
Central status pills use reduced opacity to keep attention on the clock
and glucose at night; delta and reading age retain their full intensity.
Existing plugin DOM nodes and event handlers remain in place. Portrait
layout clears the landscape positioning and sizing overrides.

The browser build identity includes the JavaScript bundle, main
stylesheet and main-page template. Versioned asset URLs also invalidate
cached styles when only CSS changes in a later release.

The overview reuses its geometry when entry coordinates, colors, thresholds,
scale domains and ranges, plot height and context element are unchanged.
Range highlighting still updates on every call. Status ingestion, forecasts,
plugins, alarms and the focus chart retain their normal update paths.

When forecast points are visible, the focus time scale keeps the current
or historical divider at 65% of plot width. Basals, labels, glucose colors
and masks use that same projection; the overview keeps its own time scale.
