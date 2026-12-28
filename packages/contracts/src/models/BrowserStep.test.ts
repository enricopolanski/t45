import { assert, describe, it } from "@effect/vitest";

import { getWebsite, saysText } from "./BrowserStep.ts";

describe("what a page says", () => {
  it("is the same however the page breaks its lines or writes its capitals", () => {
    assert.isTrue(saysText("Order\n   CONFIRMED today", "order confirmed"));
  });

  it("isn't a number that is only a part of another", () => {
    assert.isTrue(saysText("Article 4711, blue", "4711"));
    assert.isFalse(saysText("Article 47110", "4711"));
    assert.isFalse(saysText("Weighs 10.50 kg", "0.50"));
    assert.isFalse(saysText("Weighs 0.505 kg", "0.50"));
  });
});

describe("a website", () => {
  it("is the same under all of its names", () => {
    assert.equal(getWebsite("https://www.shop.example/a"), "shop.example");
    assert.equal(getWebsite("https://login.shop.example/b"), "shop.example");
  });

  it("is another one where many share an ending", () => {
    assert.equal(getWebsite("https://www.shop.co.uk/"), "shop.co.uk");
    assert.notEqual(getWebsite("https://shop.co.uk/"), getWebsite("https://news.co.uk/"));
  });
});
