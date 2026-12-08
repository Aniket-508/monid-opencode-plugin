type RecordData = Record<string, unknown>;
export type ResultLink = { href: string; host: string };

type Ranked = { rank?: number };
export type ResultCard =
  | (Ranked & { kind: "web"; title: string; site?: string; snippet?: string; link?: ResultLink })
  | (Ranked & {
      kind: "place"; title: string; address?: string; rating?: number; reviews?: number;
      map?: ResultLink; mapPreview?: ResultLink; photo?: ResultLink; website?: ResultLink;
    })
  | (Ranked & { kind: "media"; title?: string; video?: ResultLink; image?: ResultLink })
  | (Ranked & {
      kind: "record"; title?: string; summary?: string; link?: ResultLink;
      fields: { label: string; value: string }[];
    });

export type ResultCardsModel = { kind: "raw" } | {
  kind: "cards"; cards: ResultCard[]; total: number; query?: string; mapPreview?: ResultLink;
};

type Hint = "web" | "place" | "image" | "video" | undefined;
const CARD_LIMIT = 8;
const FIELD_LIMIT = 5;
const ENVELOPE_DEPTH = 3;
const ENVELOPES: readonly (readonly [string, Hint])[] = [
  ["organic_results", "web"], ["web_results", "web"], ["web", "web"], ["articles", "web"], ["news", "web"],
  ["local_results", "place"], ["places", "place"], ["images", "image"], ["videos", "video"],
  ["results", undefined], ["items", undefined], ["records", undefined], ["data", undefined],
  ["result", undefined], ["output", undefined], ["response", undefined],
];
const TITLES = ["title", "headline", "name", "displayName"];
const SUMMARIES = ["snippet", "summary", "description", "text", "excerpt"];
const LINKS = ["url", "link", "href", "website"];
const RANKS = ["position", "rank"];
const PHOTOS = ["image_url", "imageUrl", "image", "photo_url", "photoUrl", "photo"];
const THUMBNAILS = ["thumbnail", "thumbnail_url", "thumbnailUrl", "poster"];
const GENERIC_USED_FIELDS = new Set([...TITLES, ...SUMMARIES, ...LINKS, ...RANKS]);
const IMAGE_PATH = /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i;
const VIDEO_PATH = /\.(?:mp4|webm|mov|m4v)$/i;
const DOCUMENT_PATH = /\.(?:svgz?|html?|pdf|zip|json|mp3|wav)$/i;

function record(value: unknown): RecordData | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordData : undefined;
}

function pick<T>(item: RecordData, keys: readonly string[], read: (value: unknown) => T | undefined) {
  for (const key of keys) {
    if (!Object.hasOwn(item, key)) continue;
    const value = read(item[key]);
    if (value !== undefined) return value;
  }
}

function text(value: unknown, limit = 160) {
  if (typeof value !== "string") return;
  const clean = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean || undefined;
}

