import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { COLORS, embed, notificationsConfigured, sendEmbeds } from "../src/notify.mjs";
import { linkButton } from "../src/embeds.mjs";

const ENV_KEYS = ["DISCORD_WEBHOOK_URL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "NTFY_URL"];
const TOKEN = "123456:telegram-secret-token";
const CHAT = "-100424242";
const TOPIC = "secret-topic";
const WEBHOOK = "https://discord.invalid/api/webhooks/secret/webhook-token";

const restored = new WeakMap();

function env(t, values = {}) {
  if (!restored.has(t)) {
    const old = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    t.after(() => {
      for (const key of ENV_KEYS) {
        if (old[key] === undefined) delete process.env[key];
        else process.env[key] = old[key];
      }
    });
    restored.set(t, true);
  }
  for (const key of ENV_KEYS) {
    if (values[key]) process.env[key] = values[key];
    else delete process.env[key];
  }
}

async function server(t, reply) {
  const requests = [];
  const listener = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      reply(req, res, requests.length);
    });
  });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    listener.closeAllConnections?.();
    listener.close(resolve);
  }));
  const origin = `http://127.0.0.1:${listener.address().port}`;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(String(url));
    if (!["api.telegram.org", "discord.invalid", "127.0.0.1"].includes(target.hostname)) {
      throw new Error("offline test refused an unexpected notification host");
    }
    return realFetch(`${origin}${target.pathname}${target.search}`, init);
  });
  return { origin, requests };
}

const okTelegram = (res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, result: {} }));
};
const ok = (res) => res.writeHead(200).end("{}");
const domainEmbed = (over = {}) => ({
  title: "A table",
  description: "**New table**",
  color: COLORS.slot,
  timestamp: "2026-12-13T00:00:00.000Z",
  footer: { text: "TableCheck · Asia/Tokyo time", icon_url: "https://icon.test/icon.png" },
  ...over,
});

test("Discord payloads and chunking stay byte-compatible", async (t) => {
  env(t);
  const { requests } = await server(t, (req, res) => res.writeHead(204).end());
  const embeds = [
    domainEmbed({ title: "one", description: "d".repeat(2500), url: "https://example.test/one" }),
    domainEmbed({ title: "two", description: "d".repeat(2500) }),
    domainEmbed({ title: "three", description: "d".repeat(2500) }),
    domainEmbed({ title: "four" }),
  ];
  const buttons = embeds.map((item, i) => linkButton(`Book ${i}`, item.url || `https://example.test/${i}`));
  await sendEmbeds(WEBHOOK, embeds, { buttons });

  const expected = [
    { username: "SeatGoblin", allowed_mentions: { parse: [] }, embeds: embeds.slice(0, 2), components: [{ type: 1, components: buttons.slice(0, 2) }] },
    { username: "SeatGoblin", allowed_mentions: { parse: [] }, embeds: embeds.slice(2), components: [{ type: 1, components: buttons.slice(2) }] },
  ];
  assert.equal(requests.length, 2);
  requests.forEach((request, i) => {
    assert.equal(request.body.toString("utf8"), JSON.stringify(expected[i]));
    assert.equal(request.headers["content-type"], "application/json");
  });
});

test("Telegram sends escaped safe HTML, fields, current preview options, and URL buttons", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  const epoch = Math.floor(Date.now() / 1000) + 7200;
  const item = domainEmbed({
    title: `<Shop & "Friends">`,
    url: "https://example.test/shop",
    description: `**New <table> & co** · <t:${epoch}:R>\n[Public](https://example.test/a?x=1&y=2) [Private](https://example.test/reserve/review?session=secret) [Other](mailto:person@example.test) <unsafe>`,
    fields: [{ name: "<Service&>", value: `A <b> & "quote"`, inline: true }],
    footer: { text: "Footer & more" },
  });
  const button = linkButton("Book & go", "https://example.test/book?day=1");
  await sendEmbeds("", [item], { buttons: [button] });

  assert.equal(requests.length, 1);
  const payload = JSON.parse(requests[0].body.toString("utf8"));
  assert.equal(requests[0].url, `/bot${TOKEN}/sendMessage`);
  assert.equal(payload.chat_id, CHAT);
  assert.equal(payload.parse_mode, "HTML");
  assert.match(payload.text, /<b><a href="https:\/\/example\.test\/shop">&lt;Shop &amp; &quot;Friends&quot;&gt;<\/a><\/b>/);
  assert.match(payload.text, /<b>New &lt;table&gt; &amp; co<\/b>/);
  assert.match(payload.text, /Public Private Other/);
  assert.equal(payload.text.match(/<a /g)?.length, 1, "only the structured title link remains");
  assert.match(payload.text, /Private/);
  assert.match(payload.text, /<b>&lt;Service&amp;&gt;<\/b>\nA &lt;b&gt; &amp; &quot;quote&quot;/);
  assert.doesNotMatch(payload.text, /<t:|session=secret|reserve\/review|mailto:|<unsafe>/);
  assert.match(payload.text, /in 2 hours|in 1 hour/);
  assert.deepEqual(payload.link_preview_options, { is_disabled: false, url: "https://example.test/shop", show_above_text: false });
  assert.deepEqual(payload.reply_markup, { inline_keyboard: [[{ text: "Book & go", url: "https://example.test/book?day=1" }]] });
  assert.equal(payload.disable_web_page_preview, undefined);
});

