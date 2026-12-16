# Grafana

What a Grafana shows, read from a workflow or by an agent: which dashboards
there are and what their panels ask, the numbers behind any panel, any query of
a data source Grafana knows, a panel as a picture, which alerts are firing and
why, and the annotations on the timeline - and the three things somebody on
call does there: mark a moment, silence an alert while it is worked on, and
lift the silence again.

Queries go through Grafana, as its own pages send them - so every data source
Grafana reaches is reachable, with Grafana's credentials for it, which never
leave Grafana. Prometheus, Mimir, Loki, PostgreSQL, MySQL, SQL Server and
InfluxDB are asked in their own languages; a panel's queries are run exactly as
the panel has them, whatever its data source.

It brings a connection kind of its own, **Grafana**. Add one with Grafana's
address as its URL, `https://grafana.example.com`, and **Bearer token** with a
service account token (`glsa_...`) as the secret - made under
*Administration -> Users and access -> Service accounts*. Testing the connection
says Grafana's version, the organisation and how many data sources the token
may query. A **Viewer** account reads everything here; the three writes need
**Editor**.

Every call takes the connection first, `grafana`.

| Call | What it does | |
|---|---|---|
| `searchDashboards` | Dashboards by title, tag or folder, with their uid and link | reads |
| `getDashboard` | Its variables, time range and every panel with its queries as written | reads |
| `listDatasources` | The data sources the token may query, and their types | reads |
| `query` | A query in the data source's own language, over a range | reads |
| `panelData` | A panel's own queries, with the dashboard's variables written in - or ones given | reads |
| `renderPanel` | The panel as a PNG, kept in the session for a chat or an upload | reads |
| `listAlerts` | Firing alerts: summary, value, labels, runbook, the dashboard and panel | reads |
| `listAlertRules` | Rules with state, health, last error, query and instances | reads |
| `listSilences` | Silences, what they cover, who made them and when they end | reads |
| `listAnnotations` | The marks on the timeline - deploys, incidents, notes | reads |
| `createAnnotation` | A mark, on a dashboard, a panel or for the whole organisation | **writes** |
| `createSilence` | A silence over label matchers, with a reason, for at most 30 days | **writes** |
| `expireSilence` | Lifts a silence early | **writes** |

A series comes back with its minimum, maximum, mean and last value over every
point, and its points thinned evenly to `maxPoints` (100 unless given); tables
are capped at 200 rows and logs at 200 lines, and each says when it was cut.
Times are written as Grafana writes them - `now-6h`, `now-7d/d` - or as dates.

`panelData` does what the browser does before a panel's queries are sent:
writes the dashboard's variables in - `$instance`, `${job:regex}`, All - at
their current values, or at the ones `variables` gives, `{"instance": "web-3"}`.
A variable the dashboard does not have is left as written, and the answer says
so.

`renderPanel` needs Grafana's image renderer - the *Grafana Image Renderer*
plugin, or a remote rendering service - set up on that Grafana. Without one,
Grafana refuses, the answer says why, and `panelData` reads the same numbers.

Nothing here changes a dashboard, a data source, an alert rule or a contact
point. A silence must name what it silences - matchers that match every alert
are refused - and carry a comment.

It ships a skill, *Looking into a Grafana alert*, with the order to read things
in and what to check before annotating or silencing anything.

## Alerts into a workflow

Grafana can start a workflow when an alert fires. Set the plugin's
`webhookSecret` to a workspace variable holding a secret of your choosing, make
a webhook trigger that authenticates with the function `grafana_verify`, and in
Grafana add a contact point of type **Webhook** with the trigger's URL, and
either:

- under *HMAC signature* (Grafana 12 and later), the same secret, the header
  left as `X-Grafana-Alerting-Signature` and the timestamp header empty, or
- under *Authorization header*, scheme `Bearer` and the secret as credentials.

`grafana_describeNotification` turns what arrived into one flat answer: firing
or resolved, the common labels, and each alert with its summary, value and the
dashboard and panel it belongs to - which `panelData` takes.

Calls run through the server under `NETWORK_REQUEST`, so the installation's
proxy rules govern where they may go. A Grafana with a certificate from a
private authority needs that authority added on the server's Networking page.
