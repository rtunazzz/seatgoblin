// Notification targets. Discord batches embeds into its per-message limits:
// 10 embeds and 6000 characters of embed text. Telegram and ntfy send one
// message per embed so each one keeps its own public link and button.
const MAX_EMBEDS = 10;
const MAX_CHARS = 6000;
const MAX_TARGET_CHARS = 4096;
const MAX_NTFY_BYTES = 4096;
// The longest any sink's Retry-After may hold a retry.
const MAX_RETRY_AFTER_MS = 30000;
const ICON_URL = "https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/icon.png";

async function postDiscord(webhook, payload, { attempts = 3, timeoutMs = 15000 } = {}) {
  // A webhook that no application owns drops link buttons unless asked to keep them.
  if (payload.components) {
    let url;
    try {
      url = new URL(webhook);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    } catch {
      throw new Error("discord post failed: invalid webhook URL");
    }
    url.searchParams.set("with_components", "true");
    webhook = url.href;
  }
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return true;

      if (res.status === 429) {
        let wait = Number(res.headers.get("retry-after")) || 1;
        try {
          wait = (await res.json()).retry_after ?? wait;
        } catch {}
        lastError = `rate limited (${wait}s)`;
        await new Promise((r) => setTimeout(r, Math.min(wait * 1000 + 250, MAX_RETRY_AFTER_MS)));
        continue;
      }

      lastError = `HTTP ${res.status}`;
      if (res.status < 500) break;
    } catch {
      // Fetch errors can contain the URL, which is a credential for every sink.
      lastError = "request failed";
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  throw new Error(`discord post failed: ${lastError}`);
}

export function clip(text, max) {
  if (text.length <= max) return text;
  let end = max - 1;
  // Do not leave the high half of an astral character before the ellipsis.
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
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
    ...(fields.length
      ? { fields: fields.slice(0, 25).map((f) => ({ ...f, name: clip(f.name, 256), value: clip(f.value, 1024) })) }
      : {}),
    timestamp: new Date().toISOString(),
    footer: { text: clip(footer || "SeatGoblin", 2048), icon_url: ICON_URL },
  };
}

const embedChars = (e) =>
  (e.title?.length ?? 0) + (e.description?.length ?? 0) + e.footer.text.length +
  (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);

/** The original Discord payload and chunking contract. */
async function sendDiscordEmbeds(webhook, embeds, { username = "SeatGoblin", buttons = [] } = {}) {
  for (let i = 0; i < embeds.length; ) {
    let end = i + 1;
    let chars = embedChars(embeds[i]);
    while (end < embeds.length && end - i < MAX_EMBEDS && chars + embedChars(embeds[end]) <= MAX_CHARS) {
      chars += embedChars(embeds[end++]);
    }
    const links = buttons.slice(i, end).filter(Boolean);
    const components = [];
    for (let r = 0; r < links.length; r += 5) components.push({ type: 1, components: links.slice(r, r + 5) });
    await postDiscord(webhook, {
      username,
      allowed_mentions: { parse: [] },
      embeds: embeds.slice(i, end),
      ...(components.length ? { components } : {}),
    });
    i = end;
  }
}

