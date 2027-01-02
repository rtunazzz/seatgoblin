// The notification guide's pictures: the friend's own screen at each step,
// drawn from scratch as vectors, each a card cropped to what matters, with a
// ring round each thing to tap. Every word in them is fixed here: no address,
// name or server reaches a drawing, and a web address is a plain grey bar.

/**
 * What the guide draws for this browser, from its User-Agent (never kept or
 * logged). `share` is where Share is on an iPhone or iPad: Safari's own place
 * by its version (Version/, as its OS version is frozen at 18), an iPad's at
 * the top, or another browser's. `browser` is a computer's or an Android
 * phone's, `system` a computer's.
 */
export function lookOf(agent, ipad) {
  const apple = ipad || /iPhone|iPod|iPad/.test(agent);
  const version = Number(/Version\/(\d+)/.exec(agent)?.[1]);
  const share = /CriOS\//.test(agent)
    ? "chrome"
    : /FxiOS\//.test(agent)
      ? "firefox"
      : /EdgiOS\//.test(agent)
        ? "edge"
        : ipad || /iPad/.test(agent)
          ? "top"
          : !version || version >= 27
            ? "menu"
            : version === 26
              ? "more"
              : "bar";
  const browser = /Android/.test(agent)
    ? /Chrome\//.test(agent) && !/SamsungBrowser|EdgA\/|OPR\/|Firefox\/|YaBrowser|UCBrowser|DuckDuckGo/.test(agent)
      ? "chrome"
      : "other"
    : /Firefox\//.test(agent)
      ? "firefox"
      : /Chrome\/|Edg\//.test(agent)
        ? "chrome"
        : /Safari\//.test(agent)
          ? "safari"
          : "chrome";
  const system = /Macintosh|Mac OS X/.test(agent) ? "mac" : /Windows/.test(agent) ? "windows" : null;
  return { ...(apple && { share, ipad: ipad || /iPad/.test(agent) }), browser, system };
}

// SeatGoblin's own icon, once per page; the drawings and the guide's words show it with <use>.
export const ICON = `<rect width="22" height="22" rx="5" fill="#10231A"/><g transform="translate(2.2 4.4) scale(0.0388)"><path d="M150 252 C103 243 60 224 34 228 C42 294 88 340 150 344 Z M362 252 C409 243 452 224 478 228 C470 294 424 340 362 344 Z" fill="#3FB36B"/><path d="M116 386 C104 284 160 208 256 208 C352 208 408 284 396 386 Z" fill="#7BE495"/><circle cx="204" cy="318" r="46" fill="#FBF8E9"/><circle cx="308" cy="318" r="46" fill="#FBF8E9"/><path d="M122 262 C122 176 182 116 256 116 C330 116 390 176 390 262 Z" fill="#F2C14E"/><rect x="48" y="384" width="416" height="38" rx="19" fill="#F2C14E"/></g>`;
export const DEFS = `<svg width="0" height="0" class="vh" aria-hidden="true"><symbol id="sg-icon" viewBox="0 0 22 22">${ICON}</symbol></svg>`;

// The system's colours, light and dark as the phone is; the ring is the app's accent.
export const GUIDE_STYLE = `
:root{--s-page:#e6e6eb;--s-ui:#fff;--s-row:#e9e9ee;--s-ink:#111;--s-sub:#6c6c70;--s-grey:#c9c9cf;--s-home:#cfdcd5;--s-dim:#0000001f}
@media (prefers-color-scheme:dark){:root{--s-page:#1c1c1e;--s-ui:#2c2c2e;--s-row:#3a3a3c;--s-ink:#f2f2f7;--s-sub:#a1a1a6;--s-grey:#48484a;--s-home:#1d2823;--s-dim:#00000060}}
.pic{display:block;width:100%;max-width:360px;height:auto;margin-top:14px;border-radius:20px;background:var(--s-page);box-shadow:0 0 0 .5px var(--hair)}.pic.wide{max-width:460px}.pic+.pic{margin-top:10px}
.pic text{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;fill:var(--s-ink)}
.pic .s{fill:var(--s-sub)}.pic .w{fill:#fff}.pic text.bl{fill:#0a84ff}.ie{fill:none;stroke:var(--hair);stroke-width:1}
.pg{fill:var(--s-page)}.ui{fill:var(--s-ui)}.rw{fill:var(--s-row)}.gy{fill:var(--s-grey)}.hm{fill:var(--s-home)}.dm{fill:var(--s-dim)}.fr{stroke:var(--hair);stroke-width:1}
.ic{fill:none;stroke:var(--s-ink);stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}.ic.dot{stroke-width:3.2}
.hl{fill:none;stroke:var(--accent);stroke-width:2.5}.hl.tint{fill:var(--accent);fill-opacity:.12}
.other{margin:8px 0 -14px}.other[open]{margin-bottom:0}.guide .other p{margin-top:18px}.guide .other summary+p{margin-top:4px}.other p+.pic{margin-top:8px}
`;

