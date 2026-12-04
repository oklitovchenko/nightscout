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

Current activity, IOB and COB captions fit the forecast area and locally
subdue the forecast beneath their text. The forecast divider stays at 65%
of the main plot when forecasts are present, including after zoom changes.