test("Telegram renders a configured name as literal text: one anchor, everything else escaped", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  // A configured shop name is the operator's text: markup in it must not become
  // a second link nested inside the title's own anchor.
  await sendEmbeds("", [domainEmbed({
    title: `[Foo](https://example.test) <b>&"co"</b> **bold** <t:1700000000:R>`,
    url: "https://example.test/shop",
  })], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  const [titleLine] = text.split("\n");
  assert.equal(
    titleLine,
    `<b><a href="https://example.test/shop">[Foo]([link removed]) &lt;b&gt;&amp;&quot;co&quot;&lt;/b&gt; **bold** &lt;t:1700000000:R&gt;</a></b>`,
  );
  assert.equal(text.match(/<a /g)?.length, 1, "the title's own link is the only anchor");
  assert.equal(text.match(/<\/a>/g)?.length, 1);
  assert.doesNotMatch(text, /<b><\/b>|<s>|<code>/);
});

test("Telegram removes every inline link, public or unsafe, from all unstructured text", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  const session = "https://www.tablecheck.com/en/shops/ginza-x/reserve/complete?reservation_id=123&token=tc-secret-token";
  const item = domainEmbed({
    description: [
      "Public https://example.test/menu before",
      `Review ${session}`,
      "Query https://example.test/a?auth_token=query-secret&x=1.",
      "Creds https://user:pass-secret@example.test/",
      "Markdown [label](https://example.test/l?x=1&y=2) and https://example.test/plain.",
      "Upper HTTPS://example.test/menu?x=1 and mixed HtTpS://example.test/a?session=upper-secret. done",
    ].join("\n"),
    fields: [{ name: "Where", value: `${session} and https://example.test/field` }],
    footer: { text: `Footer ${session}` },
  });
  await sendEmbeds("", [item], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  assert.match(text, /Public \[link removed\] before/);
  assert.match(text, /Review \[link removed\]\nQuery \[link removed\]\.\nCreds \[link removed\]\n/);
  assert.match(text, /Markdown label and \[link removed\]\./);
  assert.match(text, /Where<\/b>\n\[link removed\] and \[link removed\]/);
  assert.match(text, /Footer \[link removed\]/);
  assert.match(text, /Upper \[link removed\] and mixed \[link removed\]\. done/);
  assert.equal(text.includes("<a "), false, "Markdown targets never become anchors");
  assert.doesNotMatch(text, /https?:\/\/|tc-secret-token|query-secret|pass-secret|upper-secret|reservation_id|reserve\/(complete|review)|auth_token|user:pass/i);
});

// Every kind of text a body can show: public and session-bound links both go.
const CONTAINERS = [
  ["plain", "See HTTPS://example.test/menu or https://example.test/reserve/complete?token=bold-secret-plain"],
  ["bold", "**Bold HTTPS://example.test/menu vs https://example.test/reserve/review?token=bold-secret-bold**"],
  ["strike", "~~Gone https://example.test/menu?x=1 and https://example.test/sessions/1?token=bold-secret-strike~~"],
  ["code", "`code https://example.test/menu and https://example.test/a?jwt=bold-secret-code`"],
  ["label", "[Label https://example.test/menu](https://example.test/public) and [Label https://example.test/reserve/complete?token=bold-secret-label](https://example.test/public)"],
  // The unsafe target of a link keeps its label, minus any bare secret in the label.
  ["dropped target", "[Keep HTTPS://example.test/menu](https://example.test/reserve/complete?token=bold-secret-target)"],
  ["field", "via field https://example.test/payments/9?token=bold-secret-field"],
];
const CONTAINER_SECRETS = /bold-secret-/;