// System glyphs on a 24 grid, generic line drawings; the guide's words draw them too.
export const D = {
  share: "M12 3 V15 M7.5 7.5 L12 3 L16.5 7.5 M8 10.5 H6 V21 H18 V10.5 H16",
  menu: "M4 7 H20 M4 12 H20 M4 17 H13",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  kebab: "M12 5h.01M12 12h.01M12 19h.01",
  back: "M15 5 L8 12 L15 19",
  fwd: "M9 5 L16 12 L9 19",
  reload: "M19 12 A7 7 0 1 1 16.5 6.6 M17.5 2.5 V7 H13",
  tabs: "M8 8 V5 H19 V16 H16 M5 8 H16 V19 H5 Z",
  book: "M12 6 C9 4 5 4 3 5 V19 C5 18 9 18 12 20 C15 18 19 18 21 19 V5 C19 4 15 4 12 6 Z M12 6 V20",
  bookmark: "M7 3 H17 V21 L12 17 L7 21 Z",
  star: "M12 3 L14.8 8.9 L21 9.6 L16.4 13.9 L17.7 20 L12 16.9 L6.3 20 L7.6 13.9 L3 9.6 L9.2 8.9 Z",
  add: "M8 3.5 H16 A4.5 4.5 0 0 1 20.5 8 V16 A4.5 4.5 0 0 1 16 20.5 H8 A4.5 4.5 0 0 1 3.5 16 V8 A4.5 4.5 0 0 1 8 3.5 Z M12 8 V16 M8 12 H16",
  find: "M6 3 H18 V21 H6 Z M9 8 H15 M9 12 H15",
  copy: "M8 8 H19 V21 H8 Z M5 16 V3 H16",
  glasses: "M3 12 a3.5 3.5 0 1 0 7 0 a3.5 3.5 0 1 0 -7 0 M14 12 a3.5 3.5 0 1 0 7 0 a3.5 3.5 0 1 0 -7 0 M10 12 H14",
  down: "M6 9 L12 15 L18 9",
  close: "M6 6 L18 18 M18 6 L6 18",
  bell: "M6 16 V11 A6 6 0 0 1 18 11 V16 L19.5 18 H4.5 Z M10 21 H14",
  gear: "M12 8.5 a3.5 3.5 0 1 0 0.01 0 M12 2 V5 M12 19 V22 M2 12 H5 M19 12 H22 M4.9 4.9 L7 7 M17 17 L19.1 19.1 M4.9 19.1 L7 17 M17 7 L19.1 4.9",
  home: "M4 11 L12 4 L20 11 V20 H4 Z",
  plus: "M12 5 V19 M5 12 H19",
  tune: "M4 8 H10 M16 8 H20 M4 16 H8 M14 16 H20 M13 8 m-3 0 a3 3 0 1 0 6 0 a3 3 0 1 0 -6 0 M11 16 m-3 0 a3 3 0 1 0 6 0 a3 3 0 1 0 -6 0",
  sidebar: "M3 5 H21 V19 H3 Z M9 5 V19",
};
/** A glyph centred on (x, y), `size` wide. */
const ic = (name, x, y, size = 22, extra = "") =>
  `<path class="ic${name === "more" || name === "kebab" ? " dot" : ""}" transform="translate(${x - size / 2} ${y - size / 2}) scale(${size / 24})" d="${D[name]}"${extra}/>`;
