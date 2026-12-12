import test from "node:test";
import assert from "node:assert/strict";
import { attr, decodeEntities, hasAttr, stripTags } from "../src/html.mjs";
import { parseReview } from "../src/tablecheck-forms.mjs";

test("entities decode once, as a browser reads them", () => {
  assert.equal(decodeEntities("a &amp; b &lt;i&gt; &#39;x&#x27; &quot;"), `a & b <i> 'x' "`);
  // One pass: an escaped entity stays an entity.
  assert.equal(decodeEntities("&amp;lt;"), "&lt;");
  // NUL, a lone surrogate, and a code point past Unicode are the replacement character.
  assert.equal(decodeEntities("&#0;&#xD800;&#x110000;"), "���");
  assert.equal(decodeEntities("&nbsp;"), "&nbsp;");
});

test("attributes are read decoded; a missing one is undefined", () => {
  const tag = '<input type="hidden" name="a&amp;b" value="x&amp;y" disabled>';
  assert.equal(attr(tag, "name"), "a&b");
  assert.equal(attr(tag, "value"), "x&y");
  assert.equal(attr(tag, "id"), undefined);
  assert.equal(hasAttr(tag, "disabled"), true);
  assert.equal(hasAttr(tag, "checked"), false);
});

test("visible text drops tags, scripts and styles before decoding", () => {
  assert.equal(stripTags("<p>a &lt;b&gt;</p><script>x()</script><style>p{}</style>\n  c"), "a <b> c");
});

test("a checkout form posts back attribute values decoded, never twice", () => {
  const html = `<form id="resreview-form" action="/r">
    <input type="hidden" name="authenticity_token" value="t+k/9=">
    <input type="hidden" name="note" value="Fish &amp; chips &amp;amp; more">
    <input type="checkbox" name="agree" value="1" checked>
    <input type="text" name="off" value="x" disabled>
    <select name="seat"><option value="a&amp;b" selected>A</option></select>
    <select name="time"><option value="17:00" disabled>5pm</option><option value="18:00">6pm</option><option value="19:00" selected>7pm</option></select>
    <select name="first"><option value="x" disabled>X</option><option value="y">Y</option></select>
    <select name="gone" disabled><option value="z">Z</option></select>
    <textarea name="memo" disabled>no</textarea>
  </form>`;
  const { entries } = parseReview(html);
  assert.deepEqual(entries, [
    ["authenticity_token", "t+k/9="],
    ["note", "Fish & chips &amp; more"],
    // A boolean attribute last in its tag still counts.
    ["agree", "1"],
    ["seat", "a&b"],
    // The selected option wins, a disabled one is skipped, and a disabled select or textarea is not posted.
    ["time", "19:00"],
    ["first", "y"],
  ]);
});