test("Telegram removes inline links inside bold, strike, code, labels and fields", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  await sendEmbeds("", [domainEmbed({
    description: CONTAINERS.filter(([kind]) => kind !== "field").map(([, text]) => text).join("\n"),
    fields: [{ name: "Where", value: CONTAINERS.find(([kind]) => kind === "field")[1] }],
  })], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  assert.match(text, /See \[link removed\] or \[link removed\]/);
  assert.match(text, /<b>Bold \[link removed\] vs \[link removed\]<\/b>/);
  assert.match(text, /<s>Gone \[link removed\] and \[link removed\]<\/s>/);
  assert.match(text, /<code>code \[link removed\] and \[link removed\]<\/code>/);
  assert.match(text, /Label \[link removed\] and Label \[link removed\]/);
  assert.match(text, /Keep \[link removed\]/);
  assert.match(text, /Where<\/b>\nvia field \[link removed\]/);
  assert.equal(text.includes("<a "), false);
  assert.doesNotMatch(text, /https?:\/\//i);
  assert.doesNotMatch(text, CONTAINER_SECRETS);
  assert.doesNotMatch(text, /reserve\/(complete|review)|\?jwt=/);
});

test("ntfy removes inline links inside bold, strike, code, labels and fields", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  await sendEmbeds("", [domainEmbed({
    description: CONTAINERS.filter(([kind]) => kind !== "field").map(([, text]) => text).join("\n"),
    fields: [{ name: "Where", value: CONTAINERS.find(([kind]) => kind === "field")[1] }],
  })], {});

  const body = requests[0].body.toString("utf8");
  assert.match(body, /See \[link removed\] or \[link removed\]/);
  assert.match(body, /^Bold \[link removed\] vs \[link removed\]$/m);
  assert.match(body, /Gone \[link removed\] and \[link removed\]/);
  assert.match(body, /^code \[link removed\] and \[link removed\]$/m);
  assert.match(body, /Label \[link removed\] and Label \[link removed\]/);
  assert.match(body, /^Keep \[link removed\](?=\n|$)/m);
  assert.match(body, /Where: via field \[link removed\]/);
  assert.doesNotMatch(body, /https?:\/\//i);
  assert.doesNotMatch(body, CONTAINER_SECRETS);
  assert.doesNotMatch(body, /reserve\/(complete|review)|\?jwt=/);
});

// A candidate is read to its last character. Each of these was cut short by the
// old rule at `]` or `)`, so the secret after that point was never examined.
const WHOLE_CANDIDATES = [
  ["fields[] then token", "https://acs.example.com/challenge?fields[]=one&token=whole-secret-fields"],
  ["fields[] then jwt", "https://acs.example.com/challenge?fields[]=one&jwt=whole-secret-jwt"],
  ["parenthesised path then jwt", "https://acs.example.com/(challenge)?jwt=whole-secret-paren"],
  ["balanced parentheses in the path", "https://acs.example.com/a/(b)/c?token=whole-secret-balanced"],
  ["a closing parenthesis in the path, then the query", "https://acs.example.com/c)?token=whole-secret-close"],
  ["an asterisk in the path", "https://acs.example.com/challenge/*x?jwt=whole-secret-star"],
  ["a tilde in the path", "https://acs.example.com/challenge/~x?jwt=whole-secret-tilde"],
  ["a backtick in the path", "https://acs.example.com/challenge/`x?jwt=whole-secret-backtick"],
  ["a double quote in the path", "https://acs.example.com/challenge/\"x?jwt=whole-secret-double-quote"],
  ["a single quote in the path", "https://acs.example.com/challenge/'x?jwt=whole-secret-single-quote"],
  ["angle brackets in the path", "https://acs.example.com/challenge/<x>?jwt=whole-secret-angle"],
  ["a mixed-case scheme", "HtTpS://acs.example.com/challenge/~*x?jwt=whole-secret-mixed-case"],
  ["an encoded nested URL", "https://example.test/go?next=https%3A%2F%2Facs.example.com%2Fchallenge%3Fjwt%3Dwhole-secret-nested"],
  ["concatenated candidates", "https://example.test/safehttps://acs.example.com/challenge?jwt=whole-secret-concatenated"],
];
const WHOLE_SECRETS = /whole-secret-/;

// The same unsafe link in every place text is shown, beside a public one that
// is removed by the same deterministic rule.
const WHOLE_PLACES = [
  ["plain", "Plain https://example.test/menu and https://acs.example.com/challenge?fields[]=one&token=whole-secret-plain"],
  ["bold", "**Bold https://example.test/menu and https://acs.example.com/(challenge)?jwt=whole-secret-bold**"],
  ["strike", "~~Gone https://example.test/menu?x=1 and https://acs.example.com/challenge?fields[]=one&jwt=whole-secret-strike~~"],
  ["code", "`code https://example.test/menu and https://acs.example.com/a/(b)/c?token=whole-secret-code`"],
  // The label itself holds `fields[]=`, so the link's own `](` must still be found.
  ["label", "[Label https://example.test/menu](https://example.test/public) and [Label https://acs.example.com/challenge?fields[]=one&token=whole-secret-label](https://example.test/public)"],
  ["field", "via field https://example.test/menu and https://acs.example.com/challenge?fields[]=one&jwt=whole-secret-field"],
  ["footer", "footer https://example.test/menu and https://acs.example.com/(challenge)?jwt=whole-secret-footer"],
];

test("Telegram classifies a whole bare-link candidate: fields[]= and parenthesised forms never leak a suffix", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  await sendEmbeds("", [domainEmbed({
    title: "Title https://example.test/menu vs https://acs.example.com/challenge?fields[]=one&token=whole-secret-title",
    url: "https://example.test/shop",
    description: WHOLE_PLACES.filter(([kind]) => !["field", "footer"].includes(kind)).map(([, text]) => text).join("\n"),
    fields: [{ name: "Where", value: WHOLE_PLACES.find(([kind]) => kind === "field")[1] }],
    footer: { text: WHOLE_PLACES.find(([kind]) => kind === "footer")[1] },
  })], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  assert.match(text, /^<b><a href="https:\/\/example\.test\/shop">Title \[link removed\] vs \[link removed\]<\/a><\/b>/);
  assert.match(text, /Plain \[link removed\] and \[link removed\]/);
  assert.match(text, /<b>Bold \[link removed\] and \[link removed\]<\/b>/);
  assert.match(text, /<s>Gone \[link removed\] and \[link removed\]<\/s>/);
  assert.match(text, /<code>code \[link removed\] and \[link removed\]<\/code>/);
  assert.match(text, /Label \[link removed\] and Label \[link removed\]/);
  assert.match(text, /Where<\/b>\nvia field \[link removed\] and \[link removed\]/);
  assert.match(text, /footer \[link removed\] and \[link removed\]/);
  // Only the title's structured link remains.
  assert.equal(text.match(/<a /g)?.length, 1);
  assert.doesNotMatch(text, WHOLE_SECRETS);
  assert.doesNotMatch(text, /acs\.example\.com|fields\[\]|challenge/);
});

test("ntfy classifies a whole bare-link candidate: fields[]= and parenthesised forms never leak a suffix", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  await sendEmbeds("", [domainEmbed({
    title: "Title https://example.test/menu vs https://acs.example.com/challenge?fields[]=one&token=whole-secret-title",
    description: WHOLE_PLACES.filter(([kind]) => !["field", "footer"].includes(kind)).map(([, text]) => text).join("\n"),
    fields: [{ name: "Where", value: WHOLE_PLACES.find(([kind]) => kind === "field")[1] }],
    footer: { text: WHOLE_PLACES.find(([kind]) => kind === "footer")[1] },
  })], {});

  assert.equal(decodeHeader(requests[0].headers.title), "Title [link removed] vs [link removed]");
  const body = requests[0].body.toString("utf8");
  assert.match(body, /^Plain \[link removed\] and \[link removed\]$/m);
  assert.match(body, /^Bold \[link removed\] and \[link removed\]$/m);
  assert.match(body, /Gone \[link removed\] and \[link removed\]/);
  assert.match(body, /^code \[link removed\] and \[link removed\]$/m);
  assert.match(body, /Label \[link removed\] and Label \[link removed\]/);
  assert.match(body, /Where: via field \[link removed\] and \[link removed\]/);
  assert.match(body, /footer \[link removed\] and \[link removed\]/);
  assert.doesNotMatch(body, WHOLE_SECRETS);
  assert.doesNotMatch(body, /acs\.example\.com|fields\[\]|challenge/);
  assert.doesNotMatch(`${requests[0].headers.title}\n${requests[0].headers.click ?? ""}`, WHOLE_SECRETS);
});

