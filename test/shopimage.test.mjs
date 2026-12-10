import test from "node:test";
import assert from "node:assert/strict";
import { parseImage } from "../src/shopimage.mjs";

test("reads og:image in either attribute order and decodes entities", () => {
  assert.equal(
    parseImage("hotpepper", `<meta property="og:image" content="https://img/x.jpg?a=1&amp;b=2">`),
    "https://img/x.jpg?a=1&b=2",
  );
  assert.equal(
    parseImage("pocketconcierge", `<meta content='https://img/y.jpg' property='og:image' />`),
    "https://img/y.jpg",
  );
});

test("tabelog falls back to the shop photo when og:image is absent", () => {
  const html = `<img class="p-main-photos__slider-image" width="660" src="https://tblg.k-img.com/resize/660x370c/x.jpg?token=1&amp;api=v2">`;
  assert.equal(parseImage("tabelog", html), "https://tblg.k-img.com/resize/660x370c/x.jpg?token=1&api=v2");
});

test("a site-wide preview is not a shop photo", () => {
  assert.equal(parseImage("resy", `<meta property="og:image" content="https://s3.amazonaws.com/resy.com/images/social/facebook-preview.png">`), null);
});

test("a page with no photo yields null", () => {
  assert.equal(parseImage("tablecheck", "<html><body>nothing</body></html>"), null);
});