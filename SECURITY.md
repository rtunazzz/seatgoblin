# Security

SeatGoblin holds provider sessions, a Discord webhook URL, and card details you supply at booking time. Nothing here is stored on a server; everything lives on the machine you run it on.

## What is stored

| Data | Where | Protection |
|---|---|---|
| Provider sessions (cookies/tokens) | `<config dir>/<provider>.session.json` | written `0600`, gitignored, never contains a password |
| Card number | the booking process only | passed from the environment, never written or logged; logs keep the last four digits |
| Discord webhook URL | the environment | read by name from config, never logged or written to disk |
| `config.json` | your repo or config dir | may name session files and webhook env vars; gitignored |

`state.json`, `status.json`, `*.log`, `data/`, and `.env*` are gitignored for the same reason. `.env.example` is the only committed template and holds no values. `status.json` is also written `0600`; its versioned allowlist contains operational counts, health, and timestamps only—never raw errors, response bodies, config, URLs, booking tokens, cookies, paths, or secrets.

## Reporting a vulnerability

Open a private advisory: **Security → Report a vulnerability** on <https://github.com/rtunazzz/seatgoblin/security/advisories/new>.

Do not open a public issue for anything involving a bypass of the checkout confirmation, a leaked session or card value, or a request that could move money unexpectedly.

## What is not a vulnerability

- A restaurant or platform changing its markup, endpoints, or anti-bot rules. That breaks the watcher; it is not a security bug.
- Card declines, 3-D Secure, or a provider refusing a booking.
- ToS questions about automating a site. That is a choice for whoever runs it.