// Each candidate shape on its own, on both sinks: nothing of it survives. One
// fetch stub per test (the server's), so the two sinks share it.
for (const [name, url] of WHOLE_CANDIDATES) {
  test(`Telegram and ntfy remove the whole candidate: ${name}`, async (t) => {
    const sinks = await server(t, (req, res) => (req.url.includes("/sendMessage") ? okTelegram(res) : ok(res)));
    const item = () => domainEmbed({ description: `Before ${url} after`, fields: [{ name: "Where", value: url }] });

    env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
    await sendEmbeds("", [item()], {});
    const telegram = JSON.parse(sinks.requests[0].body.toString("utf8")).text;
    assert.match(telegram, /Before \[link removed\] after/);
    assert.match(telegram, /Where<\/b>\n\[link removed\]/);
    assert.doesNotMatch(telegram, WHOLE_SECRETS);

    env(t, { NTFY_URL: `${sinks.origin}/${TOPIC}` });
    await sendEmbeds("", [item()], {});
    const body = sinks.requests[1].body.toString("utf8");
    assert.match(body, /^Before \[link removed\] after$/m);
    assert.match(body, /Where: \[link removed\]/);
    assert.doesNotMatch(body, WHOLE_SECRETS);
  });
}

const ADVERSARIAL_CONTEXTS = [
  ["plain", (url) => `Before ${url} after`],
  ["bold", (url) => `**Before ${url} after**`],
  ["strike", (url) => `~~Before ${url} after~~`],
  ["code", (url) => "`Before " + url + " after`"],
  ["Markdown label", (url) => `[Before ${url} after](https://example.test/public)`],
  ["Markdown target", (url) => `[Kept label](${url})`],
];

for (const [context, wrap] of ADVERSARIAL_CONTEXTS) {
  test(`Telegram and ntfy examine the whole candidate in ${context}: no delimiter or secret suffix survives`, async (t) => {
    const sinks = await server(t, (req, res) => (req.url.includes("/sendMessage") ? okTelegram(res) : ok(res)));
    const all = WHOLE_CANDIDATES.map(([, url]) => url).join(" | ");
    const item = () => domainEmbed({
      title: `Title ${all}`,
      url: "https://example.test/shop",
      description: WHOLE_CANDIDATES.map(([, url]) => wrap(url)).join("\n"),
      fields: [{ name: "Where", value: all }],
      footer: { text: `Footer ${all}` },
    });
    const assertClean = (output) => {
      assert.doesNotMatch(output, /whole-secret-|acs\.example\.com|challenge|[?&](?:jwt|token)=/);
      assert.ok((output.match(/\[link removed\]/g) ?? []).length >= WHOLE_CANDIDATES.length);
      assert.match(output, /https:\/\/example\.test\/shop/);
    };

    env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
    await sendEmbeds("", [item()], {});
    const telegram = sinks.requests[0].body.toString("utf8");
    assertClean(telegram);
    assert.match(telegram, context === "Markdown target" ? /Kept label/ : /Before/);

    env(t, { NTFY_URL: `${sinks.origin}/${TOPIC}` });
    await sendEmbeds("", [item()], {});
    const request = sinks.requests[1];
    assertClean(`${JSON.stringify(request.headers)}\n${request.body.toString("utf8")}`);
  });
}

test("the words around a bare link stay: closing punctuation and an unbalanced parenthesis belong to the sentence", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  const secret = "https://acs.example.com/challenge?fields[]=one&jwt=sentence-secret";
  await sendEmbeds("", [domainEmbed({
    description: [
      `A (${secret}).`,
      `B ${secret}, then C ${secret}!`,
      // Balanced and unmatched closing parentheses stay as sentence punctuation.
      "D https://en.wikipedia.org/wiki/Seat_(restaurant).",
      "E https://en.wikipedia.org/wiki/Seat_(restaurant))",
    ].join("\n"),
  })], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  assert.match(text, /A \(\[link removed\]\)\./);
  assert.match(text, /B \[link removed\], then C \[link removed\]!/);
  assert.match(text, /D \[link removed\]\./);
  assert.match(text, /E \[link removed\]\)/);
  assert.doesNotMatch(text, /https?:\/\//i);
  assert.doesNotMatch(text, /sentence-secret/);
});