function decimal(value: unknown) {
  if (typeof value === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function count(value: unknown) {
  const number = decimal(value);
  return number !== undefined && number >= 0 && Number.isSafeInteger(number) ? number : undefined;
}

function ratingNumber(value: unknown) {
  const number = decimal(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function https(value: unknown): ResultLink | undefined {
  if (typeof value !== "string" || value.length > 4096 ||
    /[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\\<>"]|%(?![a-f\d]{2})/i.test(value)) return;

  // Native's URL polyfill does not validate absolute URLs and can rewrite their paths.
  // Accept an unambiguous DNS name (including punycode) or canonical IPv4 and preserve the signed path.
  const authority = /^https:\/\/([a-z\d.-]+)(?::(\d{1,5}))?(?=[/?#]|$)/i.exec(value);
  if (!authority || authority[1].length > 253 || (authority[2] && Number(authority[2]) > 65535)) return;
  const labels = authority[1].replace(/\.$/, "").split(".");
  if (!labels.every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return;
  if (/^(?:\d+|0x[a-f\d]*)$/i.test(labels[labels.length - 1]) &&
    (labels.length !== 4 || !labels.every((label) => /^(?:0|[1-9]\d{0,2})$/.test(label) && Number(label) <= 255))) return;
  return { href: value.startsWith("https://") ? value : `https://${value.slice(8)}`, host: authority[0].slice(8) };
}

function fileKind(link: ResultLink) {
  const location = /^https:\/\/[^/?#]+(\/[^?#]*)/.exec(link.href)?.[1] ?? "";
  if (IMAGE_PATH.test(location)) return "image";
  if (VIDEO_PATH.test(location)) return "video";
  if (DOCUMENT_PATH.test(location)) return "other";
}

function asset(value: unknown) {
  const nested = record(value);
  return nested ? pick(nested, ["url", "src", "href"], https) : https(value);
}

function imageAsset(value: unknown) {
  const link = asset(value);
  if (!link) return;
  const kind = fileKind(link);
  if (kind === undefined || kind === "image") return link;
}

function videoAsset(value: unknown) {
  const link = asset(value);
  if (!link) return;
  const kind = fileKind(link);
  if (kind === undefined || kind === "video") return link;
}

function mapPreview(item: RecordData) {
  return pick(item, ["map_preview", "map_preview_url", "mapPreview", "map_image_url", "static_map_url"], imageAsset);
}

function mapLink(item: RecordData): ResultLink | undefined {
  for (const location of [item, item.gps_coordinates, item.coordinates, item.geo, item.location, record(item.geometry)?.location]) {
    const point = record(location);
    if (!point) continue;
    const lat = pick(point, ["latitude", "lat"], decimal);
    const lon = pick(point, ["longitude", "lon", "lng"], decimal);
    if (lat !== undefined && lon !== undefined && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      return { href: `https://www.google.com/maps/search/?api=1&query=${lat}%2C${lon}`, host: "www.google.com" };
    }
  }
}

function mediaString(value: unknown, hint: Hint): ResultCard | undefined {
  const link = https(value);
  if (!link) return;
  const kind = fileKind(link);
  if (kind && hint && hint !== kind) return;
  if (kind === "video" || (!kind && hint === "video")) return { kind: "media", video: link };
  if (kind === "image" || (!kind && hint === "image")) return { kind: "media", image: link };
}

function normalizeCard(item: RecordData, hint: Hint, inList: boolean): ResultCard | undefined {
  const title = pick(item, TITLES, text);
  const rank = pick(item, RANKS, count);
  const link = pick(item, LINKS, https);
  const address = pick(item, ["formatted_address", "formattedAddress", "address"], text);
  const map = title ? mapLink(item) : undefined;
  const type = pick(item, ["type", "kind"], text)?.toLowerCase();
  if (title && (hint === "place" || type === "place" || map || address)) {
    return {
      kind: "place", title, rank, address, map, website: link,
      rating: pick(item, ["rating", "stars", "averageRating"], ratingNumber),
      reviews: pick(item, ["reviews_count", "review_count", "reviewCount", "user_ratings_total", "reviews"], count),
      mapPreview: mapPreview(item),
      photo: pick(item, PHOTOS, imageAsset) ?? pick(item, THUMBNAILS, imageAsset),
    };
  }

  const mime = pick(item, ["content_type", "mime_type", "mimeType"], text)?.toLowerCase();
  const download = link ?? pick(item, ["download_url", "download_link", "downloadUrl", "src"], https);
  const file = download && fileKind(download);
  const expectsVideo = hint === "video" || type === "video" || mime?.startsWith("video/");
  const expectsImage = hint === "image" || type === "image" || type === "photo" || mime?.startsWith("image/");
  const snippetField = text(item.snippet, 320);
  const expectsWeb = hint === "web" || type === "article" || type === "search_result";
  const video = pick(item, ["video_url", "videoUrl", "video"], videoAsset) ??
    (file === "video" || (file === undefined && expectsVideo) ? download : undefined);
  const image = pick(item, PHOTOS, imageAsset);
  if (video || expectsVideo) {
    const thumbnail = pick(item, THUMBNAILS, imageAsset) ?? image;
    if (video || thumbnail) return { kind: "media", title, rank, video, image: thumbnail };
  }
  const directImage = file === "image" || (file === undefined && expectsImage) ? download : undefined;
  const preview = image ?? (expectsImage ? pick(item, THUMBNAILS, imageAsset) : undefined);
  if (directImage || (preview && (expectsImage || (!link && !expectsWeb && !snippetField)))) {
    return { kind: "media", title, rank, image: preview ?? directImage };
  }
  const site = pick(item, ["site_name", "siteName", "domain", "publisher", "source"],
    (value) => text(value) ?? text(record(value)?.name));
  const snippet = pick(item, SUMMARIES, (value) => text(value, 320));
  const webTitle = pick(item, ["title", "headline"], text);
  if (title && (expectsWeb || (webTitle && (link || site || rank !== undefined || snippetField)))) {
    return { kind: "web", title, rank, site: site ?? link?.host, snippet, link };
  }

  if (!inList && (!title || (!snippet && !link))) return;
  const fields: { label: string; value: string }[] = [];
  for (const key in item) {
    if (!Object.hasOwn(item, key) || GENERIC_USED_FIELDS.has(key)) continue;
    const value = item[key];
    const label = text(key, 60);
    const display = typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
      ? String(value) : text(value, 240);
    if (label && display !== undefined) fields.push({ label, value: display });
    if (fields.length === FIELD_LIMIT) break;
  }
  if (title || snippet || fields.length || link) return { kind: "record", title, summary: snippet, rank, link, fields };
}

type Cards = Extract<ResultCardsModel, { kind: "cards" }>;

function normalizeList(items: unknown[], hint: Hint): Cards | undefined {
  if (!items.length) return;
  const cards: ResultCard[] = [];
  for (let index = 0; index < items.length; index++) {
    const value = items[index];
    const row = record(value);
    if (index >= CARD_LIMIT && row) continue;
    const card = row ? normalizeCard(row, hint, true) :
      hint === "image" || hint === "video" ? mediaString(value, hint) : undefined;
    if (!card) return;
    if (index < CARD_LIMIT) cards.push(card);
  }
  return { kind: "cards", cards, total: items.length };
}

function findCards(value: unknown, hint: Hint, depth: number): ResultCardsModel | undefined {
  if (Array.isArray(value)) return normalizeList(value, hint) ?? { kind: "raw" };
  const item = record(value);
  if (!item) {
    const card = mediaString(value, hint);
    return card ? { kind: "cards", cards: [card], total: 1 } : undefined;
  }
  if (depth < ENVELOPE_DEPTH) {
    for (const [key, nextHint] of ENVELOPES) {
      if (!Object.hasOwn(item, key)) continue;
      const entry = item[key];
      const typed = nextHint ?? hint;
      if (!Array.isArray(entry) && !record(entry)) continue;
      if (Array.isArray(entry) && !entry.length) continue;
      const result = findCards(entry, typed, depth + 1);
      if (!result) continue;
      // A malformed collection should not be mistaken for an alternate preview.
      if (result.kind === "raw") return result;
      result.query ??= text(item.query, 200);
      if (result.cards.every((card) => card.kind === "place")) result.mapPreview ??= mapPreview(item);
      return result;
    }
  }
  const card = normalizeCard(item, hint, false);
  return card ? { kind: "cards", cards: [card], total: 1 } : undefined;
}

export function normalizeResultCards(value: unknown): ResultCardsModel {
  return findCards(value, undefined, 0) ?? { kind: "raw" };
}
