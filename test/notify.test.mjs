import test from "node:test";
import assert from "node:assert/strict";
import { linkButton } from "../src/embeds.mjs";
import { buildTargets, COLORS, createNotifier, embed, fit, notifyTargets, relativeTime } from "../src/notify.mjs";

const CFG = { notify: { discordWebhookEnv: "DISCORD_WEBHOOK_URL" } };
const WEBHOOK = "https://discord.invalid/api/webhooks/1/discord-secret";
const TOKEN = "123:telegram-secret";
const NTFY = "https://ntfy.invalid/base/topic-secret?auth=ntfy-secret";
const ENV = { DISCORD_WEBHOOK_URL: WEBHOOK, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-100", NTFY_URL: NTFY };

const targets = (env) => notifyTargets(CFG, env);
// One send on a notifier of its own.
const sendEmbeds = (list, embeds, options) => createNotifier(list).send(embeds, options);

// Every post the targets make, answered by `reply(url, n)` (a status or a
// Response); retry waits are recorded instead of slept.
function fake(t, reply = () => 200) {
  const calls = [];
  const waits = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), raw: init.body, body: JSON.parse(init.body) });
    const answer = await reply(String(url), calls.length);
    return answer instanceof Response ? answer : new Response(null, { status: answer });
  });
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    waits.push(ms);
    queueMicrotask(fn);
    return 0;
  });
  return { calls, waits, to: (host) => calls.filter((c) => new URL(c.url).hostname === host) };
}

const epoch = () => Math.floor(Date.now() / 1000) + 3 * 86400 + 60;
const alert = (over = {}) => ({
  ...embed({
    title: "A & <B>",
    url: "https://x.test/s",
    description: `**New table** · <t:${epoch()}:R>\n19:00 · [20:15](https://x.test/2?a=1&b=2) · [x](javascript:x) — \`code\` <i>`,
    fields: [{ name: "Price", value: "**¥1,000**" }],
    footer: "TableCheck · Asia/Tokyo time",
    color: COLORS.slot,
  }),
  ...over,
});
const button = linkButton("Book 19:00", "https://x.test/book");

test("Discord batches by embed count and size, each message with its own buttons", async (t) => {
  const { calls } = fake(t, () => 204);
  const [discord] = targets({ DISCORD_WEBHOOK_URL: `${WEBHOOK}?thread_id=9` });
  const big = (i) => embed({ title: `e${i}`, description: "d".repeat(2500) });
  const embeds = Array.from({ length: 5 }, (_, i) => big(i));
  const buttons = embeds.map((e, i) => linkButton(`b${i}`, `https://x/${i}`));
  await sendEmbeds([discord], embeds, { buttons });
  assert.deepEqual(
    calls.map((c) => c.body.embeds.map((e) => e.title)),
    [["e0", "e1"], ["e2", "e3"], ["e4"]],
  );
  assert.deepEqual(
    calls.map((c) => c.body.components[0].components.map((b) => b.label)),
    [["b0", "b1"], ["b2", "b3"], ["b4"]],
  );
  for (const c of calls) assert.equal(c.url, `${WEBHOOK}?thread_id=9&with_components=true`);

  calls.length = 0;
  const twelve = Array.from({ length: 12 }, (_, i) => embed({ title: `s${i}` }));
  await sendEmbeds([discord], twelve, { buttons: twelve.map((e, i) => linkButton(`b${i}`, `https://x/${i}`)) });
  assert.deepEqual(
    calls.map((c) => c.body.embeds.length),
    [10, 2],
  );
  assert.deepEqual(
    calls[0].body.components.map((row) => row.components.length),
    [5, 5],
  );

  // Discord gets the message and its grammar byte for byte.
  calls.length = 0;
  const item = {
    title: "T",
    url: "https://x.test/s",
    description: "**New** · <t:1:R> [a](https://x.test/a)",
    color: 5763719,
    timestamp: "2026-12-13T00:00:00.000Z",
    footer: { text: "F", icon_url: "https://i.test/i.png" },
  };
  await sendEmbeds([discord], [item], { buttons: [linkButton("Book", "https://x.test/b")] });
  assert.equal(
    calls[0].raw,
    '{"username":"SeatGoblin","allowed_mentions":{"parse":[]},"embeds":[{"title":"T","url":"https://x.test/s","description":"**New** · <t:1:R> [a](https://x.test/a)","color":5763719,"timestamp":"2026-12-13T00:00:00.000Z","footer":{"text":"F","icon_url":"https://i.test/i.png"}}],"components":[{"type":1,"components":[{"type":2,"style":5,"label":"Book","url":"https://x.test/b"}]}]}',
  );
});