const SENSITIVE_KEY = /(?:token|session|secret|auth|jwt|reservation|draft|hold|payment|action|key|return_?to|redirect|login)/i;
const SENSITIVE_ASSIGNMENT = /[a-z0-9_-]*(?:token|session|secret|auth|jwt|reservation|draft|hold|payment|action|key|return_?to|redirect|login)[a-z0-9_-]*\s*=/i;
const PRIVATE_PATH = /\/(?:reserve\/(?:review|complete|expire)|reservations?\/[^/?&#]+|sessions?|tokens?|payments?|login|signin)(?:[/?&#]|$)/i;

function decodedUrl(value) {
  let decoded = value;
  // Nested return URLs are often encoded more than once. Three passes cover
  // those forms without trying to turn arbitrary text into a new URL.
  for (let i = 0; i < 3; i++) {
    let next;
    try { next = decodeURIComponent(decoded); } catch { return null; }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function publicUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    const decoded = decodedUrl(url.href);
    if (!decoded || (decoded.match(/https?:\/\//gi) ?? []).length !== 1) return null;
    if (url.hash && SENSITIVE_KEY.test(decoded)) return null;
    if (PRIVATE_PATH.test(decoded) || SENSITIVE_ASSIGNMENT.test(decoded)) return null;
    for (const key of url.searchParams.keys()) if (SENSITIVE_KEY.test(key)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function relativeTime(epoch) {
  const seconds = Math.round(Number(epoch) - Date.now() / 1000);
  const units = [["day", 86400], ["hour", 3600], ["minute", 60]];
  const [unit, size] = seconds === 0 ? ["second", 1] : units.find(([, n]) => Math.abs(seconds) >= n) || ["second", 1];
  const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(Math.round(seconds / size), unit);
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date(Number(epoch) * 1000));
  return `${relative} (${date} UTC)`;
}

const escapeHtml = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

// Inline URLs never survive in Telegram/ntfy text, public or otherwise. Only
// structured title and button URLs are validated and made clickable. Removing
// the whole candidate before formatting also removes nested or concatenated
// URLs without leaving an unexamined suffix behind.
const INLINE_LINK = /https?:\/\/\S+/gi;
const REMOVED_LINK = "[link removed]";
const MARKUP = /<t:(\d+):R>|\[([^\n]*?)]\([^)\n]*\)?|\*\*([^\n]+?)\*\*|~~([^\n]+?)~~|`([^`\n]+)`/g;

function renderText(value, html) {
  const text = removeInlineLinks(value);
  let out = "";
  let at = 0;
  const literal = (part) => (html ? escapeHtml(part) : part);
  for (const match of text.matchAll(MARKUP)) {
    out += literal(text.slice(at, match.index));
    const [token, epoch, label, bold, strike, code] = match;
    if (epoch !== undefined) out += literal(relativeTime(epoch));
    else if (label !== undefined) out += literal(label);
    else if (bold !== undefined) out += html ? `<b>${escapeHtml(bold)}</b>` : bold;
    else if (strike !== undefined) out += html ? `<s>${escapeHtml(strike)}</s>` : strike;
    else if (code !== undefined) out += html ? `<code>${escapeHtml(code)}</code>` : code;
    else out += literal(token);
    at = match.index + token.length;
  }
  return out + literal(text.slice(at));
}

// Sentence punctuation and unmatched closing brackets are prose around a link.
// Balanced fields[]= and parentheses stay in the candidate being removed.
function splitCandidate(candidate) {
  let end = candidate.length;
  for (;;) {
    const before = end;
    while (end > 0 && ".,;:!?\"'*~`".includes(candidate[end - 1])) end--;
    for (const [open, close] of [["(", ")"], ["[", "]"], ["<", ">"]]) {
      const opens = candidate.slice(0, end).split(open).length - 1;
      const closes = candidate.slice(0, end).split(close).length - 1;
      if (candidate[end - 1] === close && closes > opens) end--;
    }
    if (end === before) break;
  }
  return candidate.slice(end);
}

function removeInlineLinks(value) {
  const text = String(value ?? "");
  return text.replace(INLINE_LINK, (candidate, offset) => {
    // A link in a Markdown label can run into the target's `](` opener. Keep
    // that syntax, but remove the target and everything glued to it as well.
    const separator = candidate.indexOf("](");
    const target = candidate.slice(separator + 2);
    if (separator > 0 && /^https?:\/\//i.test(target) && /\[[^\]\n]*$/.test(text.slice(0, offset))) {
      return `${REMOVED_LINK}](${removeInlineLinks(target)}`;
    }
    return REMOVED_LINK + splitCandidate(candidate);
  });
}

// A title is literal text, never markup: its structured URL is the only link.
function telegramText(item) {
  const titleUrl = publicUrl(item.url);
  const title = escapeHtml(removeInlineLinks(item.title));
  const sections = [
    titleUrl ? `<b><a href="${escapeHtml(titleUrl)}">${title}</a></b>` : `<b>${title}</b>`,
    item.description && renderText(item.description, true),
    ...(item.fields ?? []).map((field) => `<b>${renderText(field.name, true)}</b>\n${renderText(field.value, true)}`),
    item.footer?.text && renderText(item.footer.text, true),
  ].filter(Boolean);
  return truncateHtml(sections.join("\n\n"), MAX_TARGET_CHARS);
}

// Clip whole generated tags, entities and Unicode code points. Closing tags are
// included in the budget, so a truncated message is still valid safe HTML.
function truncateHtml(html, max) {
  if (html.length <= max) return html;
  const tokens = html.match(/<[^>]+>|&(?:amp|lt|gt|quot);|./gsu) || [];
  let out = "";
  const stack = [];
  for (const token of tokens) {
    const next = [...stack];
    const tag = /^<(\/?)([a-z]+)\b/i.exec(token);
    if (tag) {
      if (tag[1]) next.pop();
      else next.push(tag[2]);
    }
    const closing = next.map((name) => `</${name}>`).reverse().join("");
    if ((out + token + "…" + closing).length > max) break;
    out += token;
    stack.length = 0;
    stack.push(...next);
  }
  return out + "…" + stack.map((name) => `</${name}>`).reverse().join("");
}

function ntfyBody(item) {
  const sections = [
    item.description && renderText(item.description, false),
    ...(item.fields ?? []).map((field) => `${renderText(field.name, false)}: ${renderText(field.value, false)}`),
    item.footer?.text && renderText(item.footer.text, false),
  ].filter(Boolean);
  const body = sections.join("\n\n");
  if (Buffer.byteLength(body, "utf8") <= MAX_NTFY_BYTES) return body;
  let out = "";
  let bytes = 0;
  for (const char of body) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > MAX_NTFY_BYTES - Buffer.byteLength("…", "utf8")) break;
    out += char;
    bytes += size;
  }
  return `${out.trimEnd()}…`;
}