const text = (x, y, words, attrs = "") =>
  `<text x="${x}" y="${y}"${attrs.includes("font-size") ? "" : ` font-size="15"`}${attrs ? ` ${attrs}` : ""}>${words}</text>`;
const rect = (cls, x, y, w, h, r = 0, extra = "") =>
  `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}"${r ? ` rx="${r}"` : ""}${extra}/>`;
const bar = (x, y, w, h = 12) => rect("gy", x, y, w, h, h / 2);
// The icon with a faint edge, which a dark screen needs to show where it ends.
const icon = (x, y, size) =>
  `<use href="#sg-icon" x="${x}" y="${y}" width="${size}" height="${size}"/><rect class="ie" x="${x}" y="${y}" width="${size}" height="${size}" rx="${(size * 5) / 22}"/>`;
/** The thing to tap: a ring round it, drawn over it; `tint` fills it faintly, for a menu row or a bar's glyph. */
const ring = (x, y, w, h, r, tint = false) =>
  `<rect class="hl${tint ? " tint" : ""}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"/>`;
/** A picture: `label` is what a screen reader hears instead. */
const svg = (w, h, label, inner, wide = false) =>
  `<svg class="pic${wide ? " wide" : ""}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}">${inner}</svg>`;
/** Another ground than the card's own: a window's frame, a Home Screen. */
const ground = (w, h, cls = "ui") => rect(cls, 0, 0, w, h);
/** A few lines of page, faint. */
const page = (x, y, widths) => widths.map((w, i) => rect("gy", x, y + i * 16, w, 8, 4, ` opacity=".45"`)).join("");

// Safari's bottom bar on iOS 27 (back, the address pill with its three lines, tabs), its top at `y`.
const bar27 = (y) => `<circle class="ui fr" cx="36" cy="${y + 22}" r="22"/>${ic("back", 36, y + 22)}
${rect("ui fr", 64, y, 172, 44, 22)}${ic("menu", 88, y + 22)}${bar(110, y + 16, 80, 12)}${ic("reload", 214, y + 22, 20)}
<circle class="ui fr" cx="264" cy="${y + 22}" r="22"/>${ic("tabs", 264, y + 22, 20)}`;
// iOS 26: back, the address pill, ••• at the right.
const bar26 = (y) => `<circle class="ui fr" cx="36" cy="${y + 22}" r="22"/>${ic("back", 36, y + 22)}
${rect("ui fr", 64, y, 172, 44, 22)}${bar(96, y + 16, 96, 12)}${ic("reload", 214, y + 22, 20)}
<circle class="ui fr" cx="264" cy="${y + 22}" r="22"/>${ic("more", 264, y + 22)}`;

/** A menu of `rows` [glyph, words] at (x, y), 36 apart, `w` wide. */
const menu = (x, y, w, rows) =>
  `${rect("ui fr", x, y, w, rows.length * 36 + 14, 22)}${rows.map(([g, words], i) => `${ic(g, x + 24, y + 25 + i * 36, 20)}${text(x + 46, y + 30 + i * 36, words)}`).join("")}`;
const MENU_ROWS = [
  ["share", "Share"],
  ["bookmark", "Add to Bookmarks"],
  ["find", "Find on Page"],
];

