// The hosted page a friend manages their alerts on. Server-rendered and
// usable without JavaScript; the one nonce'd script only fills in the
// browser's location. Every dynamic value is escaped at its HTML sink.
import { escapeHTML as esc } from "./html.mjs";
import { MAX_PARTY, WEEKDAYS } from "./targets.mjs";
import { qrSvg } from "./qr.mjs";
import { MAX_AREAS, MAX_DAYS_AHEAD, MAX_RADIUS_KM, MAX_RESTAURANTS } from "./host-store.mjs";

const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

// The docs site's palette and type (docs/assets/site.css).
const STYLE = `
:root{--bg:#fbfcfa;--panel:#f1f5f1;--text:#17211c;--muted:#5c6b63;--border:#dde5df;--accent:#1d7a45;--danger:#b3261e;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#0e1512;--panel:#15201b;--text:#e4ece7;--muted:#93a69b;--border:#24332c;--accent:#7be495;--danger:#ff9b8f}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent);text-underline-offset:2px}
.top{display:flex;align-items:center;gap:10px;max-width:640px;margin:0 auto;padding:14px 16px;border-bottom:1px solid var(--border);font-weight:750;font-size:19px}
.top svg{width:32px;height:32px}
main{max-width:640px;margin:0 auto;padding:8px 16px 48px}
h1{font-size:28px;line-height:1.2;margin:20px 0 6px;letter-spacing:-.01em}
h2{font-size:20px;line-height:1.25;margin:0 0 4px}
h3{font-size:16px;margin:18px 0 4px}
p{margin:6px 0}
.lead{color:var(--muted);margin-bottom:8px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:16px;margin:18px 0}
.muted{color:var(--muted);font-size:14px}
label{display:block;font-weight:600;margin:14px 0 4px}
.hint{display:block;font-weight:400;color:var(--muted);font-size:14px}
input,select{width:100%;font:inherit;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text)}
input:focus,select:focus{outline:2px solid var(--accent);outline-offset:1px}
button,.button{display:inline-block;font:inherit;font-weight:650;padding:10px 18px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:var(--bg);text-decoration:none;cursor:pointer;margin-top:14px}
.secondary{background:none;color:var(--accent)}
.small{min-height:44px;padding:8px 14px;font-size:14px;margin:0}
.row{display:flex;gap:12px}.row>div{flex:1;min-width:0}
fieldset{border:0;padding:0;margin:14px 0 0}legend{font-weight:600;padding:0;margin-bottom:6px}
.days{display:flex;flex-wrap:wrap;gap:6px}
.days label{display:flex;align-items:center;gap:6px;margin:0;font-weight:500;padding:6px 10px;border:1px solid var(--border);border-radius:999px;background:var(--bg)}
.days input{width:auto;margin:0}
.entries{list-style:none;padding:0;margin:8px 0 0}
.entries li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--border)}
.entries strong{display:block}
.entries form{flex:none}
.empty{color:var(--muted);margin:8px 0}
.error,.notice{border-radius:8px;padding:10px 12px;margin:12px 0}
.error{border-left:4px solid var(--danger);background:color-mix(in srgb,var(--danger) 10%,transparent);color:var(--danger)}
.notice{border-left:4px solid var(--accent);background:color-mix(in srgb,var(--accent) 10%,transparent)}
.topic{font:15px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:6px 8px}
.qr{width:184px;height:184px;display:block;margin:8px 0;border-radius:6px}
.actions{display:flex;flex-wrap:wrap;gap:0 10px;align-items:center}
details{margin-top:14px}summary{cursor:pointer;color:var(--accent);font-weight:600}
ol{padding-left:20px;margin:8px 0}li+li{margin-top:4px}
@media (min-width:700px){.top,main{max-width:680px}}
`;

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" aria-hidden="true"><path d="M150 230 L96 108 L216 176 Z" fill="#3FB36B"/><path d="M362 230 L416 108 L296 176 Z" fill="#3FB36B"/><path d="M256 128 C356 128 404 188 404 260 C404 340 344 384 256 384 C168 384 108 340 108 260 C108 188 156 128 256 128 Z" fill="#7BE495"/><ellipse cx="204" cy="264" rx="34" ry="40" fill="#F4F1DE"/><ellipse cx="308" cy="264" rx="34" ry="40" fill="#F4F1DE"/><circle cx="212" cy="274" r="14" fill="#10231A"/><circle cx="316" cy="274" r="14" fill="#10231A"/><path d="M256 286 L238 316 L274 316 Z" fill="#2A8F57"/><path d="M180 332 Q256 392 332 332" stroke="#10231A" stroke-width="18" fill="none" stroke-linecap="round"/><path d="M236 352 L236 376 L276 376 L276 352 Z" fill="#F4F1DE"/><rect x="72" y="392" width="368" height="32" rx="16" fill="#F2C14E"/></svg>`;

