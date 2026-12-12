import test from "node:test";
import assert from "node:assert/strict";
import { parseImage, shopImage } from "../src/shopimage.mjs";
import { against, rawResponse } from "./helpers/http.mjs";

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

test("tablecheck reads the shop header image from its CDN path", () => {
  const html = `<img src="https://cdn2.tablecheck.com/shops/6a959ad38e6176579132edaf/tc_header_images/lg/8b7dc607.png?1788193504">`;
  assert.equal(
    parseImage("tablecheck", html),
    "https://cdn2.tablecheck.com/shops/6a959ad38e6176579132edaf/tc_header_images/lg/8b7dc607.png?1788193504",
  );
});

test("a page with no photo yields null", () => {
  assert.equal(parseImage("tablecheck", "<html><body>nothing</body></html>"), null);
});
test("a shop without a page URL caches nothing for the shop", async () => {
  const page = () => rawResponse(`<meta property="og:image" content="https://img/pc.jpg">`, 200, "text/html");
  const bare = await against(page, () => shopImage({ provider: "pocketconcierge", shop: "photo-test" }));
  assert.equal(bare.result, null);
  assert.deepEqual(bare.calls, []);
  const full = await against(page, () =>
    shopImage({ provider: "pocketconcierge", shop: "photo-test", url: "https://pocket-concierge.jp/restaurants/1" }));
  assert.equal(full.result, "https://img/pc.jpg");
});