const PICTURES = {
  // Step 1, iOS 27: the three lines at the left of the address, and Share at the top of what they open.
  menu27: svg(
    300,
    208,
    "Safari's three lines, at the left of the address, and the menu they open, Share at its top.",
    `${menu(14, 14, 216, MENU_ROWS)}${ring(20, 20, 204, 38, 14, true)}${bar27(150)}${ring(68, 154, 40, 36, 18, true)}`,
  ),
  // iOS 26: ••• at the right of the address, then Share.
  menu26: svg(
    300,
    208,
    "Safari's •••, at the right of the address, and the menu it opens, Share at its top.",
    `${menu(70, 14, 216, MENU_ROWS)}${ring(76, 20, 204, 38, 14, true)}${bar26(150)}${ring(242, 150, 44, 44, 22, true)}`,
  ),
  // Share on the bar itself: iOS 16.4 to 18, or a Bottom or Top tab layout.
  barShare: svg(
    300,
    124,
    "The bar at the bottom of the browser, Share in its middle.",
    `${rect("ui fr", 14, 14, 272, 40, 12)}${bar(90, 28, 120)}
${ic("back", 40, 88)}${ic("fwd", 95, 88)}${ic("share", 150, 88)}${ic("book", 205, 88)}${ic("tabs", 260, 88)}${ring(128, 67, 44, 42, 12, true)}`,
  ),
  // iPad: Share at the top right of Safari.
  ipad: svg(
    460,
    120,
    "The top of Safari on an iPad. Share is at the right of the address.",
    `${ic("sidebar", 34, 40)}${ic("back", 72, 40)}${ic("fwd", 104, 40)}${rect("ui fr", 136, 22, 188, 36, 18)}${bar(170, 34, 120)}
${ic("share", 360, 40)}${ic("plus", 398, 40)}${ic("tabs", 432, 40)}${ring(340, 20, 40, 40, 10, true)}${page(30, 78, [100, 70])}`,
    true,
  ),
  // Chrome on an iPhone or iPad: Share inside the address bar, at its right (Google's Chrome Help).
  chromeIos: svg(
    300,
    124,
    "The top of Chrome. Share is at the right of the address bar.",
    `${text(36, 30, "9:41", `font-size="14" font-weight="700"`)}${bar(226, 21, 44, 10)}${rect("ui fr", 14, 46, 272, 40, 20)}${bar(40, 60, 150, 12)}${ic("share", 258, 66, 20)}
${ring(238, 48, 40, 36, 14, true)}${page(24, 100, [180])}`,
  ),
  // Step 2: the share list, Add to Home Screen near its bottom, View More if the list is short; then Add.
  share: svg(
    300,
    250,
    "The list Share opens. Add to Home Screen is near the bottom; View More shows the rest.",
    `${[
      ["copy", "Copy"],
      ["bookmark", "Bookmark"],
      ["glasses", "Reading List"],
      ["down", "View More"],
    ]
      .map(
        ([g, words], i) =>
          `<circle class="ui" cx="${45 + i * 70}" cy="40" r="23"/>${ic(g, 45 + i * 70, 40, 20)}${text(45 + i * 70, 80, words, `font-size="11" text-anchor="middle"`)}`,
      )
      .join("")}
${rect("ui", 14, 98, 272, 138, 18)}${[
      ["star", "Add to Favorites"],
      ["find", "Find on Page"],
      ["add", "Add to Home Screen"],
    ]
      .map(
        ([g, words], i) =>
          `${ic(g, 38, 121 + i * 46, 20)}${text(60, 126 + i * 46, words)}${i < 2 ? rect("rw", 60, 143 + i * 46, 212, 1) : ""}`,
      )
      .join("")}
${ring(18, 194, 264, 38, 14, true)}`,
  ),
  add: svg(
    300,
    198,
    "The Add to Home Screen screen: Add at the top right, Open as Web App on.",
    `<circle class="ui" cx="34" cy="36" r="19"/>${ic("close", 34, 36, 18)}${text(146, 41, "Add to Home Screen", `font-size="15" font-weight="700" text-anchor="middle"`)}
${rect("", 234, 18, 52, 36, 18, ` fill="#0a84ff"`)}${text(260, 41, "Add", `class="w" font-weight="700" text-anchor="middle"`)}${ring(230, 14, 60, 44, 22)}
${rect("ui", 14, 72, 272, 64, 16)}${icon(26, 82, 44)}${text(84, 109, "SeatGoblin")}
${rect("ui", 14, 146, 272, 40, 16)}${text(28, 171, "Open as Web App")}${rect("", 232, 153, 44, 26, 13, ` fill="#34c759"`)}<circle cx="263" cy="166" r="11" fill="#fff"/>`,
  ),
  // Step 3: the new icon among the others.
  home: svg(
    300,
    190,
    "A Home Screen with the SeatGoblin icon among the apps.",
    `${ground(300, 190, "hm")}${[0, 1]
      .flatMap((row) =>
        [0, 1, 2, 3].map((col) => {
          const x = 22 + col * 68;
          const y = 22 + row * 84;
          return row === 1 && col === 1 ? "" : `${rect("gy", x, y, 52, 52, 13)}${bar(x + 9, y + 59, 34, 6)}`;
        }),
      )
      .join("")}
${icon(90, 106, 52)}${text(116, 171, "SeatGoblin", `font-size="11" text-anchor="middle"`)}${ring(78, 98, 76, 82, 18)}`,
  ),
  // In the page: the iPhone's question, then what an alert looks like.
  ask: svg(
    300,
    196,
    "Your iPhone asks to send notifications. Allow is on the right.",
    `${ground(300, 196, "dm")}${rect("ui", 26, 14, 248, 168, 26)}
${text(150, 42, "“SeatGoblin” Would Like to", `font-weight="700" text-anchor="middle"`)}${text(150, 61, "Send You Notifications", `font-weight="700" text-anchor="middle"`)}
${["Notifications may include alerts, sounds", "and icon badges. These can be", "configured in Settings."].map((line, i) => text(150, 84 + i * 16, line, `class="s" font-size="12.5" text-anchor="middle"`)).join("")}
${rect("rw", 40, 132, 106, 38, 19)}${text(93, 156, "Don’t Allow", `text-anchor="middle"`)}${rect("rw", 154, 132, 106, 38, 19)}${text(207, 156, "Allow", `font-weight="700" text-anchor="middle"`)}
${ring(149, 127, 116, 48, 24)}`,
  ),
};

