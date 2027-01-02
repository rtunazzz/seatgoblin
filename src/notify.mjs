// Notification targets: Discord, Telegram, ntfy and a browser's page
// notifications (hosted mode's Web Push, webpush.mjs).
//
// A message is the object embed() returns, plus an optional `{ label, url }`
// link button (linkButton in embeds.mjs). The title is plain text. Description,
// field and footer text use one closed inline grammar: **bold**, `code`,
// [label](url) and <t:EPOCH:R> (a relative time). Discord renders it as-is;
// Telegram and ntfy tokenise it with MARKUP.
//
// Discord batches embeds into its per-message limits: 10 embeds and 6000
// characters of embed text. Telegram, ntfy and page notifications send one
// message per embed. A target tells `accepted(i)` once embed i went out.
const MAX_EMBEDS = 10;
const MAX_CHARS = 6000;
const ICON_URL = "https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/icon.png";

export const COLORS = {
  booked: 0x39ff14, // bright green: confirmed reservation
  slot: 0x57f287, // green: a new table or offer
  info: 0x5865f2, // blue: lifecycle and checkout progress
  warn: 0xfee75c, // yellow: degraded or uncertain (waitlist, unconfirmed, check failed)
  action: 0xff9900, // orange: needs you now (3-D Secure, sign-in, unknown payment)
  error: 0xed4245, // red: failure
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every target's URL holds its credential, so an error names the target and a
// status or system code, never an error message or the URL; `status` carries
// the last HTTP status. `redirect: "error"` keeps a post on the host it was
// addressed to (hosted mode's allowlist).
async function post(name, url, init, { attempts = 3, timeoutMs = 15000, redirect = "follow" } = {}) {
  let lastError;
  let status;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { method: "POST", redirect, ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return;
      status = res.status;
      lastError = `HTTP ${res.status}`;
      if (res.status === 429 || (res.status === 503 && res.headers.has("retry-after"))) {
        // Discord answers retry_after, Telegram parameters.retry_after, ntfy the header.
        const body = await res.json().catch(() => ({}));
        const wait = (body?.retry_after ?? body?.parameters?.retry_after ?? Number(res.headers.get("retry-after"))) || 1;
        if (attempt < attempts) await sleep(Math.min(wait * 1000 + 250, 30000));
        continue;
      }
      if (res.status < 500) break;
    } catch (err) {
      lastError = typeof err.code === "string" ? `${err.name} ${err.code}` : err.name;
    }
    if (attempt < attempts) await sleep(2000 * attempt);
  }
  throw Object.assign(new Error(`${name} post failed: ${lastError}`), { status });
}

const json = (body) => ({ headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// Never cuts a surrogate pair in half: a lone surrogate is invalid in the payload.
export function clip(text, max) {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 2]) ? max - 2 : max - 1;
  return `${text.slice(0, end)}…`;
}

// Provider text is unbounded; an embed over Discord's limits fails the whole message.
export function embed({ title, url, description, color = COLORS.error, fields = [], image, footer }) {
  return {
    title: clip(title, 256),
    ...(url ? { url } : {}),
    ...(description ? { description: clip(description, 4096) } : {}),
    color,
    ...(image ? { thumbnail: { url: image } } : {}),
    ...(fields.length ? { fields: fields.slice(0, 25).map((f) => ({ ...f, name: clip(f.name, 256), value: clip(f.value, 1024) })) } : {}),
    timestamp: new Date().toISOString(),
    footer: { text: clip(footer || "SeatGoblin", 2048), icon_url: ICON_URL },
  };
}

const embedChars = (e) =>
  (e.title?.length ?? 0) +
  (e.description?.length ?? 0) +
  e.footer.text.length +
  (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);

/**
 * Posts `embeds` in as few messages as Discord allows. `buttons[i]` is the link
 * button for `embeds[i]` (or null); each message carries the buttons of its own
 * embeds, five to a row.
 */