// Fills the coordinates from the browser; without it, they are typed in.
const LOCATE = `
const button = document.getElementById("locate");
const status = document.getElementById("locate-status");
if (button && navigator.geolocation) {
  button.hidden = false;
  button.addEventListener("click", () => {
    status.textContent = "Finding you…";
    navigator.geolocation.getCurrentPosition((position) => {
      document.getElementById("latitude").value = position.coords.latitude.toFixed(5);
      document.getElementById("longitude").value = position.coords.longitude.toFixed(5);
      status.textContent = "Got it.";
    }, () => {
      status.textContent = "Your browser didn't share your location. Type it in below instead.";
    }, { timeout: 15000 });
  });
}`;

const form = (action, csrf, inner) => `<form method="post" action="${action}"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}</form>`;
const errorBox = (error, where) => (error?.form === where ? `<p class="error" role="alert">${esc(error.message)}</p>` : "");
// The field a refusal names, so the friend lands on it.
const focus = (error, where, field) => (error?.form === where && error.field === field ? " autofocus" : "");
const removeButton = (csrf, entry) => form("/remove", csrf, `<input type="hidden" name="id" value="${esc(entry.id)}"><button class="secondary small" type="submit" aria-label="Remove ${esc(entry.name)}">Remove</button>`);

function alertsSection(model) {
  const { alerts, csrf, error } = model;
  let body;
  if (alerts.kind === "ntfy") {
    body = `<p>Alerts arrive as phone notifications through <strong>ntfy</strong>, a free app.</p>
<p class="muted">Your private alert channel:</p><p class="topic">${esc(alerts.topic)}</p>
<ol><li>Install ntfy from the <a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy">Play Store</a> or the <a href="https://apps.apple.com/app/ntfy/id1625396347">App Store</a>.</li>
<li>In the app, tap <strong>+</strong> and enter the channel name above${alerts.server ? `, with <strong>${esc(alerts.server)}</strong> as the server` : ""}. On Android you can tap <strong>Open in the ntfy app</strong> instead.</li></ol>
<div class="actions"><a class="button" href="${esc(alerts.web)}">Open your channel</a><a class="button secondary" href="${esc(alerts.app)}">Open in the ntfy app (Android)</a></div>
<p class="muted">Open your channel works on any phone or computer: it shows your alerts in the browser.</p>
${qrSvg(alerts.web, "QR code of your channel's web page")}
<p class="muted">On a computer? Scan this with your phone's camera to open your channel's web page there.</p>
<p class="muted">Anyone with the channel name can read your alerts, so keep it to yourself.</p>`;
  } else if (alerts.kind === "discord") {
    body = `<p>Alerts go to your <strong>Discord</strong> channel (webhook ending in <code>${esc(alerts.masked)}</code>).</p>
${form("/alerts/ntfy", csrf, `<button class="secondary" type="submit">Use phone notifications (ntfy) instead</button>`)}`;
  } else {
    body = `<p>First, choose where your alerts go. Phone notifications through the free <strong>ntfy</strong> app are the easiest.</p>${form("/alerts/ntfy", csrf, `<button type="submit">Get alerts on my phone</button>`)}`;
  }
  const test = alerts.kind ? form("/alerts/test#alerts", csrf, `<button class="secondary" type="submit">Send a test alert</button>`) : "";
  const discord = `<details${error?.form === "alerts" ? " open" : ""}><summary>${alerts.kind === "discord" ? "Use a different Discord channel" : "Send alerts to Discord instead"}</summary>
${form("/alerts/discord#alerts", csrf, `<label for="webhook">Discord webhook link<span class="hint">In Discord: channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.</span></label>
<input id="webhook" name="webhook" type="url" inputmode="url" autocomplete="off" placeholder="https://discord.com/api/webhooks/…" required${focus(error, "alerts", "webhook")}>
<button type="submit">Use this channel</button>`)}</details>`;
  return `<section class="card" id="alerts"><h2>Where your alerts go</h2>${errorBox(error, "alerts")}${body}${test}${discord}</section>`;
}