// A made-up offer as a real one reads (test/host.test.mjs checks it against pushMessage).
export const SAMPLE = { title: "Pekárna Na Rohu: Surprise bag", lines: ["New offer · 3 left", "Price: 89 Kč, was 249 Kč (−64%)"] };
const alertText = (x, y) =>
  `${text(x, y, SAMPLE.title, `font-size="13.5" font-weight="700"`)}${SAMPLE.lines.map((line, i) => text(x, y + 19 + i * 18, line, `font-size="13"`)).join("")}`;

Object.assign(PICTURES, {
  lock: svg(
    300,
    220,
    "A SeatGoblin alert on the lock screen.",
    `${rect("", 0, 0, 300, 220, 0, ` fill="#2f3d47"`)}${text(150, 36, "Thursday 17 December", `class="w" font-size="15" text-anchor="middle"`)}${text(150, 96, "9:41", `class="w" font-size="58" font-weight="700" text-anchor="middle"`)}
${rect("pg", 12, 120, 276, 88, 20, ` opacity=".92"`)}${icon(24, 134, 34)}${alertText(68, 146)}`,
  ),
  // Android, Chrome: its question under the address, then the alert in the notification shade.
  chromeAsk: svg(
    300,
    168,
    "Chrome asks under the address: Get notifications? Allow is on the right.",
    `${text(30, 30, "9:30", `font-size="13" font-weight="700"`)}${bar(236, 22, 40, 9)}
${ic("home", 24, 62, 20)}${rect("ui", 42, 44, 156, 36, 18)}${ic("tune", 60, 62, 18)}${bar(76, 56, 100)}${ic("plus", 216, 62, 20)}${rect("ic", 238, 53, 18, 18, 4)}${ic("kebab", 278, 62, 20)}
${rect("ui fr", 10, 90, 280, 64, 16)}<path transform="translate(20 110) scale(.85)" fill="#1a73e8" d="${D.bell}"/>${text(52, 116, "Get notifications?", `font-size="15"`)}${text(52, 138, "From", `class="s" font-size="12.5"`)}${bar(84, 129, 70, 10)}
${ic("gear", 210, 122, 20)}${rect("gy", 234, 104, 1, 36)}${text(264, 127, "Allow", `class="bl" font-weight="700" text-anchor="middle"`)}${ring(241, 105, 47, 34, 11)}`,
  ),
  // Another Android browser: its own words aren't known here, so the question is drawn plainly, under the address.
  androidAsk: svg(
    300,
    168,
    "Your browser asks under the address whether this page may send notifications. Allow is on the right.",
    `${text(30, 30, "9:30", `font-size="13" font-weight="700"`)}${bar(236, 22, 40, 9)}
${rect("ui", 14, 44, 272, 36, 18)}${bar(34, 56, 140)}
${rect("ui fr", 10, 90, 280, 64, 16)}${ic("bell", 32, 112, 20)}${bar(52, 104, 90, 10)}${text(148, 114, "wants to send", `font-size="14"`)}${text(52, 136, "notifications", `font-size="14"`)}
${text(196, 136, "Block", `class="s" font-size="14" text-anchor="middle"`)}${text(258, 137, "Allow", `font-weight="700" text-anchor="middle"`)}${ring(233, 119, 50, 29, 10)}`,
  ),
});
/** The alert in an Android phone's notifications, headed by the browser's name when it is Chrome. */
const androidAlert = (chrome) =>
  svg(
    300,
    132,
    "A SeatGoblin alert among your notifications.",
    `${rect("ui", 10, 10, 280, 112, 18)}${ic("bell", 30, 32, 14)}${chrome ? text(44, 37, "Chrome ·", `class="s" font-size="12"`) : ""}${bar(chrome ? 96 : 44, 28, 50, 9)}${text(chrome ? 152 : 100, 37, "· now", `class="s" font-size="12"`)}
${alertText(22, 64)}${icon(236, 46, 42)}`,
  );