test("Telegram and ntfy remove safe inline candidates but keep validated structured provider links and redact button labels", async (t) => {
  const sinks = await server(t, (req, res) => (req.url.includes("/sendMessage") ? okTelegram(res) : ok(res)));
  const fields = "https://example.test/search?fields[]=one&view=menu";
  const wiki = "https://en.wikipedia.org/wiki/Seat_(restaurant)";
  const punctuation = "https://example.test/menu/~daily/*special";
  const quoted = "HTTPS://example.test/public";
  const backtick = "https://example.test/menu/`daily`";
  const guestplan = "https://widget.guestplan.com/?ak=abc123";
  const dishCult = "https://dishcult.com/restaurant/stangl?covers=2&bookingDate=2026-12-12&bookingTime=18%3A30&promotionId=295008";
  const item = () => domainEmbed({ url: guestplan, description: [
    `Fields ${fields}.`,
    `**Star ${punctuation}**`,
    `~~Tilde ${punctuation}~~`,
    `[Wiki](${wiki}) [Fields](${fields})`,
    `Quoted "${quoted}" <${quoted}>.`,
    `Backtick ${backtick}`,
  ].join("\n") });
  const button = () => linkButton("Book https://example.test/label https://acs.example.com/challenge?jwt=button-label-secret", dishCult);

  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  await sendEmbeds("", [item()], { buttons: [button()] });
  const telegram = JSON.parse(sinks.requests[0].body.toString("utf8"));
  assert.match(telegram.text, /^<b><a href="https:\/\/widget\.guestplan\.com\/\?ak=abc123">/);
  assert.match(telegram.text, /Fields \[link removed\]\./);
  assert.match(telegram.text, /<b>Star \[link removed\]<\/b>/);
  assert.match(telegram.text, /<s>Tilde \[link removed\]<\/s>/);
  assert.match(telegram.text, /Wiki Fields/);
  assert.match(telegram.text, /Quoted &quot;\[link removed\]&quot; &lt;\[link removed\]&gt;\./);
  assert.match(telegram.text, /Backtick \[link removed\]/);
  assert.equal(telegram.text.match(/<a /g)?.length, 1, "Markdown targets never become anchors");
  assert.deepEqual(telegram.link_preview_options, { is_disabled: false, url: guestplan, show_above_text: false });
  assert.deepEqual(telegram.reply_markup, { inline_keyboard: [[{ text: "Book [link removed] [link removed]", url: dishCult }]] });

  env(t, { NTFY_URL: `${sinks.origin}/${TOPIC}` });
  await sendEmbeds("", [item()], { buttons: [button()] });
  const request = sinks.requests[1];
  const body = request.body.toString("utf8");
  assert.equal(request.headers.click, guestplan);
  assert.deepEqual(JSON.parse(decodeHeader(request.headers.actions)), [{ action: "view", label: "Book [link removed] [link removed]", url: dishCult }]);
  for (const text of [body, telegram.text.split("\n\n").slice(1).join("\n\n")]) {
    assert.doesNotMatch(text, /https?:\/\//i);
    assert.doesNotMatch(text, /example\.test|wikipedia\.org/);
  }
  assert.doesNotMatch(`${sinks.requests[0].body}\n${JSON.stringify(request.headers)}`, /button-label-secret|acs\.example\.com/);
});

test("structured Telegram and ntfy links reject nested URLs, wrappers, private paths and decoded secrets", async (t) => {
  const sinks = await server(t, (req, res) => (req.url.includes("/sendMessage") ? okTelegram(res) : ok(res)));
  const rejected = [
    "https://example.test/go/https://acs.example.com/challenge?jwt=structured-secret",
    "https://example.test/login?return_to=https%3A%2F%2Fwww.tablecheck.com%2Fen%2Fshops%2Fx%2Freserve%2Fcomplete%3Ftoken%3Dstructured-secret",
    "https://example.test/go?next=%2Freserve%2Freview%3Ftoken%3Dstructured-secret",
    "https://example.test/#next%3Dhttps%253A%252F%252Facs.example.com%252Fchallenge%253Fjwt%253Dstructured-secret",
    "https://example.test/safehttps://acs.example.com/challenge?jwt=structured-secret",
    "https://example.test/account/reservations/structured-secret",
    "https://example.test/login?return_to=%2Fmenu",
    "https://example.test/go?note=session%3Dstructured-secret",
    "https://example.test/#next%3Dtoken%253Dstructured-secret",
  ];
  for (const url of rejected) {
    const item = () => domainEmbed({ url, footer: { text: "" } });
    const buttons = () => [linkButton("Book", url)];

    env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
    await sendEmbeds("", [item()], { buttons: buttons() });
    const telegram = JSON.parse(sinks.requests.at(-1).body.toString("utf8"));
    assert.equal(telegram.text, "<b>A table</b>\n\n<b>New table</b>", url);
    assert.deepEqual(telegram.link_preview_options, { is_disabled: true }, url);
    assert.equal(telegram.reply_markup, undefined, url);
    assert.doesNotMatch(sinks.requests.at(-1).body.toString("utf8"), /structured-secret|acs\.example\.com|example\.test/, url);

    env(t, { NTFY_URL: `${sinks.origin}/${TOPIC}` });
    await sendEmbeds("", [item()], { buttons: buttons() });
    const request = sinks.requests.at(-1);
    assert.equal(request.headers.click, undefined, url);
    assert.equal(request.headers.actions, undefined, url);
    assert.doesNotMatch(`${JSON.stringify(request.headers)}\n${request.body}`, /structured-secret|acs\.example\.com|example\.test/, url);
  }
});

test("Telegram titles stay literal text, with every inline link removed and at most one anchor", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  const title = `[Foo](https://example.test/?token=title-secret) <b>&"co"</b>`;
  await sendEmbeds("", [domainEmbed({ title, url: "https://example.test/shop" })], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  const [titleLine] = text.split("\n");
  // The markup-looking name is shown as written, with its inline URL removed.
  // It never becomes a second anchor inside the title's own structured link.
  assert.equal(titleLine, `<b><a href="https://example.test/shop">[Foo]([link removed]) &lt;b&gt;&amp;&quot;co&quot;&lt;/b&gt;</a></b>`);
  assert.equal(text.match(/<a /g)?.length, 1);
  assert.equal(text.match(/<\/a>/g)?.length, 1);
  assert.doesNotMatch(text, /title-secret/);
});

test("a Telegram title without a link of its own is redacted the same way", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  const title = `Menu HTTPS://example.test/menu vs https://example.test/reserve/complete?token=title-secret-2`;
  await sendEmbeds("", [domainEmbed({ title })], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  assert.match(text, /^<b>Menu \[link removed\] vs \[link removed\]<\/b>/);
  assert.doesNotMatch(text, /https?:\/\//i);
  assert.equal(text.includes("<a "), false);
  assert.doesNotMatch(text, /title-secret/);
});

test("Telegram keeps a title's non-link literal text exactly as written", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  const title = `**Bold** _and_ [text] (paren) https://example.test/menu, ok?`;
  await sendEmbeds("", [domainEmbed({ title })], {});

  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  assert.match(text, /^<b>\*\*Bold\*\* _and_ \[text\] \(paren\) \[link removed\], ok\?<\/b>/);
});

test("Telegram clips generated HTML to 4096 characters without broken tags", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { requests } = await server(t, (req, res) => okTelegram(res));
  await sendEmbeds("", [domainEmbed({
    title: "Long",
    description: `**${"🍣 & <".repeat(1500)}**`,
    fields: Array.from({ length: 25 }, (_, i) => ({ name: `Field ${i}`, value: "x".repeat(1024) })),
  })], {});
  const { text } = JSON.parse(requests[0].body.toString("utf8"));
  assert.ok(text.length <= 4096, text.length);
  assert.match(text, /…/);
  assert.doesNotMatch(text, /&(?:amp|lt|gt|quot)?…/);
  const stack = [];
  for (const token of text.matchAll(/<(\/?)(b|s|code|a)\b[^>]*>/g)) {
    if (token[1]) assert.equal(stack.pop(), token[2]);
    else stack.push(token[2]);
  }
  assert.deepEqual(stack, []);
});