const discord =
  (webhook, options) =>
  async (embeds, { buttons = [], accepted }) => {
    for (let i = 0; i < embeds.length;) {
      let end = i + 1;
      let chars = embedChars(embeds[i]);
      while (end < embeds.length && end - i < MAX_EMBEDS && chars + embedChars(embeds[end]) <= MAX_CHARS) {
        chars += embedChars(embeds[end++]);
      }
      const links = buttons.slice(i, end).filter(Boolean);
      const components = [];
      for (let r = 0; r < links.length; r += 5) components.push({ type: 1, components: links.slice(r, r + 5) });
      let url = webhook;
      // A webhook that no application owns drops link buttons unless asked to keep them.
      if (components.length) {
        if (!URL.canParse(webhook)) throw new Error("discord post failed: invalid webhook URL");
        const parsed = new URL(webhook);
        parsed.searchParams.set("with_components", "true");
        url = parsed.href;
      }
      await post(
        "discord",
        url,
        json({
          username: "SeatGoblin",
          allowed_mentions: { parse: [] },
          embeds: embeds.slice(i, end),
          ...(components.length ? { components } : {}),
        }),
        options,
      );
      for (let j = i; j < end; j++) accepted?.(j);
      i = end;
    }
  };

// Links were checked where they were built; a sink only refuses a non-web one.
const link = (url) => (/^https?:\/\//.test(url ?? "") && url.length <= 2048 ? url : null);

const MARKUP = /<t:(\d+):R>|\[([^\]\n]*)]\(([^)\s]*)\)|\*\*(.+?)\*\*|`([^`\n]+)`/g;

const UNITS = [
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

/** "in 3 days", as Discord shows <t:EPOCH:R>, at send time. */
export function relativeTime(epoch, now = Date.now()) {
  const seconds = epoch - now / 1000;
  const [unit, size] = UNITS.find(([, n]) => Math.abs(seconds) >= n) ?? UNITS.at(-1);
  return new Intl.RelativeTimeFormat("en").format(Math.round(seconds / size), unit);
}

const escapeHtml = (text) =>
  String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

// Telegram HTML (escaped before any tag wraps it) or plain text for ntfy,
// whose message is not Markdown: a link there keeps only its label.
function render(text, html) {
  const literal = html ? escapeHtml : String;
  const tag = (name, inner) => (html ? `<${name}>${escapeHtml(inner)}</${name}>` : inner);
  let out = "";
  let at = 0;
  for (const match of text.matchAll(MARKUP)) {
    const [token, epoch, label, href, bold, code] = match;
    out += literal(text.slice(at, match.index));
    if (epoch !== undefined) out += literal(relativeTime(Number(epoch)));
    else if (label !== undefined) out += html && link(href) ? `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>` : literal(label);
    else if (bold !== undefined) out += tag("b", bold);
    else out += tag("code", code);
    at = match.index + token.length;
  }
  return out + literal(text.slice(at));
}

// The description cut to at most `keep` characters: back to a line end, which
// no markup token spans, or clipped when its first line is already too long.
function cut(text, keep) {
  const line = text.lastIndexOf("\n", keep - 2);
  if (line > 0) return `${text.slice(0, line)}\n…`;
  return keep > 1 ? clip(text, keep) : undefined;
}

/** Drops trailing fields, then cuts the description, until `size(message)` is at most `max`. */
export function fit(message, max, size) {
  let out = message;
  while (out.fields?.length && size(out) > max) out = { ...out, fields: out.fields.slice(0, -1) };
  // Rendering can grow (escaping) or shrink (markup), so cut in proportion and measure again.
  for (let now; out.description && (now = size(out)) > max;) {
    const keep = Math.min(out.description.length - 1, Math.floor((out.description.length * max) / now));
    out = { ...out, description: cut(out.description, keep) };
  }
  return out;
}

function telegramText(e) {
  const title = escapeHtml(e.title);
  const url = link(e.url);
  return [
    `<b>${url ? `<a href="${escapeHtml(url)}">${title}</a>` : title}</b>`,
    e.description && render(e.description, true),
    ...(e.fields ?? []).map((f) => `<b>${render(f.name, true)}</b>\n${render(f.value, true)}`),
    e.footer?.text && render(e.footer.text, true),
  ]
    .filter(Boolean)
    .join("\n\n");
}

const telegram =
  (token, chatId) =>
  async (embeds, { buttons = [], accepted }) => {
    for (const [i, e] of embeds.entries()) {
      const url = link(buttons[i]?.url);
      await post(
        "telegram",
        `https://api.telegram.org/bot${token}/sendMessage`,
        json({
          chat_id: chatId,
          text: telegramText(fit(e, 4096, (m) => telegramText(m).length)),
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(url ? { reply_markup: { inline_keyboard: [[{ text: buttons[i].label, url }]] } } : {}),
        }),
      );
      accepted?.(i);
    }
  };

