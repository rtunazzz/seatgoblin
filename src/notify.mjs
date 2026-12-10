// Discord webhook notifier. Batches embeds into Discord's 10-per-message limit.
const MAX_EMBEDS = 10;
// The published PNG. The query string is load-bearing: Discord's image proxy
// cached the 404 it saw before the first deploy, and an exact repeat of that URL
// still renders nothing. Bump the version when the icon changes.
const ICON_URL = "https://rtunazzz.github.io/seatgoblin/assets/icon.png?v=1";

async function post(webhook, payload, { attempts = 3, timeoutMs = 15000 } = {}) {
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
      lastError = String(err);
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  throw new Error(`discord post failed: ${lastError}`);
}

export function embed({ title, url, description, color = 0xed4245, fields = [], thumbnail, footer }) {
  return {
    title,
    ...(url ? { url } : {}),
    description,
    color,
    ...(thumbnail ? { thumbnail } : {}),
    ...(fields.length ? { fields } : {}),
    timestamp: new Date().toISOString(),
    footer: { text: footer || "SeatGoblin", icon_url: ICON_URL },
  };
}

export async function sendEmbeds(webhook, embeds, { username = "SeatGoblin", components } = {}) {
  for (let i = 0; i < embeds.length; i += MAX_EMBEDS) {
    await post(webhook, {
      username,
      allowed_mentions: { parse: [] },
      embeds: embeds.slice(i, i + MAX_EMBEDS),
      ...(i === 0 && components?.length ? { components } : {}),
    });
  }
}

export const COLORS = {
  booked: 0x39ff14, // bright green: confirmed reservation
  slot: 0x57f287, // green: a new bookable slot
  info: 0x5865f2, // blue: lifecycle
  warn: 0xfee75c, // yellow: degraded
  error: 0xed4245, // red: failure
};
