# Security

SeatGoblin runs on your machine and keeps everything there. It holds these secrets:

| Data | Where | Protection |
|---|---|---|
| Provider sessions (cookies, tokens) | `<config dir>/<provider>.session.json` | Written `0600` and gitignored. Never a password. |
| Card details | The environment of the checkout process | Never written to disk. Logs keep only the last four digits. |
| Discord webhook URL, Telegram bot token, ntfy publish URL | The environment | The config names only the Discord variable, never a value. Never logged. |
| A hosted friend's Discord webhook or ntfy topic | `<data>/users/<id>/user.json` ([hosted mode](https://rtunazzz.github.io/seatgoblin/hosting/)) | Written `0600`; keep the data directory outside the checkout. Never logged. |

`config.json`, `state.json`, `claims/`, `*.log`, `data/` and `.env*` are gitignored. `.env.example` is the only committed template and holds no values.

## Reporting a vulnerability

Open a private advisory: <https://github.com/rtunazzz/seatgoblin/security/advisories/new>.

Do not open a public issue for a bypass of the checkout confirmation, a leaked session or card value, or anything that could move money unexpectedly.

## Not vulnerabilities

- A platform changing its pages, endpoints or bot defences. That breaks the watcher; open a normal issue.
- Card declines, 3-D Secure, or a provider refusing a booking.
- Whether automating a site is allowed by its terms. That is up to whoever runs it.