// ntfy's JSON action form round-trips a label and URL exactly: its simple form
// splits on , and ; and cannot close a value that ends in a backslash.
function actionHeader(label, url) {
  if (!label?.trim()) return null;
  return JSON.stringify([{ action: "view", label: removeInlineLinks(label).replace(/[\r\n]+/g, " "), url }]);
}

const header = (value) => {
  const text = String(value).replace(/[\r\n]+/g, " ").trim();
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`;
};

function retryAfterSeconds(res) {
  const value = res.headers.get("retry-after");
  if (!value) return 1;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(value);
  return Number.isNaN(at) ? 1 : Math.max(0, (at - Date.now()) / 1000);
}

// Telegram's JSON value must be a finite, nonnegative number. Anything else
// falls back to the HTTP header.
function telegramRetryAfter(answer, res) {
  const value = answer?.parameters?.retry_after;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : retryAfterSeconds(res);
}

async function postTarget(name, url, { headers, body }, { attempts = 3, timeoutMs = 15000 } = {}) {
  let lastError = "request failed";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let answer;
      try { answer = text ? JSON.parse(text) : null; } catch {}
      if (res.ok && (name !== "telegram" || answer?.ok === true)) return;
      if (res.ok) {
        lastError = "invalid API response";
        break;
      }
      lastError = `HTTP ${res.status}`;
      if (res.status === 429) {
        const wait = name === "telegram" ? telegramRetryAfter(answer, res) : retryAfterSeconds(res);
        lastError = "rate limited";
        // The same ceiling as Discord: a long Retry-After delays the retry, it never parks the watcher.
        if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, Math.min(wait * 1000 + 250, MAX_RETRY_AFTER_MS)));
        continue;
      }
      if (res.status < 500) break;
    } catch {
      lastError = "request failed";
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
  }
  throw new Error(`${name} post failed: ${lastError}`);
}

async function sendTelegram(target, embeds, { buttons }) {
  for (const [i, item] of embeds.entries()) {
    const button = buttons[i];
    const url = publicUrl(button?.url);
    const preview = publicUrl(item.url) || url;
    await postTarget("telegram", `https://api.telegram.org/bot${target.token}/sendMessage`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: target.chatId,
        text: telegramText(item),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: !preview, ...(preview ? { url: preview, show_above_text: false } : {}) },
        ...(url ? { reply_markup: { inline_keyboard: [[{ text: removeInlineLinks(button.label), url }]] } } : {}),
      }),
    });
  }
}