/** A computer's browser window, its question at the top left beside the address (Safari: under the address). */
function computerAsk(browser) {
  const window = `${ground(460, 180)}${["back", "fwd", "reload"].map((g, i) => ic(g, 24 + i * 28, 30, 18)).join("")}`;
  if (browser === "safari") {
    return svg(
      460,
      180,
      "Safari asks under the address. Allow is on the right.",
      `${ground(460, 180)}${[0, 1, 2].map((i) => `<circle class="gy" cx="${22 + i * 18}" cy="22" r="6"/>`).join("")}${rect("rw", 130, 12, 200, 26, 8)}${bar(170, 20, 120, 10)}${rect("pg", 0, 50, 460, 130)}
${rect("ui fr", 116, 44, 228, 130, 14)}${text(170, 80, "“", `font-weight="700" text-anchor="end"`)}${bar(172, 71, 66, 10)}${text(240, 80, "” wants to", `font-weight="700"`)}${text(230, 99, "send you notifications", `font-weight="700" text-anchor="middle"`)}
${text(230, 120, "Notifications appear in Notification Center.", `class="s" font-size="11" text-anchor="middle"`)}${rect("rw", 132, 134, 94, 30, 8)}${text(179, 154, "Don’t Allow", `font-size="13" text-anchor="middle"`)}${rect("", 234, 134, 94, 30, 8, ` fill="#0a84ff"`)}${text(281, 154, "Allow", `class="w" font-size="13" font-weight="700" text-anchor="middle"`)}
${ring(229, 129, 104, 40, 11)}`,
      true,
    );
  }
  if (browser === "firefox") {
    return svg(
      460,
      180,
      "Firefox asks under the address, at its left. Allow is on the right.",
      `${window}${rect("pg", 100, 16, 348, 28, 8)}${ic("bell", 118, 30, 16)}${bar(134, 25, 110, 10)}${rect("pg", 0, 58, 460, 122)}
${rect("ui fr", 100, 54, 300, 112, 8)}${ic("bell", 124, 80, 18)}${text(142, 85, "Allow", `font-size="14"`)}${bar(186, 76, 70, 10)}${text(262, 85, "to send", `font-size="14"`)}${text(142, 104, "notifications?", `font-size="14"`)}
${rect("rw", 224, 124, 76, 30, 6)}${text(262, 144, "Block", `font-size="13" text-anchor="middle"`)}${rect("", 308, 124, 76, 30, 6, ` fill="#0060df"`)}${text(346, 144, "Allow", `class="w" font-size="13" font-weight="700" text-anchor="middle"`)}
${ring(303, 119, 86, 40, 9)}`,
      true,
    );
  }
  return svg(
    460,
    180,
    "The browser asks under the address, at its left. Allow is on the right.",
    `${window}${rect("rw", 100, 16, 348, 28, 14)}${ic("tune", 118, 30, 16)}${bar(134, 25, 120, 10)}${rect("pg", 0, 58, 460, 122)}
${rect("ui fr", 100, 54, 250, 112, 10)}${bar(118, 70, 90, 10)}${text(214, 80, "wants to", `font-size="14"`)}${ic("bell", 128, 106, 16)}${text(144, 111, "Show notifications", `font-size="14"`)}
${rect("rw", 176, 124, 76, 30, 15)}${text(214, 144, "Block", `font-size="13" text-anchor="middle"`)}${rect("rw", 260, 124, 76, 30, 15)}${text(298, 144, "Allow", `font-size="13" font-weight="700" text-anchor="middle"`)}
${ring(255, 119, 86, 40, 20)}`,
    true,
  );
}

