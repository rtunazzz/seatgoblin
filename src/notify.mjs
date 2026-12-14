// Discord webhook notifier. Batches embeds into Discord's per-message limits:
// 10 embeds and 6000 characters of embed text.
const MAX_EMBEDS = 10;
const MAX_CHARS = 6000;
const ICON_URL = "https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/icon.png";

async function post(webhook, payload, { attempts = 3, timeoutMs = 15000 } = {}) {
  // A webhook that no application owns drops link buttons unless asked to keep them.
  if (payload.components) {
    // Name the problem without the value: the webhook URL holds its token.
    if (!URL.canParse(webhook)) throw new Error("discord post failed: invalid webhook URL");
    const url = new URL(webhook);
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
        await new Promise((r) => setTimeout(r, Math.min(wait * 1000 + 250, 30000)));
        continue;
      }

      lastError = `HTTP ${res.status}`;
      if (res.status < 500) break;
    } catch (err) {
      // The message can quote the webhook URL; the name and a system code cannot.
      lastError = typeof err.code === "string" ? `${err.name} ${err.code}` : err.name;
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  throw new Error(`discord post failed: ${lastError}`);
}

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

/**
 * Posts `embeds` in as few messages as Discord allows. `buttons[i]` is the link
 * button for `embeds[i]` (or null); each message carries the buttons of its own
 * embeds, five to a row.
 */
export async function sendEmbeds(webhook, embeds, { username = "SeatGoblin", buttons = [] } = {}) {
  for (let i = 0; i < embeds.length; ) {
    let end = i + 1;
    let chars = embedChars(embeds[i]);
    while (end < embeds.length && end - i < MAX_EMBEDS && chars + embedChars(embeds[end]) <= MAX_CHARS) {
      chars += embedChars(embeds[end++]);
    }
    const links = buttons.slice(i, end).filter(Boolean);
    const components = [];
    for (let r = 0; r < links.length; r += 5) components.push({ type: 1, components: links.slice(r, r + 5) });
    await post(webhook, {
      username,
      allowed_mentions: { parse: [] },
      embeds: embeds.slice(i, end),
      ...(components.length ? { components } : {}),
    });
    i = end;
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