async function sendNtfy(url, embeds, { buttons }) {
  for (const [i, item] of embeds.entries()) {
    const button = buttons[i];
    const action = publicUrl(button?.url);
    const actions = action && actionHeader(button.label, action);
    const click = publicUrl(item.url) || action;
    const urgent = item.color === COLORS.action;
    const warning = item.color === COLORS.warn || item.color === COLORS.error;
    const tag = item.color === COLORS.booked ? "white_check_mark"
      : item.color === COLORS.slot ? "bell"
        : item.color === COLORS.info ? "information_source"
          : urgent ? "rotating_light" : item.color === COLORS.error ? "x" : "warning";
    await postTarget("ntfy", url, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Title: header(removeInlineLinks(item.title)),
        Priority: urgent ? "urgent" : warning ? "high" : item.color === COLORS.info ? "low" : "default",
        Tags: tag,
        ...(click ? { Click: click } : {}),
        ...(actions ? { Actions: header(actions) } : {}),
      },
      body: ntfyBody(item),
    });
  }
}

function configuredTargets(webhook) {
  const targets = [];
  if (webhook) targets.push({ name: "discord", send: (embeds, options) => sendDiscordEmbeds(webhook, embeds, options) });

  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  const chatId = process.env.TELEGRAM_CHAT_ID || "";
  if (token || chatId) {
    if (!token || !chatId) throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together");
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error("TELEGRAM_BOT_TOKEN has an invalid shape");
    if (!/^(?:-?\d+|@[A-Za-z0-9_]+)$/.test(chatId)) throw new Error("TELEGRAM_CHAT_ID has an invalid shape");
    targets.push({ name: "telegram", send: (embeds, options) => sendTelegram({ token, chatId }, embeds, options) });
  }

  const ntfy = process.env.NTFY_URL || "";
  if (ntfy) {
    let url;
    try { url = new URL(ntfy); } catch { throw new Error("NTFY_URL must be a valid full publish URL"); }
    const topic = url.pathname.split("/").at(-1);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || !/^[-_A-Za-z0-9]{1,64}$/.test(topic)) {
      throw new Error("NTFY_URL must be an HTTP(S) publish URL ending in a valid topic");
    }
    targets.push({ name: "ntfy", send: (embeds, options) => sendNtfy(url.href, embeds, options) });
  }
  return targets;
}

/** True when Discord, Telegram, or ntfy is configured; malformed targets fail closed. */
export function notificationsConfigured(webhook) {
  return configuredTargets(webhook).length > 0;
}

/**
 * Deliver one domain batch to every configured target. A rejected target leaves
 * the batch retryable; targets that accepted it may see a duplicate on retry.
 */
export async function sendEmbeds(webhook, embeds, { username = "SeatGoblin", buttons = [] } = {}) {
  const targets = configuredTargets(webhook);
  const options = { username, buttons };
  const results = await Promise.allSettled(targets.map((target) => target.send(embeds, options)));
  const failed = results.map((result, i) => ({ result, name: targets[i].name })).filter(({ result }) => result.status === "rejected");
  if (failed.length) {
    throw new Error(failed.map(({ result, name }) => `${name}: ${result.reason.message}`).join("; "));
  }
}

export const COLORS = {
  booked: 0x39ff14, // bright green: confirmed reservation
  slot: 0x57f287, // green: a new table or offer
  info: 0x5865f2, // blue: lifecycle and checkout progress
  warn: 0xfee75c, // yellow: degraded or uncertain (waitlist, unconfirmed, check failed)
  action: 0xff9900, // orange: needs you now (3-D Secure, sign-in, unknown payment)
  error: 0xed4245, // red: failure
};
