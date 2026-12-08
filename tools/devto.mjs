// Cross-post a docs/blog post to dev.to. Creates a draft unless --publish is passed.
// Usage: DEVTO_API_KEY=... node tools/devto.mjs [file] [--publish] [--dry-run]
import fs from "node:fs";
import path from "node:path";

const SITE = "https://rtunazzz.github.io/seatgoblin";
const TAGS = ["tablecheck", "node", "discord", "showdev"];
const COVER = "https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/social.png";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"))
  || "docs/blog/how-i-built-a-tablecheck-monitor.md";
const publish = args.includes("--publish");
const dryRun = args.includes("--dry-run");

const raw = fs.readFileSync(file, "utf8");
const match = raw.match(/^---\n([\s\S]*?)\n---\n/);
if (!match) throw new Error(`${file} has no frontmatter`);

const front = Object.fromEntries(
  match[1].split("\n").filter(Boolean).map((line) => {
    const i = line.indexOf(":");
    return [line.slice(0, i).trim(), line.slice(i + 1).trim().replace(/^"|"$/g, "")];
  }),
);

const permalink = front.permalink || `/blog/${path.basename(file, ".md")}/`;
const payload = {
  article: {
    title: front.title,
    published: publish,
    body_markdown: raw.slice(match[0].length).trim(),
    tags: TAGS,
    canonical_url: `${SITE}${permalink}`,
    cover_image: COVER,
    description: front.description,
  },
};

if (dryRun) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

const key = process.env.DEVTO_API_KEY;
if (!key) throw new Error("DEVTO_API_KEY is not set");

const res = await fetch("https://dev.to/api/articles", {
  method: "POST",
  headers: { "api-key": key, "content-type": "application/json" },
  body: JSON.stringify(payload),
});
if (!res.ok) throw new Error(`dev.to HTTP ${res.status}: ${await res.text()}`);

const { url, slug } = await res.json();
console.log(publish ? `published: ${url}` : `draft: https://dev.to/dashboard (${slug})`);