test("Telegram renders escaped HTML, one title anchor, an inline keyboard and no preview", async (t) => {
  const { calls } = fake(t);
  const [, telegram] = targets(ENV);
  await sendEmbeds([telegram], [alert(), alert({ url: undefined, title: "Plain" })], { buttons: [button, null] });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.deepEqual(calls[0].body, {
    chat_id: "-100",
    text: [
      '<b><a href="https://x.test/s">A &amp; &lt;B&gt;</a></b>',
      '<b>New table</b> · in 3 days\n19:00 · <a href="https://x.test/2?a=1&amp;b=2">20:15</a> · x — <code>code</code> &lt;i&gt;',
      "<b>Price</b>\n<b>¥1,000</b>",
      "TableCheck · Asia/Tokyo time",
    ].join("\n\n"),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: "Book 19:00", url: "https://x.test/book" }]] },
  });
  assert.match(calls[1].body.text, /^<b>Plain<\/b>\n\n/);
  assert.equal(calls[1].body.reply_markup, undefined);
});

test("ntfy publishes JSON to the server root with priority and tags by colour", async (t) => {
  const { calls } = fake(t);
  const [, , ntfy] = targets(ENV);
  await sendEmbeds([ntfy], [alert()], { buttons: [button] });
  assert.equal(calls[0].url, "https://ntfy.invalid/base/?auth=ntfy-secret");
  assert.deepEqual(calls[0].body, {
    topic: "topic-secret",
    title: "A & <B>",
    message: "New table · in 3 days\n19:00 · 20:15 · x — code <i>\n\nPrice: ¥1,000\n\nTableCheck · Asia/Tokyo time",
    priority: 4,
    tags: ["bell"],
    click: "https://x.test/s",
    actions: [{ action: "view", label: "Book 19:00", url: "https://x.test/book" }],
  });

  const table = [
    [COLORS.action, 5, "rotating_light"],
    [COLORS.slot, 4, "bell"],
    [COLORS.error, 4, "x"],
    [COLORS.warn, 3, "warning"],
    [COLORS.booked, 3, "white_check_mark"],
    [COLORS.info, 2, "information_source"],
  ];
  calls.length = 0;
  await sendEmbeds(
    [ntfy],
    table.map(([color]) => embed({ title: "t", color })),
  );
  assert.deepEqual(
    calls.map((c) => [c.body.priority, c.body.tags[0]]),
    table.map(([, p, tag]) => [p, tag]),
  );
  assert.equal(calls[0].body.click, undefined);
  assert.equal(calls[0].body.actions, undefined);
  // A link that is not web is dropped, not sent.
  calls.length = 0;
  await sendEmbeds([ntfy], [embed({ title: "t", url: "javascript:alert(1)" })]);
  assert.equal(calls[0].body.click, undefined);
});

test("a relative time reads as Discord shows it", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(relativeTime(now / 1000 + 3 * 86400, now), "in 3 days");
  assert.equal(relativeTime(now / 1000 - 2 * 3600, now), "2 hours ago");
  assert.equal(relativeTime(now / 1000 + 90, now), "in 2 minutes");
  assert.equal(relativeTime(now / 1000, now), "in 0 seconds");
});

test("fit drops trailing fields, then clips the description", () => {
  const size = (m) => JSON.stringify([m.description, m.fields]).length;
  const message = {
    title: "t",
    description: "d".repeat(100),
    fields: [
      { name: "a", value: "1" },
      { name: "b", value: "2" },
    ],
  };
  assert.equal(fit(message, 1000, size), message);
  const oneField = fit(message, size({ ...message, fields: message.fields.slice(0, 1) }), size);
  assert.deepEqual(oneField.fields, message.fields.slice(0, 1));
  assert.equal(oneField.description, message.description);
  const clipped = fit(message, 60, size);
  assert.deepEqual(clipped.fields, []);
  assert.ok(size(clipped) <= 60);
  assert.match(clipped.description, /^d+…$/);
  // A cut goes back to a line end, never through a token on the line.
  const lines = fit({ description: "one\n**two**\n[three](https://x.test/3)" }, 20, (m) => m.description?.length ?? 0);
  assert.equal(lines.description, "one\n**two**\n…");
  // A first line already too long is clipped; an astral character is never cut in half.
  const emoji = fit({ description: "😀".repeat(50) }, 21, (m) => m.description?.length ?? 0);
  assert.equal(emoji.description, `${"😀".repeat(10)}…`);
});