function restaurantsSection(model) {
  const { restaurants, csrf, error, values, timezones, sites, zonedSites } = model;
  const v = values.restaurant ?? {};
  const list = restaurants.length
    ? `<ul class="entries">${restaurants.map((r) => `<li><div><strong>${esc(r.name)}</strong><span class="muted">${esc(r.summary)}</span></div>${removeButton(csrf, r)}</li>`).join("")}</ul>`
    : `<p class="empty">You aren't watching any restaurants yet.</p>`;
  const checked = new Set(v.weekdays ?? []);
  const add = restaurants.length >= MAX_RESTAURANTS
    ? `${errorBox(error, "restaurant")}<p class="muted">That's the most this page watches (${MAX_RESTAURANTS}). Remove one to add another.</p>`
    : `<h3 id="add-restaurant">Watch a restaurant</h3>${errorBox(error, "restaurant")}${form("/restaurants/add#add-restaurant", csrf, `
<label for="url">Link to the restaurant's booking page<span class="hint">Copy it from the address bar on ${esc(sites.join(", "))}.</span></label>
<input id="url" name="url" type="url" inputmode="url" autocomplete="off" required value="${esc(v.url)}"${focus(error, "restaurant", "url")}>
<label for="name">Name for your alerts<span class="hint">e.g. "Sushi place". Needed when the link only has a number in it.</span></label>
<input id="name" name="name" maxlength="80" value="${esc(v.name)}"${focus(error, "restaurant", "name")}>
<div class="row"><div><label for="party">People</label><input id="party" name="party" type="number" inputmode="numeric" min="1" max="${MAX_PARTY}" required value="${esc(v.party ?? "2")}"${focus(error, "restaurant", "party")}></div>
<div><label for="days">Days ahead</label><input id="days" name="days" type="number" inputmode="numeric" min="1" max="${MAX_DAYS_AHEAD}" required value="${esc(v.days ?? "30")}"${focus(error, "restaurant", "days")}></div></div>
<fieldset><legend>Which days <span class="hint">Leave all unticked for any day.</span></legend><div class="days">${WEEKDAYS.map((day) => `<label><input type="checkbox" name="weekdays" value="${day}"${checked.has(day) ? " checked" : ""}>${DAY_NAMES[day]}</label>`).join("")}</div></fieldset>
<div class="row"><div><label for="after">Earliest time</label><input id="after" name="after" type="time" value="${esc(v.after)}"${focus(error, "restaurant", "after")}></div>
<div><label for="before">Latest time</label><input id="before" name="before" type="time" value="${esc(v.before)}"${focus(error, "restaurant", "before")}></div></div>
<details${error?.field === "timezone" ? " open" : ""}><summary>More options</summary><label for="timezone">The restaurant's time zone<span class="hint">Only ${esc(zonedSites.join(" and "))} need this; the others know their own. Automatic means Japan time.</span></label>
<select id="timezone" name="timezone"${focus(error, "restaurant", "timezone")}><option value="">Automatic</option>${timezones.map((zone) => `<option${zone === v.timezone ? " selected" : ""}>${esc(zone)}</option>`).join("")}</select></details>
<button type="submit">Watch this restaurant</button>`)}`;
  return `<section class="card" id="restaurants"><h2>Your restaurants</h2><p class="lead">You get an alert when a table opens that fits your dates, times and group.</p>${list}${add}</section>`;
}

