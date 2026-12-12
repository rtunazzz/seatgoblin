// Minimal HTML reading shared by the page parsers. Tags are dropped before
// entities are decoded, so an escaped tag stays text.

const NAMED = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

export const decodeEntities = (value = "") =>
  String(value).replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|quot|apos|lt|gt));/gi, (_, decimal, hex, name) => {
    if (name) return NAMED[name.toLowerCase()];
    const code = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
    // As a browser reads it: NUL, a surrogate, or past Unicode is U+FFFD.
    return code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff ? "\uFFFD" : String.fromCodePoint(code);
  });

/** A double-quoted attribute of an opening tag, decoded; undefined when absent. */
export function attr(tag, name) {
  const value = new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i").exec(tag)?.[1];
  return value === undefined ? undefined : decodeEntities(value);
}

/** Whether an opening tag carries a (boolean) attribute. */
export const hasAttr = (tag, name) => new RegExp(`(?:^|\\s)${name}(?:\\s|=|/|>|$)`, "i").test(tag);

export const withoutScripts = (html) => String(html).replace(/<(?:script|style)\b[\s\S]*?<\/(?:script|style)>/gi, " ");

/** The visible text of an HTML fragment, whitespace collapsed. */
export const stripTags = (html) => decodeEntities(withoutScripts(html).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