// Every retry sleep the sender asks for, recorded instead of waited. Other
// timers, including fetch's own request timeout, keep their real duration.
async function recordSleeps(t) {
  const sleeps = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms = 0, ...args) => {
    if (!new Error().stack.includes("postTarget")) return real(fn, ms, ...args);
    sleeps.push(ms);
    return real(fn, 0, ...args);
  });
  return sleeps;
}

const rateLimited = (retryAfter, body) => ({ status: 429, headers: { "content-type": "application/json", "retry-after": retryAfter }, body });
const accepted = (body) => ({ status: 200, headers: { "content-type": "application/json" }, body });

// A sink that answers each request with the next reply of `replies` (the last
// one repeats), with no server in the way. A test installs one fetch stub: this
// or `server`, never both, or a later test is left with a dead one.
async function sink(t, replies) {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const reply = replies[Math.min(seen.push(String(url)), replies.length) - 1];
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers: reply.headers });
  });
  return { seen };
}

test("Telegram honors parameters.retry_after on a 429", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const { seen } = await sink(t, [rateLimited("5", { ok: false, parameters: { retry_after: 0 } }), accepted({ ok: true, result: {} })]);
  const sleeps = await recordSleeps(t);
  await sendEmbeds("", [domainEmbed()], {});
  assert.equal(seen.length, 2);
  assert.deepEqual(sleeps, [250]);
});

test("a Telegram 429 never sleeps longer than 30 seconds, whatever Retry-After or parameters.retry_after says", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  // The body's value wins over the header, and both are far past the cap.
  const { seen } = await sink(t, [rateLimited("7200", { ok: false, parameters: { retry_after: 3600 } }), accepted({ ok: true, result: {} })]);
  const sleeps = await recordSleeps(t);
  await sendEmbeds("", [domainEmbed()], {});
  assert.equal(seen.length, 2);
  assert.deepEqual(sleeps, [30000]);
});

// Every way parameters.retry_after can be unusable. A usable value is a finite,
// nonnegative number. Anything else falls back to the Retry-After header, as if
// the parameter were not there.
const RETRY_AFTER_CASES = [
  ["a negative number falls back to the header", { retry_after: -5 }, "8", [8250]],
  ["a huge number is capped", { retry_after: Number.MAX_SAFE_INTEGER }, "0", [30000]],
  ["zero is the margin alone", { retry_after: 0 }, "7200", [250]],
  ["a valid number is honoured over the header", { retry_after: 7 }, "7200", [7250]],
  ["a numeric string falls back to the header", { retry_after: "5" }, "8", [8250]],
  // JSON has no NaN: a NaN sent by the API arrives as null.
  ["null falls back to the header", { retry_after: null }, "8", [8250]],
  ["a missing value falls back to the header", {}, "8", [8250]],
  ["an object falls back to the header", { retry_after: { seconds: 5 } }, "8", [8250]],
];

