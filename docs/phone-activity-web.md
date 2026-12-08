# Phone activity on the glucose chart

The web client reads the authenticated
[phone activity API](phone-activity-api.md).
It displays the server's current classification, including a compatible
temporal continuation while the server confirms it.
Historical activity occupies one row below the focus chart; the overview
remains glucose-only and covers the last 48 hours.

The client requests server summaries for the visible chart cells.
History refreshes at most once a minute; changed ranges cancel old requests.
Hidden pages pause requests.
After three minutes without a new eligible observation, the live motion
icon becomes a connection indicator. Disabled and unauthorized states
hide it. An unclassified current observation leaves the icon area blank
and retains the receipt deadline.
Revisions of the same current observation use increasing server times.
A conflict can withdraw activity while reporting an earlier trustworthy
receipt, which can only shorten the connection window.
The withdrawn observation stays hidden until a different observation
arrives, even if an older positive result is sent with a new server time.
The activity display does not supply glucose readings or therapy inputs.

When the accelerometer signal endpoint is available, the main chart adds
a compact RMS row above the activity icons. Glucose, RMS and icons use
the same focus time scale. RMS bins cover the visible history through the
same cutoff as the icons and use finer intervals. Bar height shows mean
RMS, with peaks marked above.
The RMS row is one and a half times its former height where the chart has
room. Compact charts retain room for the glucose plot and overview.
Mean RMS also sets a fixed color across zoom levels: gray below 0.2 m/s²,
blue from 0.2, amber from 2, and red from 6. Partial intervals use a faint
fill and a dashed outline. Empty intervals leave gaps, and a measured
zero is a one-pixel bar at the baseline. After a valid signal response,
the row stays visible when the selected window is empty or refreshing
and becomes shorter when the chart has less vertical space. During live
updates, existing RMS bins stay at their original times until the next
response arrives. A new zoom waits for its own interval summaries. Select an
interval for the mean, peak, and measured coverage. The review chart
remains glucose only. A server without the signal endpoint still shows
activity icons.

Current activity icons adapt to the space below the forecast, up to 64 px high.
Full-size history icons are 40×40 pixels with a two-pixel gap.
The icons shrink on short plots. Live refreshes keep the previous icons
at their original times until a response arrives for the current cells.
Human figures use a tighter viewport so they stay legible in paired
history cells. History omits phone resting and intensity-only icons.

The chart uses Sugar Glass artwork. The labeled current activity panel
sits below the forecast and to the right of the two historical rows.
The icon and mini chart fill a rounded frame, with the caption underneath.
When the historical rows are taller, the panel uses their spare height.
The latest measured RMS bar sets the frame glow. Blue is steady below 2 m/s²,
amber pulses slowly from 2, and red pulses faster from 6. The frame is gray
without a current RMS measurement. Reduced-motion settings keep the glow steady.
When there is no forecast space,
the panel has its own row above the overview. IOB and COB stay in the
main plot. The mini chart shows up to five bars across the three minutes ending at
the latest server-validated accelerometer measurement. The server averages
RMS over each 36-second interval, using the same endpoint as the history.
The chart uses the historical intensity colors and leaves gaps empty.
It stays visible for up to one minute after that measurement, independent
of chart zoom.
Cycling has its own bike symbol and the connection mark matches the G2
idle screen. History icons use the chart's time axis. With the detailed
server response, tooltips list each measured class and its duration.
Hover or tap a cell, or use Tab to enter the row
and the arrow keys to move between marked cells. A majority class uses one
icon. Without a majority, a cell with room shows distinct icons for its two
longest measured classes. A narrower cell shows the longest class at a size that
fits the cell. An empty cell has no icon. With older v4 responses, a partial
movement band can still appear with a corner dot when a band lasts at least
15 seconds.

IOB and COB use the same typography as the glucose delta and age pills
respectively. The current activity group prefers a column beside the icon
and tries a single row when the column would cover a forecast. Overlap
is the fallback when neither layout fits away from forecast marks.
The forecast area reserves room for the chosen layout and its axis.
The rest of the main plot is available for history.