test("Telegram stays within 4096 characters and ntfy within 4096 bytes", async (t) => {
  const { to } = fake(t);
  const long = alert({ description: "&".repeat(4000), fields: [{ name: "n", value: "ž".repeat(1000) }] });
  await sendEmbeds(targets(ENV).slice(1), [long]);
  const text = to("api.telegram.org")[0].body.text;
  assert.ok(text.length <= 4096 && text.length > 3500, text.length);
  assert.match(text, /&amp;…\n\nTableCheck/, "the field went first, then the description was clipped");
  const message = to("ntfy.invalid")[0].body.message;
  assert.ok(Buffer.byteLength(message) <= 4096 && Buffer.byteLength(message) > 3500);
});

test("a post retries 5xx and 429 up to three times, never a 4xx, and caps a 429 wait at 30 s", async (t) => {
  const json = (body, headers) => new Response(JSON.stringify(body), { status: 429, headers });
  let replies = [500, 500, 500];
  const { calls, waits } = fake(t, (url, n) => replies[n - 1] ?? 200);
  const [discord, telegram, ntfy] = targets(ENV);
  const one = async (target) => {
    calls.length = 0;
    waits.length = 0;
    return sendEmbeds([target], [embed({ title: "t" })]);
  };
  await assert.rejects(one(discord), { message: "discord post failed: HTTP 500" });
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [2000, 4000]);

  replies = [404];
  await assert.rejects(one(telegram), { message: "telegram post failed: HTTP 404" });
  assert.equal(calls.length, 1);

  replies = [json({ retry_after: 2 }), json({ parameters: { retry_after: 600 } }), 200];
  await one(telegram);
  assert.deepEqual(waits, [2250, 30000]);

  replies = [json({}, { "retry-after": "3" }), json({}), 200];
  await one(ntfy);
  assert.deepEqual(waits, [3250, 1250]);
});

test("fanout: resolves when one target accepts, logs the others, throws only when all fail", async (t) => {
  let down = [];
  const { calls } = fake(t, (url) => (down.includes(new URL(url).hostname) ? 400 : 200));
  const warnings = [];
  const log = { warn: (event, fields) => warnings.push({ event, ...fields }) };
  const notifier = createNotifier(targets(ENV));
  const send = () => notifier.send([embed({ title: "t" })], { log });
  await send();
  assert.equal(calls.length, 3);
  assert.equal(await notifier.settled(), 0);

  down = ["api.telegram.org"];
  await send();
  assert.equal(await notifier.settled(), 1);
  assert.deepEqual(warnings, [{ event: "notify-target-failed", target: "telegram", error: "telegram post failed: HTTP 400" }]);

  down = ["api.telegram.org", "ntfy.invalid"];
  await send();
  assert.equal(await notifier.settled(), 2);

  down = ["discord.invalid", "api.telegram.org", "ntfy.invalid"];
  warnings.length = 0;
  await assert.rejects(send(), {
    message: "discord post failed: HTTP 400; telegram post failed: HTTP 400; ntfy post failed: HTTP 400",
  });
  assert.equal(await notifier.settled(), 0, "a send no target accepted is the caller's error, not a target failure");
  assert.deepEqual(warnings, []);
});

test("a slow target does not hold up the send; settled() waits for it", async () => {
  let fail;
  const slow = { name: "slow", send: () => new Promise((resolve, reject) => (fail = reject)) };
  const fast = { name: "fast", send: async () => {} };
  const warnings = [];
  const notifier = createNotifier([slow, fast]);
  await notifier.send([embed({ title: "t" })], { log: { warn: (event, fields) => warnings.push(fields.target) } });
  let done = false;
  const waiting = notifier.settled().then((count) => ((done = true), count));
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false);
  fail(new Error("slow post failed: HTTP 504"));
  assert.equal(await waiting, 1);
  assert.deepEqual(warnings, ["slow"]);
});