for (const [name, parameters, headerValue, expected] of RETRY_AFTER_CASES) {
  test(`Telegram parameters.retry_after: ${name}`, async (t) => {
    env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
    const { seen } = await sink(t, [rateLimited(headerValue, { ok: false, parameters }), accepted({ ok: true, result: {} })]);
    const sleeps = await recordSleeps(t);
    await sendEmbeds("", [domainEmbed()], {});
    assert.equal(seen.length, 2);
    assert.deepEqual(sleeps, expected);
  });
}

test("Telegram parameters.retry_after without a header waits the default", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const noHeader = { status: 429, headers: { "content-type": "application/json" }, body: { ok: false, parameters: { retry_after: "soon" } } };
  const { seen } = await sink(t, [noHeader, accepted({ ok: true, result: {} })]);
  const sleeps = await recordSleeps(t);
  await sendEmbeds("", [domainEmbed()], {});
  assert.equal(seen.length, 2);
  assert.deepEqual(sleeps, [1250]);
});

test("a Telegram 429 with a Retry-After HTTP date is capped and never negative", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT });
  const far = new Date(Date.now() + 3 * 3600 * 1000).toUTCString();
  const past = new Date(Date.now() - 3600 * 1000).toUTCString();
  // A date in the past asks for no wait at all: only the fixed margin is left.
  const { seen } = await sink(t, [rateLimited(far, { ok: false }), rateLimited(past, { ok: false }), accepted({ ok: true, result: {} })]);
  const sleeps = await recordSleeps(t);
  await sendEmbeds("", [domainEmbed()], {});
  assert.equal(seen.length, 3);
  assert.deepEqual(sleeps, [30000, 250]);
});

test("an ntfy 429 never sleeps longer than 30 seconds, from a number or an HTTP date", async (t) => {
  env(t);
  const far = new Date(Date.now() + 3 * 3600 * 1000).toUTCString();
  // ntfy's URL must be a real origin, so this one goes through the server.
  const { origin, requests } = await server(t, (req, res, count) => {
    if (count < 3) return res.writeHead(429, { "retry-after": count === 1 ? "86400" : far }).end();
    ok(res);
  });
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  const sleeps = await recordSleeps(t);
  await sendEmbeds("", [domainEmbed()], {});
  assert.equal(requests.length, 3);
  assert.deepEqual(sleeps, [30000, 30000]);
});

test("ntfy keeps UTF-8 bodies within 4096 bytes and sends title, click, action, priority, and tags", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  await sendEmbeds("", [domainEmbed({
    title: "鮨 🍣",
    url: "https://example.test/shop",
    description: "🍣".repeat(5000),
    color: COLORS.action,
  })], { buttons: [linkButton("予約する", "https://example.test/book")] });

  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, `/${TOPIC}`);
  assert.ok(request.body.length <= 4096, request.body.length);
  const body = request.body.toString("utf8");
  assert.match(body, /…$/);
  assert.doesNotMatch(body, /\uFFFD/);
  assert.match(request.headers.title, /^=\?UTF-8\?B\?/);
  assert.equal(request.headers.click, "https://example.test/shop");
  assert.match(request.headers.actions, /^=\?UTF-8\?B\?/);
  assert.equal(request.headers.priority, "urgent");
  assert.equal(request.headers.tags, "rotating_light");
  assert.match(request.headers["content-type"], /^text\/plain/);
});

// The value ntfy's server parses: it decodes RFC 2047 words before reading a header.
const decodeHeader = (value) => /^=\?UTF-8\?B\?([^?]+)\?=$/.exec(value) ? Buffer.from(/^=\?UTF-8\?B\?([^?]+)\?=$/.exec(value)[1], "base64").toString("utf8") : value;

test("ntfy bodies remove every inline link and preserve sentence punctuation", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  const session = "https://www.tablecheck.com/en/shops/ginza-x/reserve/complete?reservation_id=123&token=tc-secret-token";
  await sendEmbeds("", [domainEmbed({
    description: `Review ${session}\nPublic https://example.test/menu. Query https://example.test/a?session=query-secret.\nUpper HTTPS://example.test/menu and HTTPS://example.test/a?token=upper-secret.`,
    fields: [{ name: "Where", value: `${session}` }],
    footer: { text: `Footer ${session}` },
  })], {});

  const body = requests[0].body.toString("utf8");
  assert.match(body, /^Review \[link removed\]\nPublic \[link removed\]\. Query \[link removed\]\.\n/);
  assert.match(body, /Upper \[link removed\] and \[link removed\]\./);
  assert.match(body, /Where: \[link removed\]/);
  assert.match(body, /Footer \[link removed\]/);
  assert.doesNotMatch(body, /https?:\/\/|tc-secret-token|query-secret|upper-secret|reservation_id|reserve\/(complete|review)/i);
});