// ntfy priority (1–5) and tag by what the colour means.
const NTFY = {
  [COLORS.action]: [5, "rotating_light"],
  [COLORS.slot]: [4, "bell"],
  [COLORS.error]: [4, "x"],
  [COLORS.warn]: [3, "warning"],
  [COLORS.booked]: [3, "white_check_mark"],
  [COLORS.info]: [2, "information_source"],
};

const ntfyText = (e) =>
  [
    e.description && render(e.description, false),
    ...(e.fields ?? []).map((f) => `${render(f.name, false)}: ${render(f.value, false)}`),
    e.footer?.text && render(e.footer.text, false),
  ]
    .filter(Boolean)
    .join("\n\n");

// A JSON publish goes to the server root with the topic in the body.
const ntfy =
  (root, topic, options) =>
  async (embeds, { buttons = [], accepted }) => {
    for (const [i, e] of embeds.entries()) {
      const [priority, tag] = NTFY[e.color] ?? NTFY[COLORS.error];
      const click = link(e.url);
      const action = link(buttons[i]?.url);
      await post(
        "ntfy",
        root,
        json({
          topic,
          title: e.title,
          message: ntfyText(fit(e, 4096, (m) => Buffer.byteLength(ntfyText(m)))),
          priority,
          tags: [tag],
          ...(click ? { click } : {}),
          ...(action ? { actions: [{ action: "view", label: buttons[i].label, url: action }] } : {}),
        }),
        options,
      );
      accepted?.(i);
    }
  };

/**
 * A page notification as the service worker shows it: the title, the text as
 * ntfy shows it, where tapping it goes (the button's link, else the title's),
 * and when it was found, which the service worker shows in the device's own
 * time; within what one push message holds once encrypted.
 */
export function pushMessage(e, button, max) {
  const found = Date.parse(e.timestamp);
  const message = (m) => ({
    title: clip(m.title, 200),
    body: ntfyText(m),
    ...(link(button?.url ?? m.url) ? { url: link(button?.url ?? m.url) } : {}),
    ...(Number.isFinite(found) ? { found } : {}),
  });
  return message(fit(e, max, (m) => Buffer.byteLength(JSON.stringify(message(m)))));
}

// A table or something to act on may wake the phone; the rest waits for it.
const URGENT = new Set([COLORS.slot, COLORS.action, COLORS.booked]);

/**
 * One browser's page notifications: `request(embed, button, urgency, expires)`
 * gives the encrypted post to its push service (null once its address is off
 * the allowlist); `gone()` hears that the service no longer knows it,
 * `failed()` that it refused otherwise, and `delivered()` that it took one.
 */
const push =
  ({ request, gone, failed, delivered }, options) =>
  async (embeds, { buttons = [], expires = [], accepted }) => {
    for (const [i, e] of embeds.entries()) {
      const built = request(e, buttons[i], URGENT.has(e.color) ? "high" : "normal", expires[i]);
      if (!built) throw new Error("push post failed: not a push service");
      try {
        await post("push", built.url, built.init, options);
      } catch (err) {
        if (err.status === 404 || err.status === 410) gone?.();
        else failed?.();
        throw err;
      }
      delivered?.();
      accepted?.(i);
    }
  };

