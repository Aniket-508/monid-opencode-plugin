import assert from "node:assert/strict";
import test from "node:test";
import { normalizeResultCards } from "../src/shared/result-cards";

function cards(value: unknown) {
  const result = normalizeResultCards(value);
  assert.ok(result.kind === "cards", "expected a structured result preview");
  return result;
}

const tinyFishResult = {
  query: "Paseo plugin quickstart",
  results: [{
    position: 1,
    site_name: "paseo.sh",
    title: "Plugin quickstart - Paseo Docs",
    snippet: "Build your first plugin for Paseo.",
    url: "https://paseo.sh/docs/plugins",
  }],
};

test("the live TinyFish shape yields a ranked source card", () => {
  const result = cards(tinyFishResult);
  assert.equal(result.query, "Paseo plugin quickstart");
  assert.equal(result.total, 1);
  assert.deepEqual(result.cards, [{
    kind: "web",
    rank: 1,
    title: "Plugin quickstart - Paseo Docs",
    site: "paseo.sh",
    snippet: "Build your first plugin for Paseo.",
    link: { href: "https://paseo.sh/docs/plugins", host: "paseo.sh" },
  }]);
});

test("source actions keep signed HTTPS paths but drop malformed and credentialed URLs", () => {
  const href = "https://docs.example.com/Article?token=A%2BB%3D#section";
  const [good] = cards({ title: "Signed URL", url: href.replace(/^https/, "HTTPS") }).cards;
  assert.ok(good.kind === "web");
  assert.equal(good.link?.href, href);
  assert.equal(good.link?.host, "docs.example.com");
  for (const url of [
    "javascript:alert(1)", "data:image/png;base64,abc", "file:///etc/passwd", "paseo://commands/example",
    "http://docs.example.com", "//docs.example.com", "https:///another.example.com", "https://",
    "https://name:password@docs.example.com", "https://@docs.example.com", "https://name%40docs.example.com",
    "https://docs.example.com\\@another.example.com", "https://docs.example.com:99999",
    "https://bad-label-.example.com", "https://docs.example.com/path%ZZ", "https://docs.example.com\n/hidden",
  ]) {
    const [card] = cards({ title: "Unsafe source", snippet: "Still readable", url }).cards;
    assert.ok(card.kind === "web");
    assert.equal(card.link, undefined, url);
    assert.equal(card.snippet, "Still readable");
  }
});

test("places use reported rating and coordinates, with separately validated image choices", () => {
  const result = cards({ data: {
    map_preview: { url: "https://maps.example.com/lisbon.png" },
    places: [
      {
        name: "Example café", formatted_address: "Lisboa, Portugal", rating: "4.8", reviewCount: 0,
        gps_coordinates: { latitude: "38.72", longitude: -9.14 },
        image_url: "https://photos.example.com/coffee.jpg", url: "https://cafe.example.com/",
      },
      {
        name: "No usable map pin", rating: true, reviewCount: -5, location: { lat: 90.1, lng: 10 },
        coordinates: { lat: 5, lng: -181 }, lat: 4, geo: { lng: 12 },
        website: "javascript:alert(1)", map_preview: "https://user:pass@maps.example.com/map.png",
        photo: "data:image/png;base64,abc",
      },
      { name: "Zero coordinates", latitude: 0, longitude: 0 },
    ],
  } });
  assert.equal(result.mapPreview?.href, "https://maps.example.com/lisbon.png");
  const [cafe, invalid, zero] = result.cards;
  assert.ok(cafe.kind === "place" && invalid.kind === "place" && zero.kind === "place");
  assert.equal(cafe.address, "Lisboa, Portugal");
  assert.equal(cafe.rating, 4.8);
  assert.equal(cafe.reviews, 0);
  assert.equal(cafe.map?.href, "https://www.google.com/maps/search/?api=1&query=38.72%2C-9.14");
  assert.equal(cafe.photo?.href, "https://photos.example.com/coffee.jpg");
  assert.equal(cafe.website?.href, "https://cafe.example.com/");
  assert.equal(invalid.map, undefined);
  assert.equal(invalid.mapPreview, undefined);
  assert.equal(invalid.website, undefined);
  assert.equal(invalid.photo, undefined);
  assert.equal(invalid.rating, undefined);
  assert.equal(invalid.reviews, undefined);
  assert.equal(zero.map?.href, "https://www.google.com/maps/search/?api=1&query=0%2C0");
});

test("typed media can use signed URLs without turning article artwork into an image result", () => {
  const [video, article, photo] = cards({ output: { results: [
    { title: "Video", mime_type: "video/mp4", download_url: "https://cdn.example.com/signed?k=clip", poster: "https://cdn.example.com/poster.webp" },
    { headline: "Article", link: "https://news.example.com/story", image_url: "https://cdn.example.com/hero.png" },
    { content_type: "image/png", download_url: "https://cdn.example.com/signed?k=image" },
  ] } }).cards;
  assert.ok(video.kind === "media" && article.kind === "web" && photo.kind === "media");
  assert.equal(video.video?.href, "https://cdn.example.com/signed?k=clip");
  assert.equal(video.image?.href, "https://cdn.example.com/poster.webp");
  assert.equal(article.link?.href, "https://news.example.com/story");
  assert.equal(article.rank, undefined);
  assert.equal(photo.image?.href, "https://cdn.example.com/signed?k=image");
  assert.equal(photo.video, undefined);
  assert.equal(cards({ images: ["https://cdn.example.com/opaque?signature=1"] }).cards[0].kind, "media");
  assert.equal(normalizeResultCards({ images: ["https://cdn.example.com/image.svg"] }).kind, "raw");
  assert.equal(normalizeResultCards({ videos: ["https://cdn.example.com/image.jpg"] }).kind, "raw");
  assert.equal(normalizeResultCards({ video_url: "custom://open", thumbnail_url: "file:///private/preview.png" }).kind, "raw");
});

test("record previews show bounded, real fields and never invent rank or a total", () => {
  const result = cards({ data: { records: Array.from({ length: 12 }, (_, index) => ({
    active: false, amount: index, note: "n".repeat(300), visible: "yes", currency: "USD", internal: "from raw output",
  })) } });
  const first = result.cards[0];
  assert.ok(first.kind === "record");
  assert.equal(result.total, 12);
  assert.equal(result.cards.length, 8);
  assert.equal(first.rank, undefined);
  assert.deepEqual(first.fields.map((field) => field.label), ["active", "amount", "note", "visible", "currency"]);
  assert.equal(first.fields[0].value, "false");
  assert.equal(first.fields[1].value, "0");
  assert.match(first.fields[2].value, /^n{239}…$/);
});

test("malformed rows, excessive nesting and unrecognized result shapes use raw output", () => {
  for (const value of [
    null, false, "<strong>not markup</strong>", {}, { payload: [{ title: "Arbitrary key" }] },
    { data: { output: { response: { results: tinyFishResult.results } } } },
    { result: { results: [] } },
    { data: { results: [tinyFishResult.results[0], "unexpected row"] } },
    { results: [...Array.from({ length: 10 }, () => tinyFishResult.results[0]), null] },
    { results: [{ details: { nested: true } }] },
  ]) {
    assert.equal(normalizeResultCards(value).kind, "raw", JSON.stringify(value));
  }
});
