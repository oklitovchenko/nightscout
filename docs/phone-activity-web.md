# Phone activity on the glucose chart

The web client reads the authenticated
[phone activity API](phone-activity-api.md).
It shows the current classification while its original evidence remains fresh.
Historical activity occupies one row below the focus chart; the overview
remains glucose-only and covers the last 48 hours.

The client requests server summaries for the visible chart cells.
History refreshes at most once a minute; changed ranges cancel old requests.
Hidden pages pause requests.
Expired, disabled or unauthorized current states clear the live indicator;
missing and unknown intervals are not presented as stationary activity.
The activity display does not supply glucose readings or therapy inputs.

Current activity icons are 80×80 pixels, or 144×80 for wide symbols.
History icons remain 40×40 pixels with a two-pixel gap.

IOB and COB use the same typography as the glucose delta and age pills
respectively. The current activity group prefers a column beside the icon
and tries a single row when the column would cover a forecast. Overlap
is the fallback when neither layout fits away from forecast marks.
The forecast area reserves room for the chosen layout and its axis.
The rest of the main plot is available for history.