test("two notifiers keep their own in-flight sends and failure counts", async (t) => {
  fake(t, (url) => (new URL(url).hostname === "api.telegram.org" ? 400 : 200));
  const one = createNotifier(targets(ENV));
  const two = createNotifier(buildTargets({ discord: WEBHOOK }));
  await one.send([embed({ title: "t" })]);
  await two.send([embed({ title: "t" })]);
  assert.equal(await two.settled(), 0);
  assert.equal(await one.settled(), 1);
  assert.equal(await one.settled(), 0);
});

test("targets build from a plain spec, and a bad one is refused without its value", () => {
  assert.deepEqual(buildTargets({}), []);
  assert.deepEqual(
    buildTargets({ discord: WEBHOOK, telegram: { token: TOKEN, chatId: "-100" }, ntfy: NTFY }).map((target) => target.name),
    ["discord", "telegram", "ntfy"],
  );
  assert.throws(() => buildTargets({ telegram: { token: TOKEN } }), { message: "telegram.token and telegram.chatId must be set together" });
  assert.throws(() => buildTargets({ ntfy: "https://ntfy.invalid/" }), {
    message: "ntfy must be an http(s) publish URL ending in its topic",
  });
});

test("targets come from the env only, and a bad variable is named without its value", () => {
  assert.deepEqual(targets({}), []);
  assert.deepEqual(
    targets(ENV).map((target) => target.name),
    ["discord", "telegram", "ntfy"],
  );
  assert.deepEqual(
    targets({ NTFY_URL: NTFY }).map((target) => target.name),
    ["ntfy"],
  );
  assert.deepEqual(
    notifyTargets({ notify: { discordWebhookEnv: "HOOK" } }, { HOOK: WEBHOOK }).map((target) => target.name),
    ["discord"],
  );
  assert.throws(() => targets({ TELEGRAM_BOT_TOKEN: TOKEN }), { message: "TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set together" });
  assert.throws(() => targets({ TELEGRAM_CHAT_ID: "-100" }), /must be set together/);
  for (const bad of ["ntfy-secret", "ftp://ntfy.invalid/ntfy-secret", "https://ntfy.invalid/"]) {
    assert.throws(
      () => targets({ NTFY_URL: bad }),
      (err) => err.message === "NTFY_URL must be an http(s) publish URL ending in its topic",
    );
  }
});

test("no error names a URL, token or topic, even when fetch quotes them", async (t) => {
  fake(t, (url) => {
    const err = new TypeError(`fetch failed for ${url}`);
    err.code = "ECONNREFUSED";
    throw err;
  });
  const secrets = /discord-secret|telegram-secret|topic-secret|ntfy-secret|invalid/;
  await assert.rejects(sendEmbeds(targets(ENV), [embed({ title: "t" })]), (err) => {
    assert.equal(err.message.split("; ")[0], "discord post failed: TypeError ECONNREFUSED");
    assert.doesNotMatch(err.message, secrets);
    return true;
  });
  const [discord] = targets({ DISCORD_WEBHOOK_URL: "not a url discord-secret" });
  await assert.rejects(sendEmbeds([discord], [embed({ title: "t" })], { buttons: [button] }), (err) => {
    assert.equal(err.message, "discord post failed: invalid webhook URL");
    return true;
  });
});

test("each target skips what the caller's memory says it took, adds what it takes, and a send without one remembers nothing", async (t) => {
  // ntfy takes the first alert and refuses the second, three rounds running, then takes everything.
  let refuse = true;
  const { calls } = fake(t, (url, n) => {
    const body = JSON.parse(calls[n - 1].raw);
    return refuse && body.title === "second" ? 400 : 200;
  });
  const notifier = createNotifier(buildTargets({ ntfy: "https://ntfy.invalid/topic" }));
  const batch = () => [alert({ title: "first" }), alert({ title: "second" })];
  const took = [new Set(), new Set()];
  for (let round = 0; round < 3; round++) await assert.rejects(notifier.send(batch(), { took }));
  await notifier.send([alert({ title: "other" })]); // another message, as "Check failed", leaves the memory alone
  refuse = false;
  await notifier.send(batch(), { took });
  assert.deepEqual(
    calls.map((c) => c.body.title),
    ["first", "second", "second", "second", "other", "second"],
    "the first went out once",
  );
  assert.deepEqual(
    took.map((names) => [...names]),
    [["ntfy"], ["ntfy"]],
  );
  await notifier.send(batch());
  assert.deepEqual(
    calls.slice(6).map((c) => c.body.title),
    ["first", "second"],
    "without the memory, all of it",
  );
});