/** An alert on a computer: at the top right of a Mac's screen, the bottom right of Windows', on its own elsewhere, where it depends on the system. */
function computerAlert(system) {
  const card = (x, y) =>
    `${rect("ui fr", x, y, 298, 92, system === "mac" ? 16 : 8)}${rect("gy", x + 12, y + 12, 22, 22, 6)}${alertText(x + 44, y + 28)}${icon(x + 250, y + 24, 38)}`;
  if (system === "mac")
    return svg(
      460,
      124,
      "A SeatGoblin alert at the top right of your screen.",
      `${ground(460, 124, "hm")}${rect("ui", 0, 0, 460, 18)}${card(150, 26)}`,
      true,
    );
  if (system === "windows")
    return svg(
      460,
      124,
      "A SeatGoblin alert at the bottom right of your screen.",
      `${ground(460, 124, "hm")}${card(150, 8)}${rect("ui", 0, 106, 460, 18)}`,
      true,
    );
  return svg(318, 112, "A SeatGoblin alert.", `${ground(318, 112, "hm")}${card(10, 10)}`);
}

/**
 * The pictures for the steps of `phone`'s guide, in the order host-page's
 * steps() gives them: the iPhone's three outside the page (an iPad's first is
 * its own), then Turn on notifications (the page's button is its picture),
 * then Allow.
 */
export function pictures(phone, look = {}) {
  if (phone === "iphone") return [SHARE[look.share ?? "menu"], [PICTURES.share, PICTURES.add], [PICTURES.home], [], [PICTURES.ask]];
  return [[], [phone === "android" ? (look.browser === "chrome" ? PICTURES.chromeAsk : PICTURES.androidAsk) : computerAsk(look.browser)]];
}

// Where Share is, by `look.share`: Safari's three places, an iPad's, Chrome's; Firefox's and Edge's
// on an iPhone aren't drawn, as no current source shows where their buttons sit.
const SHARE = {
  menu: [PICTURES.menu27],
  more: [PICTURES.menu26],
  bar: [PICTURES.barShare],
  top: [PICTURES.ipad],
  chrome: [PICTURES.chromeIos],
  firefox: [],
  edge: [],
};
const ELSEWHERE = {
  bar: "Tap Share in the bar at the bottom.",
  menu: "Tap the three lines beside the address, then Share.",
  more: "Tap ••• beside the address, then Share.",
};

/** What arrives once it is on, for `phone`. */
export const alertPicture = (phone, look = {}) =>
  phone === "iphone" ? PICTURES.lock : phone === "android" ? androidAlert(look.browser === "chrome") : computerAlert(look.system);

/**
 * Safari's other places for Share, folded under one line: the bottom bar's
 * three (an iPad's in Split View or Slide Over too) but the one shown first.
 * Other browsers have one place.
 */
export function otherShares(share = "menu") {
  if (!["menu", "more", "bar", "top"].includes(share)) return "";
  const others = ["bar", "menu", "more"].filter((place) => place !== share);
  return `<details class="other"><summary>Yours looks different?</summary>
${others.map((place) => `<p class="muted">${ELSEWHERE[place]}</p>${SHARE[place].join("")}`).join("\n")}</details>`;
}

/** One numbered step: its number and sentence, what else to know, then its pictures; `later` greys one that can't be done yet. */
export const block = (n, what, how, pics, later = false) =>
  `<li${later ? ` class="not-yet"` : ""}><div class="head"><span class="n" aria-hidden="true">${n}</span><div><p class="do"><span class="vh">Step ${n}: </span>${what}</p>${how ? `<p class="muted">${how}</p>` : ""}</div></div>${pics.join("")}</li>`;

/** The guide's numbered steps; the page holds DEFS once before any of them. */
export const guideList = (blocks) => `<ol class="guide">${blocks.join("")}</ol>`;