function offersSection(model) {
  const { offers, csrf, error, values } = model;
  const v = values.offer ?? {};
  const list = offers.length
    ? `<ul class="entries">${offers.map((o) => `<li><div><strong>${esc(o.name)}</strong><span class="muted">${esc(o.summary)}</span></div>${removeButton(csrf, o)}</li>`).join("")}</ul>`
    : `<p class="empty">You aren't watching any area yet.</p>`;
  const add = offers.length >= MAX_AREAS
    ? `${errorBox(error, "offer")}<p class="muted">That's the most this page watches (${MAX_AREAS}). Remove one to add another.</p>`
    : `<h3 id="add-offer">Watch an area</h3>${errorBox(error, "offer")}${form("/offers/add#add-offer", csrf, `
<button class="secondary" type="button" id="locate" hidden>Use my location</button> <span id="locate-status" class="muted" aria-live="polite"></span>
<div class="row"><div><label for="latitude">Latitude</label><input id="latitude" name="latitude" inputmode="decimal" required placeholder="50.0755" value="${esc(v.latitude)}"${focus(error, "offer", "latitude")}></div>
<div><label for="longitude">Longitude</label><input id="longitude" name="longitude" inputmode="decimal" required placeholder="14.4378" value="${esc(v.longitude)}"></div></div>
<p class="muted">On a map app, press and hold a spot to see its two numbers.</p>
<div class="row"><div><label for="radius">Distance (km)</label><input id="radius" name="radius" type="number" inputmode="decimal" min="0.1" max="${MAX_RADIUS_KM}" step="0.1" required value="${esc(v.radius ?? "3")}"${focus(error, "offer", "radius")}></div>
<div><label for="price">Max price (Kč)<span class="hint">Optional</span></label><input id="price" name="price" type="number" inputmode="numeric" min="1" value="${esc(v.price)}"${focus(error, "offer", "price")}></div></div>
<label for="area-name">Name for your alerts<span class="hint">Optional, e.g. "Near work".</span></label>
<input id="area-name" name="name" maxlength="80" value="${esc(v.name)}"${focus(error, "offer", "area-name")}>
<button type="submit">Watch this area</button>`)}`;
  return `<section class="card" id="offers"><h2>Food offers near you</h2><p class="lead">Surplus food from Czech cafés, bakeries and shops at a discount, through <a href="https://shop.nesnezeno.eco">Nesnězeno</a>. You get an alert when a new offer shows up or comes back in stock nearby.</p>${list}${add}</section>`;
}

/** The friend's page. */
export function renderPage(model) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Your alerts · SeatGoblin</title><style nonce="${model.nonce}">${STYLE}</style></head><body>
<div class="top">${ICON}SeatGoblin</div>
<main>
<h1>Hi ${esc(model.name)}</h1>
<p class="lead">Pick the restaurants and food offers you care about. SeatGoblin checks them every few minutes and pings you when something opens up.</p>
${model.notice ? `<p class="notice" role="status">${esc(model.notice)}</p>` : ""}
${alertsSection(model)}
${restaurantsSection(model)}
${offersSection(model)}
<p class="muted">Keep your invite link somewhere safe: it's how you get back here on another phone or browser, and nobody else should have it. A bookmark of this page works on this device only. SeatGoblin only sends alerts; it never books or pays for anything.</p>
</main>
<script nonce="${model.nonce}">${LOCATE}</script>
</body></html>`;
}

/** A short page of its own: the logo, a heading and what to do. */
function shortPage(nonce, inner, head = "") {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">${head}
<title>SeatGoblin</title><style nonce="${nonce}">${STYLE}</style></head><body>
<div class="top">${ICON}SeatGoblin</div><main>${inner}</main></body></html>`;
}

/** On to `href`: by itself when `refresh`, else when the friend presses the link. */
export function renderContinue(nonce, href, refresh = true) {
  return shortPage(nonce, `<p><a href="${esc(href)}">Continue to your alerts</a></p>`, refresh ? `<meta http-equiv="refresh" content="0;url=${esc(href)}">` : "");
}

/** An invite link opened in a browser already signed in as someone else: nothing changes unless they ask. */
export function renderSwitch({ nonce, csrf, current, next, invite }) {
  return shortPage(nonce, `<h1>You're signed in as ${esc(current)}</h1>
<p class="lead">This link is ${esc(next)}'s. Switch this browser to ${esc(next)}'s alerts?</p>
${form("/switch", csrf, `<input type="hidden" name="invite" value="${esc(invite)}"><button type="submit">Switch to ${esc(next)}</button>`)}
<p><a href="/">Stay as ${esc(current)}</a></p>`);
}

/** A switch to a link that stopped working: the friend stays who they are. */
export function renderDeadInvite(nonce, current) {
  return shortPage(nonce, `<h1>That invite link no longer works</h1>
<p class="lead">You're still signed in as ${esc(current)}. Ask whoever invited you for a new link.</p>
<p><a href="/">Back to your alerts</a></p>`);
}

/** For a browser whose sign-in was replaced or revoked. */
export function renderGone(nonce) {
  return shortPage(nonce, `<h1>Open your invite link again</h1>
<p class="lead">This browser's sign-in no longer works. Open the invite link you were sent. If that doesn't work either, ask whoever invited you for a new one.</p>`);
}