/**
 * Targets as `[{ name, send }]` from a plain spec:
 * `{ discord: webhookUrl, telegram: { token, chatId }, ntfy: publishUrl, push: [device] }`,
 * each optional; a push device is `{ id, request, gone, failed, delivered }` as `push` above takes it.
 * An error names the setting by `labels`, never its value. `options`
 * (`attempts`, `timeoutMs`, `redirect`) apply to every Discord, ntfy and push post.
 */
export function buildTargets(
  { discord: webhook, telegram: chat, ntfy: ntfyUrl, push: devices = [] } = {},
  labels = { telegram: "telegram.token and telegram.chatId", ntfy: "ntfy" },
  options = {},
) {
  const targets = [];
  if (webhook) targets.push({ name: "discord", send: discord(webhook, options) });
  if (chat) {
    if (!chat.token || !chat.chatId) throw new Error(`${labels.telegram} must be set together`);
    targets.push({ name: "telegram", send: telegram(chat.token, chat.chatId) });
  }
  if (ntfyUrl) {
    const url = URL.canParse(ntfyUrl) ? new URL(ntfyUrl) : null;
    const topic = url?.pathname.split("/").at(-1);
    if (!/^https?:$/.test(url?.protocol) || !topic) throw new Error(`${labels.ntfy} must be an http(s) publish URL ending in its topic`);
    url.pathname = url.pathname.slice(0, -topic.length);
    targets.push({ name: "ntfy", send: ntfy(url.href, topic, options) });
  }
  for (const device of devices) targets.push({ name: `push ${device.id}`, send: push(device, options) });
  return targets;
}

/** The config's targets from the environment; an error names the variable. */
export function notifyTargets(cfg, env = process.env) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId, NTFY_URL: ntfyUrl } = env;
  return buildTargets(
    { discord: env[cfg.notify.discordWebhookEnv], telegram: (token || chatId) && { token, chatId }, ntfy: ntfyUrl },
    { telegram: "TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID", ntfy: "NTFY_URL" },
  );
}

/**
 * Sends to `targets`, each caller with its own bookkeeping. `send` posts to
 * every target in parallel and resolves as soon as one accepts, so a slow
 * target never holds up the caller; the others finish in the background and
 * log `notify-target-failed`. It throws only when every target failed.
 * `took[i]`, the caller's memory of a batch it retries, is the set of the
 * names of the targets that took embed i: each target skips what it took
 * before, and what it takes now is added. `expires[i]` (unix seconds) is when
 * embed i stops being of use. `settled`
 * waits for every send still running and resolves to the target failures
 * since it last asked.
 */
export function createNotifier(targets) {
  const running = new Set();
  let failed = 0;
  return {
    targets,
    async send(embeds, { buttons = [], expires = [], log, took } = {}) {
      const sends = targets.map(async (target) => {
        const left = embeds.flatMap((_, i) => (took?.[i]?.has(target.name) ? [] : [i]));
        if (!left.length) return;
        await target.send(
          left.map((i) => embeds[i]),
          {
            buttons: left.map((i) => buttons[i]),
            expires: left.map((i) => expires[i]),
            accepted: (j) => took?.[left[j]]?.add(target.name),
          },
        );
      });
      const done = Promise.allSettled(sends).then((results) => {
        running.delete(done);
        const failures = results.flatMap((r, i) => (r.status === "rejected" ? [{ name: targets[i].name, error: r.reason.message }] : []));
        if (failures.length === targets.length) return;
        failed += failures.length;
        for (const { name, error } of failures) log?.warn("notify-target-failed", { target: name, error });
      });
      running.add(done);
      try {
        await Promise.any(sends);
      } catch (err) {
        await done;
        throw new Error(err.errors.map((e) => e.message).join("; ") || "no notification target");
      }
    },
    async settled() {
      await Promise.all(running);
      const count = failed;
      failed = 0;
      return count;
    },
  };
}
