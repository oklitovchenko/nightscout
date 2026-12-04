# Glucose chart

CGM readings use a monotone D3 curve in both the main chart and overview,
independently of orientation. The curve passes through the readings without
adding interpolated peaks. Gaps longer than ten minutes, invalid values,
and sensor-error values below 39 mg/dL break the line. An isolated reading
remains a point rather than disappearing.

The gradient follows time along the curve and uses the existing theme colors.
HSL intermediate stops keep transitions bright through yellow rather than
blending green and red into a dark RGB midpoint. The default theme therefore
remains gray; Colors uses green, yellow and red according to the configured
thresholds. A soft halo behind the main line highlights readings outside
the target range. It shares the gradient and is clipped to the plot.

Meter readings, raw readings, treatments and forecasts retain their markers.
Hovering near the main line shows the nearest original reading. The overview
retains its selected-range emphasis through a clipped overlay rather than
a mask on the history layer. Its black background and half-opacity
colors and labels keep it quieter than the main chart in both orientations.
The SVG renderer sets its own black fill and dimming, so inherited page
colors or unavailable overview stylesheet rules cannot turn it white.
Changing units or scale redraws the same source values; smoothing does not
modify stored data.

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