test("ntfy titles stay literal text, with an unsafe link removed", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  const title = `[Foo](https://example.test/?token=title-secret) <b>&"co"</b>`;
  await sendEmbeds("", [domainEmbed({ title })], {});

  // The title header keeps the name as written, minus the secret; it is plain
  // text, so nothing in it is markup to escape.
  assert.equal(decodeHeader(requests[0].headers.title), `[Foo]([link removed]) <b>&"co"</b>`);
  assert.doesNotMatch(String(requests[0].headers.title), /title-secret/);
});

test("ntfy Actions use the JSON form, so labels and URLs with commas, semicolons, quotes, backslashes, and non-ASCII survive", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  const label = `Book, "now"; 'q' \\ok\\`;
  const url = "https://example.test/book?d=1,2;s=3&note=a\\b\\";
  await sendEmbeds("", [domainEmbed({ url: "https://example.test/shop" })], { buttons: [linkButton(label, url)] });

  // ntfy's simple action syntax cannot carry these: it splits on , and ;, and
  // no quoting closes a value ending in a backslash. The JSON form is passed
  // to action.Parse as-is after the header is decoded.
  assert.deepEqual(JSON.parse(decodeHeader(requests[0].headers.actions)), [{ action: "view", label, url }]);
});

test("ntfy Actions carry a non-ASCII label and URL in the JSON form", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  await sendEmbeds("", [domainEmbed({ url: "https://example.test/shop" })], { buttons: [linkButton("予約する 🍣", "https://example.test/ réservé?q=1")] });

  assert.deepEqual(JSON.parse(decodeHeader(requests[0].headers.actions)), [
    { action: "view", label: "予約する 🍣", url: "https://example.test/%20r%C3%A9serv%C3%A9?q=1" },
  ]);
});

test("ntfy sends exactly one action per button and none without a usable label", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => ok(res));
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  await sendEmbeds("", [domainEmbed({ url: "https://example.test/shop" })], {
    buttons: [linkButton("Book", "https://example.test/book"), linkButton("View", "https://example.test/view")],
  });
  await sendEmbeds("", [domainEmbed({ url: "https://example.test/shop" })], { buttons: [linkButton("\\", "https://example.test/book")] });

  // The second button has no embed of its own, so it is not an action.
  assert.deepEqual(JSON.parse(decodeHeader(requests[0].headers.actions)), [{ action: "view", label: "Book", url: "https://example.test/book" }]);
  // A label of a single backslash is a real label now: the button is kept.
  assert.deepEqual(JSON.parse(decodeHeader(requests[1].headers.actions)), [{ action: "view", label: "\\", url: "https://example.test/book" }]);
  assert.equal(requests[1].headers.click, "https://example.test/shop");
});

test("ntfy honors Retry-After on a 429", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res, count) => {
    if (count === 1) return res.writeHead(429, { "retry-after": "0" }).end();
    ok(res);
  });
  env(t, { NTFY_URL: `${origin}/${TOPIC}` });
  await sendEmbeds("", [domainEmbed()], {});
  assert.equal(requests.length, 2);
});

test("partial fan-out waits for every sink and errors never contain target secrets", async (t) => {
  env(t);
  const { origin, requests } = await server(t, (req, res) => res.writeHead(400).end("secret provider response"));
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT, NTFY_URL: `${origin}/${TOPIC}` });
  let error;
  await sendEmbeds(WEBHOOK, [domainEmbed()], {}).catch((err) => { error = err; });
  assert.equal(requests.length, 3);
  assert.match(error.message, /discord: discord post failed: HTTP 400/);
  assert.match(error.message, /telegram: telegram post failed: HTTP 400/);
  assert.match(error.message, /ntfy: ntfy post failed: HTTP 400/);
  assert.doesNotMatch(error.message, /telegram-secret-token|100424242|secret-topic|webhook-token|secret provider response/);
});

test("target validation fails closed with env names only", async (t) => {
  env(t, { TELEGRAM_BOT_TOKEN: TOKEN });
  assert.throws(() => notificationsConfigured(""), /TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID/);
  env(t, { TELEGRAM_BOT_TOKEN: "bad-secret", TELEGRAM_CHAT_ID: CHAT });
  assert.throws(() => notificationsConfigured(""), (err) => !err.message.includes("bad-secret") && /TELEGRAM_BOT_TOKEN/.test(err.message));
  env(t, { NTFY_URL: "https://ntfy.invalid/not a secret topic" });
  assert.throws(() => notificationsConfigured(""), (err) => !err.message.includes("not a secret topic") && /NTFY_URL/.test(err.message));
  env(t);
  assert.equal(notificationsConfigured(""), false);
  assert.equal(notificationsConfigured(WEBHOOK), true);
});

test("embed still owns domain construction and Discord field limits", () => {
  const item = embed({ title: "t".repeat(300), description: "d".repeat(5000) });
  assert.equal(item.title.length, 256);
  assert.equal(item.description.length, 4096);
  assert.equal(item.color, COLORS.error);
});

test("UTF-16 clipping never leaves a lone surrogate before the ellipsis", () => {
  const item = embed({ title: "🍣".repeat(200), description: "ok" });
  assert.equal(item.title, `${"🍣".repeat(127)}…`);
  assert.ok(item.title.length <= 256);
  assert.doesNotMatch(item.title.slice(0, -1), /[\uD800-\uDBFF]$/);
  const button = linkButton("🍣".repeat(50), "https://example.test/book");
  assert.equal(button.label, `${"🍣".repeat(39)}…`);
  assert.doesNotMatch(button.label.slice(0, -1), /[\uD800-\uDBFF]$/);
});
