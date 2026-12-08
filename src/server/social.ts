import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  socialResult,
  type SocialAction, type SocialComment, type SocialPlatform, type SocialPost, type SocialProfile, type SocialRequest,
  type SocialResult, type SocialStats, type SocialStatus, type SocialTranscript,
} from "../shared/social";
import { type EndpointDetails, type Receipt } from "../shared/monid";
import type { Monid } from "./monid-cli";

const PROVIDER = "sft";
const MAX_ITEMS = 50;
const MAX_SEGMENTS = 160;
const OPENING_MS = 6_000;

export const SOCIAL_TOOLS: Record<SocialPlatform, Partial<Record<SocialAction, string>>> = {
  reddit: {
    search: "/free/reddit/search", posts: "/free/reddit/subreddit-posts", post: "/free/reddit/post",
    comments: "/free/reddit/comments", profile: "/free/reddit/user",
  },
  tiktok: {
    search: "/free/tiktok/search", posts: "/free/tiktok/videos", post: "/free/tiktok/video",
    comments: "/free/tiktok/comments", profile: "/free/tiktok/profile", transcript: "/free/tiktok/transcript",
  },
  youtube: {
    search: "/free/youtube/search", posts: "/free/youtube/channel-videos", post: "/free/youtube/video",
    comments: "/free/youtube/comments", profile: "/free/youtube/channel", transcript: "/free/youtube/transcript",
  },
  instagram: {
    posts: "/free/instagram/posts", reels: "/free/instagram/reels", comments: "/free/instagram/comments",
    profile: "/free/instagram/profile",
  },
};

const KIND: Record<SocialAction, "posts" | "comments" | "post" | "profile" | "transcript"> = {
  search: "posts", posts: "posts", reels: "posts", comments: "comments", post: "post",
  profile: "profile", transcript: "transcript",
};
const ROLE: Record<SocialAction, "query" | "handle" | "target"> = {
  search: "query", posts: "handle", reels: "handle", profile: "handle", post: "target",
  comments: "target", transcript: "target",
};
const LIMITS = { hour: 50, day: 200 };

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/gu;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const TAG = /#([^\W_][\w]{1,40})/gu;
const SENTENCE = /(?<=[.!?…])\s+/u;
const NUMBER_WORD = "(?:one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million|billion)";
const ACCOUNT = /@[\w.-]{2,60}|UC[\w-]{22}/u;

function text(value: unknown, limit = 400): string | undefined {
  if (value === null || value === undefined || typeof value === "boolean") return undefined;
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(CONTROL, "").trim();
  if (!cleaned) return undefined;
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

function https(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("https://") && value.length < 2000 && !/\s/u.test(value)
    ? value : undefined;
}

function count(value: unknown): number | undefined {
  if (value === null || value === undefined || typeof value === "boolean") return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === "string" && /^\s*\d{1,15}\s*$/u.test(value)) return Number(value);
  return undefined;
}

function when(value: unknown): number | undefined {
  if (value === null || value === undefined || typeof value === "boolean") return undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    const stamp = value < 1e11 ? value * 1000 : value;
    return stamp > 0 && stamp < 4.1e12 ? Math.trunc(stamp) : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{9,13}$/u.test(trimmed)) return when(Number(trimmed));
    const stamp = Date.parse(trimmed);
    return Number.isFinite(stamp) ? stamp : undefined;
  }
  return undefined;
}

function first<T>(item: Record<string, unknown>, keys: readonly string[], convert: (value: unknown) => T | undefined): T | undefined {
  for (const key of keys) {
    if (!Object.hasOwn(item, key)) continue;
    const found = convert(item[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nameOf(value: unknown): string | undefined {
  let source = value;
  if (record(source)) {
    const holder = record(source)!;
    source = holder.handle ?? holder.username ?? holder.name ?? holder.displayName ?? holder.title ?? holder.id;
  }
  const found = text(source, 80);
  return found?.replace(/^@/u, "");
}

function lookupName(item: Record<string, unknown>): string | undefined {
  for (const key of ["handle", "authorHandle", "channelHandle", "username", "author", "channel", "channelId"]) {
    let value = item[key];
    if (record(value)) value = record(value)?.handle ?? record(value)?.username;
    if (typeof value === "string" && ACCOUNT.test(value.trim())) return value.trim().replace(/^@/u, "");
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Input: a tool's own schema, filled from what the page knows
// ---------------------------------------------------------------------------

type Field = { part: "body" | "queryParams" | "pathParams"; key: string; spec: Record<string, unknown>; required: boolean };

const NAMES: Record<"query" | "handle" | "target", readonly string[]> = {
  query: ["query", "q", "keyword", "keywords", "search", "searchquery", "term", "text"],
  handle: ["handle", "username", "user", "account", "subreddit", "channel", "channelhandle", "name", "profile", "channelid", "url", "id"],
  target: ["video", "post", "url", "videourl", "posturl", "link", "id", "videoid", "postid"],
};
const LIMIT_NAMES = ["limit", "count", "maxresults", "max", "num", "size", "maxitems"];
const LANGUAGE_NAMES = ["language", "lang"];
const URLISH = /(url|link)$/iu;
const IDISH = /id$/iu;
const PROFILE_URL: Partial<Record<`${SocialPlatform}:${SocialAction | "*"}`, string>> = {
  "reddit:posts": "https://www.reddit.com/r/{}/",
  "reddit:profile": "https://www.reddit.com/user/{}/",
  "tiktok:*": "https://www.tiktok.com/@{}",
  "youtube:*": "https://www.youtube.com/@{}",
  "instagram:*": "https://www.instagram.com/{}/",
};

export function socialFields(detail: EndpointDetails): Field[] {
  const schema = record(detail.inputSchema) ?? {};
  const parts = ["body", "queryParams", "pathParams"] as const;
  const out: Field[] = [];
  for (const part of parts) {
    const source = record(schema[part]);
    const props = record(source?.properties);
    if (!props) continue;
    const required = Array.isArray(source?.required) ? source.required.filter((key): key is string => typeof key === "string") : [];
    for (const [key, spec] of Object.entries(props)) {
      if (record(spec)) out.push({ part, key, spec: record(spec)!, required: required.includes(key) });
    }
  }
  return out;
}

function kindOf(spec: Record<string, unknown>) {
  const kind = spec.type;
  return String(Array.isArray(kind) && kind.length ? kind[0] : kind ?? "string");
}

function examples(spec: Record<string, unknown>) {
  const parts: unknown[] = [spec.description, spec.example, spec.pattern, spec.default];
  if (Array.isArray(spec.examples)) parts.push(...spec.examples);
  return parts.filter((part): part is string | number => typeof part === "string" || typeof part === "number").join(" ");
}

export function handleOf(value: string): string {
  const source = String(value ?? "").trim();
  if (source.startsWith("https://") || source.startsWith("http://")) {
    try {
      const parts = new URL(source).pathname.split("/").filter(Boolean);
      if (parts.length >= 2 && ["r", "u", "user", "c", "channel"].includes(parts[0]!)) return parts[1]!;
      return (parts[0] ?? "").replace(/^@/u, "");
    } catch {
      return "";
    }
  }
  return source.replace(/^(?:\/?[ru]\/|@)/u, "").replace(/^\/|\/$/gu, "").trim();
}

export function postIdOf(platform: SocialPlatform, value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(String(value ?? ""));
  } catch {
    return undefined;
  }
  const path = url.pathname;
  if (platform === "youtube") {
    if (url.hostname.endsWith("youtu.be")) return path.replace(/^\/|\/$/gu, "").split("/")[0] || undefined;
    const found = url.searchParams.get("v");
    if (found) return found;
    return /(?:shorts|embed|live)\/([\w-]{6,})/u.exec(path)?.[1];
  }
  if (platform === "tiktok") return /\/video\/(\d+)/u.exec(path)?.[1];
  if (platform === "reddit") return /\/comments\/([a-z0-9]+)/iu.exec(path)?.[1];
  if (platform === "instagram") return /\/(?:p|reel|reels|tv)\/([\w-]+)/u.exec(path)?.[1];
  return undefined;
}

function postUrlOf(platform: SocialPlatform, id: string) {
  if (platform === "youtube") return `https://www.youtube.com/watch?v=${id}`;
  if (platform === "reddit") return `https://www.reddit.com/comments/${id}/`;
  return undefined;
}

function fit(spec: Record<string, unknown>, value: unknown) {
  if (kindOf(spec) === "array") return [value];
  if ((kindOf(spec) === "integer" || kindOf(spec) === "number") && typeof value === "string" && /^\d+$/u.test(value)) return Number(value);
  return value;
}

function fillDefault(spec: Record<string, unknown>) {
  if (spec.default !== undefined && spec.default !== null) return spec.default;
  if (Array.isArray(spec.enum) && spec.enum.length) return spec.enum[0];
  return undefined;
}

export function buildSocialInput(detail: EndpointDetails, platform: SocialPlatform, action: SocialAction, params: SocialRequest): Record<string, Record<string, unknown>> {
  const role = ROLE[action];
  const known = socialFields(detail);
  if (!known.length) throw new Error(`Monid did not report an input for ${detail.endpoint || action}.`);
  const byName = new Map(known.map((field) => [field.key.toLowerCase(), field]));
  const query = String(params.query ?? "").trim();
  const handle = role === "handle" ? handleOf(params.handle ?? params.url ?? "") : "";
  const url = https(String(params.url ?? "").trim());
  const postId = String(params.id ?? "").trim() || (url ? postIdOf(platform, url) : undefined);

  function valueFor(field: Field): unknown {
    if (role === "query") return query || undefined;
    if (role === "handle") {
      if (!handle) return undefined;
      if (URLISH.test(field.key)) {
        const template = PROFILE_URL[`${platform}:${action}`] ?? PROFILE_URL[`${platform}:*`];
        return template ? template.replace("{}", handle) : undefined;
      }
      return examples(field.spec).includes("@") && platform !== "reddit" ? `@${handle}` : handle;
    }
    if (URLISH.test(field.key)) return url ?? (postId ? postUrlOf(platform, postId) : undefined);
    if (IDISH.test(field.key)) return postId;
    return postId ?? url;
  }

  let main: Field | undefined = NAMES[role]
    .map((name) => byName.get(name))
    .find((field): field is Field => field !== undefined && valueFor(field) !== undefined);
  if (!main) {
    const strings = known.filter((field) => kindOf(field.spec) === "string" || kindOf(field.spec) === "array");
    const needed = strings.filter((field) => field.required);
    const only = needed.length === 1 ? needed[0] : strings.length === 1 ? strings[0] : undefined;
    main = only && valueFor(only) !== undefined ? only : undefined;
  }
  if (!main) {
    if ((role === "query" && !query) || (role === "handle" && !handle) || (role === "target" && !(url || postId))) {
      const what = role === "query" ? "what to search for" : role === "handle" ? "an account, a channel or a subreddit" : "a post's link or id";
      throw new Error(`This needs ${what}.`);
    }
    const names = known.slice(0, 8).map((field) => field.key).join(", ");
    throw new Error(`${detail.endpoint} takes ${names}, and none of them is a place for the ${role}. The tool may have changed.`);
  }

  const out: Record<string, Record<string, unknown>> = { [main.part]: { [main.key]: fit(main.spec, valueFor(main)) } };

  const put = (names: readonly string[], value: unknown, low?: number) => {
    const field = names.map((name) => byName.get(name)).find((entry): entry is Field => entry !== undefined && entry.key !== main!.key);
    if (!field || value === undefined || value === null) return;
    if (typeof value === "number" && Number.isInteger(value)) {
      let next = value;
      const top = field.spec.maximum;
      if (typeof top === "number") next = Math.min(next, Math.trunc(top));
      if (low !== undefined) next = Math.max(next, low);
      if (Array.isArray(field.spec.enum) && !field.spec.enum.includes(next)) return;
      (out[field.part] ??= {})[field.key] = next;
      return;
    }
    if (Array.isArray(field.spec.enum) && !field.spec.enum.includes(value)) return;
    (out[field.part] ??= {})[field.key] = value;
  };

  if (typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit > 0) put(LIMIT_NAMES, params.limit, 1);
  const language = String(params.language ?? "").trim().slice(0, 12);
  if (language) put(LANGUAGE_NAMES, language);

  for (const field of known) {
    if (!field.required || field.key in (out[field.part] ?? {})) continue;
    let value = fillDefault(field.spec);
    const lower = field.key.toLowerCase();
    if (value === undefined && LANGUAGE_NAMES.includes(lower)) value = "en";
    if (value === undefined && LIMIT_NAMES.includes(lower)) {
      const top = field.spec.maximum;
      value = typeof top === "number" && top >= 1 ? Math.min(Math.trunc(top), 20) : 20;
    }
    if (value === undefined) throw new Error(`${detail.endpoint} needs "${field.key}", which the Social page does not know how to fill. The tool may have changed.`);
    (out[field.part] ??= {})[field.key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Output: rows a page can draw
// ---------------------------------------------------------------------------

const LIST_KEYS = ["posts", "videos", "items", "results", "data", "comments", "reels", "people"] as const;

function rows(output: unknown, depth = 0): Record<string, unknown>[] | undefined {
  if (Array.isArray(output)) {
    return output.length && output.slice(0, 5).every((row) => record(row)) ? output.map((row) => record(row)!) : undefined;
  }
  const item = record(output);
  if (!item || depth > 3) return undefined;
  for (const key of LIST_KEYS) {
    if (!(key in item)) continue;
    const found = rows(item[key], depth + 1);
    if (found) return found;
  }
  let best: Record<string, unknown>[] | undefined;
  for (const value of Object.values(item)) {
    const found = rows(value, depth + 1);
    if (found && (!best || found.length > best.length)) best = found;
  }
  return best;
}

const RECORD_KEYS = ["data", "result", "profile", "post", "video", "channel", "user", "account", "transcript"] as const;

function findRecord(output: unknown, marks: readonly string[], depth = 0): Record<string, unknown> | undefined {
  const item = record(output);
  if (!item || depth > 4) return undefined;
  if (marks.some((mark) => mark in item)) return item;
  for (const key of RECORD_KEYS) {
    const found = findRecord(item[key], marks, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function postRow(item: Record<string, unknown>, platform: SocialPlatform): SocialPost {
  const body = first(item, ["text", "caption", "description", "body", "selftext"], (value) => text(value, 600));
  const row: SocialPost = {
    id: first(item, ["id", "videoId", "postId"], (value) => text(value, 80)),
    url: first(item, ["url", "link", "permalink"], https),
    title: first(item, ["title", "headline"], (value) => text(value, 240)),
    text: body,
    author: first(item, ["author", "handle", "username", "user", "owner"], nameOf),
    community: first(item, ["subreddit", "channel", "channelName"], nameOf),
    handle: lookupName(item),
    likes: first(item, ["likes", "score", "upvotes", "likeCount"], count),
    comments: first(item, ["comments", "commentCount", "numComments"], count),
    shares: first(item, ["shares", "shareCount"], count),
    views: first(item, ["views", "viewCount", "playCount", "plays"], count),
    seconds: first(item, ["durationSeconds", "duration"], count),
    at: first(item, ["postedAt", "createdAt", "publishedAt", "date", "timestamp"], when),
    image: first(item, ["thumbnailUrl", "thumbnail", "cover", "image"], https),
    ratio: typeof item.upvoteRatio === "number" && item.upvoteRatio >= 0 && item.upvoteRatio <= 1 ? item.upvoteRatio : undefined,
    platform,
  };
  const rawTags = Array.isArray(item.hashtags) ? item.hashtags : undefined;
  const found = rawTags
    ? rawTags.slice(0, 12).map((tag) => text(tag, 40))
    : [...`${row.title ?? ""} ${body ?? ""}`.matchAll(TAG)].map((match) => match[0]).slice(0, 12);
  const tags = found.filter((tag): tag is string => Boolean(tag)).map((tag) => tag.replace(/^#/u, "").toLowerCase());
  if (tags.length) row.tags = tags;
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) as SocialPost;
}

function commentRow(item: Record<string, unknown>) {
  return Object.fromEntries(Object.entries({
    id: first(item, ["id", "commentId"], (value) => text(value, 80)),
    author: first(item, ["author", "handle", "username", "user"], nameOf),
    text: first(item, ["text", "body", "content"], (value) => text(value, 700)),
    likes: first(item, ["likes", "score", "likeCount"], count),
    replies: first(item, ["replies", "replyCount"], count),
    at: first(item, ["postedAt", "createdAt", "date"], when),
    depth: first(item, ["depth"], count),
  }).filter(([, value]) => value !== undefined));
}

function profileRow(item: Record<string, unknown>, platform: SocialPlatform): SocialProfile {
  return Object.fromEntries(Object.entries({
    handle: first(item, ["handle", "username", "name"], nameOf),
    name: first(item, ["displayName", "title", "fullName"], (value) => text(value, 120)),
    bio: first(item, ["bio", "description", "about"], (value) => text(value, 500)),
    followers: first(item, ["followers", "subscribers", "followerCount"], count),
    following: first(item, ["following", "followingCount"], count),
    posts: first(item, ["posts", "videos", "videoCount", "postCount"], count),
    likes: first(item, ["likes", "hearts", "likeCount"], count),
    postKarma: first(item, ["postKarma"], count),
    commentKarma: first(item, ["commentKarma"], count),
    verified: typeof item.verified === "boolean" ? item.verified : undefined,
    private: typeof item.private === "boolean" ? item.private : undefined,
    avatar: first(item, ["avatarUrl", "avatar", "thumbnailUrl"], https),
    url: first(item, ["url", "link"], https),
    link: first(item, ["externalUrl", "website"], https),
    joined: first(item, ["joinedAt", "createdAt"], when),
    channelId: first(item, ["channelId"], (value) => text(value, 60)),
    platform,
  }).filter(([, value]) => value !== undefined)) as SocialProfile;
}

export function hookKind(opening: string): string {
  const text = (opening || "").trim().toLowerCase();
  const first = text ? text.split(SENTENCE)[0]! : "";
  if (first.includes("?") || /^(what|why|how|who|when|where|which|did|do|does|is|are|can|could|would|have|ever)\b/u.test(first)) return "question";
  if (new RegExp(`(^|\\s)(\\$?\\d[\\d,.]*%?|${NUMBER_WORD})(\\s|$)`, "u").test(first)) return "number";
  if (/^(stop|don'?t|do not|never|always|watch|look|listen|imagine|try|let me|let's|here'?s|here is|this is|meet)\b/u.test(first)) return "command";
  if (/^(i|i'?m|i'?ve|i'?d|my|we|we'?re|our|so i)\b/u.test(first)) return "story";
  if (/\byou(r|'re|'ve|'ll)?\b/u.test(first)) return "you";
  return "claim";
}

function transcriptRow(item: Record<string, unknown>): SocialTranscript {
  const segments: { s: number; d: number; t: string }[] = [];
  for (const part of Array.isArray(item.segments) ? item.segments : []) {
    const entry = record(part);
    if (!entry) continue;
    const said = text(entry.text, 300);
    if (!said) continue;
    segments.push({ s: count(entry.startMs) ?? 0, d: count(entry.durationMs) ?? 0, t: said });
  }
  const full = text(item.text, 12_000) ?? segments.map((part) => part.t).join(" ").slice(0, 12_000);
  let opening = "";
  for (const part of segments) {
    if (opening && (part.s >= OPENING_MS || opening.length > 200)) break;
    opening = `${opening} ${part.t}`.trim();
  }
  if (!opening && full) opening = full.split(SENTENCE).slice(0, 2).join(" ");
  opening = opening.replace(/\s+/gu, " ").slice(0, 280).trim();
  const last = segments.at(-1);
  return Object.fromEntries(Object.entries({
    videoId: first(item, ["videoId", "id"], (value) => text(value, 80)),
    language: text(item.language, 12),
    text: full,
    opening: opening || undefined,
    hook: opening ? hookKind(opening) : undefined,
    words: full ? full.split(/\s+/u).length : 0,
    seconds: last ? Math.round((last.s + last.d) / 1000) : undefined,
    segments: segments.slice(0, MAX_SEGMENTS),
  }).filter(([, value]) => value !== undefined)) as SocialTranscript;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function socialStats(platform: SocialPlatform, items: SocialPost[], now = Date.now()): SocialStats {
  const metric = platform === "reddit" ? "likes" : "views";
  const typical = median(items.map((item) => item[metric]).filter((value): value is number => typeof value === "number"));
  for (const item of items) {
    const value = item[metric];
    if (typical && typeof value === "number" && items.length >= 5 && value >= typical * 3) {
      item.lift = Math.round(value / typical * 10) / 10;
    }
  }

  const total = (key: "views" | "likes" | "comments" | "shares") => {
    const known = items.map((item) => item[key]).filter((value): value is number => typeof value === "number");
    return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
  };
  const ranked = (key: "author" | "community", limit: number) => {
    const groups = new Map<string, { name: string; handle?: string; posts: number; reach: number | null; best: Record<string, unknown> | null }>();
    for (const item of items) {
      const name = item[key];
      if (!name) continue;
      const id = name.toLowerCase();
      let entry = groups.get(id);
      if (!entry) {
        entry = { name, posts: 0, reach: null, best: null };
        groups.set(id, entry);
      }
      if (key === "author" && item.handle) entry.handle = item.handle;
      entry.posts += 1;
      if (typeof item[metric] === "number") entry.reach = (entry.reach ?? 0) + item[metric]!;
      if (!entry.best || ((item[metric] ?? 0) > Number(entry.best[metric] ?? 0))) {
        entry.best = Object.fromEntries(["title", "text", "url", "image", metric]
          .map((field) => [field, item[field as keyof SocialPost]])
          .filter(([, value]) => value !== undefined && value !== null));
      }
    }
    return [...groups.values()]
      .sort((a, b) => (b.reach ?? 0) - (a.reach ?? 0) || b.posts - a.posts)
      .slice(0, limit);
  };

  const tags = new Map<string, number>();
  for (const item of items) for (const tag of new Set(item.tags ?? [])) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  const days: Record<string, number> = {};
  let fresh = 0;
  for (const item of items) {
    if (typeof item.at !== "number") continue;
    if (item.at >= now - 7 * 86_400_000 && item.at <= now) fresh += 1;
    const day = new Date(item.at).toISOString().slice(0, 10);
    days[day] = (days[day] ?? 0) + 1;
  }
  return {
    posts: items.length,
    metric,
    typical,
    views: total("views"),
    likes: total("likes"),
    comments: total("comments"),
    shares: total("shares"),
    creators: ranked("author", 10),
    communities: platform === "reddit" || platform === "youtube" ? ranked("community", 8) : [],
    tags: [...tags.entries()]
      .sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
      .slice(0, 10)
      .filter(([, posts]) => posts > 1 || tags.size <= 6)
      .map(([tag, posts]) => ({ tag, posts })),
    days,
    fresh,
    breakouts: items.filter((item) => item.lift).length,
  };
}

export function creatorSignal(items: SocialPost[], now = Date.now()) {
  const views = items.map((post) => post.views).filter((value): value is number => typeof value === "number");
  const typical = median(views);
  const reacted = items.reduce((sum, post) => sum + (typeof post.views === "number" && post.views > 0
    ? (post.likes ?? 0) + (post.comments ?? 0) + (post.shares ?? 0) : 0), 0);
  const seen = items.reduce((sum, post) => sum + (typeof post.views === "number" && post.views > 0 ? post.views : 0), 0);
  const times = items.map((post) => post.at).filter((value): value is number => typeof value === "number").sort((a, b) => a - b);
  const spanDays = times.length >= 3 ? (times.at(-1)! - times[0]!) / 86_400_000 : 0;
  const out = {
    posts: items.length,
    typicalViews: typical,
    bestViews: views.length ? Math.max(...views) : null,
    engagement: seen ? Math.round(reacted / seen * 10_000) / 10_000 : undefined,
    perWeek: spanDays >= 1 ? Math.round((times.length - 1) / spanDays * 7 * 10) / 10 : undefined,
    lastPostDays: times.length ? Math.round((now - times.at(-1)!) / 86_400_000 * 10) / 10 : undefined,
    steady: views.length && typical && Math.max(...views) > 0 ? Math.round(typical / Math.max(...views) * 1000) / 1000 : undefined,
    spark: items
      .slice()
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      .slice(-12)
      .map((post) => post.views ?? 0),
  };
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value !== undefined)) as SocialResult["signal"];
}

function providerMessage(receipt: Receipt) {
  for (const holder of [receipt.error, receipt.result]) {
    if (typeof holder === "string") return text(holder, 240);
    const item = record(holder);
    if (!item) continue;
    const found = ["message", "error", "detail", "reason"].map((key) => item[key]).find((value) => typeof value === "string");
    if (typeof found === "string") return text(found, 240);
  }
  return undefined;
}

export function shapeSocial(platform: SocialPlatform, action: SocialAction, receipt: Receipt): SocialResult {
  const status = receipt.status;
  const http = receipt.httpStatus;
  const base = {
    runId: receipt.runId,
    platform,
    action,
    kind: KIND[action],
    status,
    done: !["READY", "RUNNING", "STOPPING"].includes(status),
    httpStatus: http ?? null,
  };
  if (!base.done) return socialResult.parse(base);
  const message = providerMessage(receipt);
  if (status === "COMPLETED" && http === 404) {
    return socialResult.parse({ ...base, empty: true, note: message ?? "Nothing matched." });
  }
  if (status !== "COMPLETED" || (http !== undefined && http >= 400)) {
    const limited = http === 429 || Boolean(message && /rate.?limit|too many|quota/iu.test(message));
    return socialResult.parse({
      ...base,
      error: {
        code: limited ? "RATE_LIMITED" : status === "COMPLETED" ? "PROVIDER" : status,
        message: message ?? (limited ? "The free limit was reached." : status !== "COMPLETED"
          ? `The run ended as ${status.toLowerCase().replaceAll("_", " ")}.` : `The platform answered ${http}.`),
      },
    });
  }

  const output = receipt.result;
  const kind = KIND[action];
  const out: Record<string, unknown> = { ...base, empty: false };
  if (kind === "posts") {
    const found = rows(output) ?? [];
    const items = found.slice(0, MAX_ITEMS).map((row) => postRow(row, platform))
      .filter((item) => item.url || item.title || item.text);
    out.items = items;
    out.stats = socialStats(platform, items);
    if (ROLE[action] === "handle") out.signal = creatorSignal(items);
    out.empty = items.length === 0;
  } else if (kind === "comments") {
    const items = (rows(output) ?? []).slice(0, MAX_ITEMS).map(commentRow).filter((item) => item.text);
    out.items = items;
    out.empty = items.length === 0;
  } else if (kind === "post") {
    const found = findRecord(output, ["url", "title", "text", "id"]);
    out.post = found ? postRow(found, platform) : null;
    out.empty = !out.post;
  } else if (kind === "profile") {
    const found = findRecord(output, ["handle", "displayName", "followers", "username"]);
    out.profile = found ? profileRow(found, platform) : null;
    out.empty = !out.profile;
  } else {
    const found = findRecord(output, ["segments", "text", "videoId"]);
    out.transcript = found ? transcriptRow(found) : null;
    out.empty = !(record(out.transcript)?.text);
  }
  return socialResult.parse(out);
}

// ---------------------------------------------------------------------------
// The free limit, as far as this machine can count it
// ---------------------------------------------------------------------------

type Usage = { calls: [number, string][]; limitedUntil: number | null };
type Job = { platform: SocialPlatform; action: SocialAction; at: number; out?: SocialResult; error?: unknown };

export class SocialService {
  private readonly jobs = new Map<string, Job>();
  private readonly done = new Map<string, SocialResult>();
  private limitsText: string | undefined;
  private usageWrite = Promise.resolve();

  constructor(private readonly root: string, private readonly monid: Monid, private readonly now = Date.now) {}

  private endpoint(platform: SocialPlatform, action: SocialAction) {
    const endpoint = SOCIAL_TOOLS[platform]?.[action];
    if (!endpoint) throw new Error(`There is no free tool for ${action} on ${platform}.`);
    return endpoint;
  }

  async isFree(platform: SocialPlatform, action: SocialAction) {
    const detail = await this.monid.inspect({ provider: PROVIDER, endpoint: this.endpoint(platform, action) });
    this.limitsText = detail.limits ?? this.limitsText;
    return detail;
  }

  /** Start one free read and answer at once, with a job name to ask about again. */
  async begin(request: SocialRequest): Promise<{ jobId: string }> {
    this.endpoint(request.platform, request.action);
    const now = this.now();
    for (const [id, job] of this.jobs) if (now - job.at > 900_000) this.jobs.delete(id);
    const jobId = `read-${randomUUID().replaceAll("-", "")}`;
    const job: Job = { platform: request.platform, action: request.action, at: now };
    this.jobs.set(jobId, job);
    void this.run(request).then((out) => { job.out = out; }, (error: unknown) => { job.error = error; });
    return { jobId };
  }

  async result(jobId: string): Promise<SocialResult> {
    if (!RUN_ID.test(jobId) && !jobId.startsWith("read-")) throw new Error("That is not a read id.");
    const job = this.jobs.get(jobId);
    if (job) {
      if (job.error) {
        this.jobs.delete(jobId);
        throw job.error;
      }
      if (!job.out) {
        return socialResult.parse({ runId: jobId, platform: job.platform, action: job.action, kind: KIND[job.action], status: "STARTING", done: false });
      }
      this.jobs.delete(jobId);
      return job.out;
    }
    const finished = this.done.get(jobId);
    if (finished) return finished;
    throw new Error("That read is not available on this OpenCode server. Start it again.");
  }

  /** Shape a past read for its card, without starting anything. Reading a past run is free. */
  async show({ runId, platform, action }: { runId: string; platform: SocialPlatform; action: SocialAction }): Promise<SocialResult> {
    if (!RUN_ID.test(runId)) throw new Error("That is not a run id.");
    const cached = this.done.get(runId);
    if (cached) return cached;
    return this.answer(platform, action, await this.monid.receipt(runId));
  }

  async read(request: SocialRequest, waitMs = 75_000): Promise<SocialResult> {
    let out = await this.run(request);
    const deadline = this.now() + waitMs;
    while (!out.done && this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      out = await this.poll(request, out.runId);
    }
    return out;
  }

  private async run(request: SocialRequest): Promise<SocialResult> {
    const detail = await this.isFree(request.platform, request.action);
    const input = buildSocialInput(detail, request.platform, request.action, request);
    if (!this.monid.runFree) throw new Error("Free reads need the Monid CLI.");
    let receipt: Receipt;
    try {
      receipt = await this.monid.runFree({ provider: PROVIDER, endpoint: detail.endpoint }, input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/rate.?limit|too many|quota|429/iu.test(message)) await this.noteLimited(message);
      throw error;
    }
    await this.noteCall(receipt.runId);
    return this.answer(request.platform, request.action, receipt);
  }

  private async poll(request: SocialRequest, runId: string) {
    const receipt = await this.monid.receipt(runId);
    return this.answer(request.platform, request.action, receipt);
  }

  private async answer(platform: SocialPlatform, action: SocialAction, receipt: Receipt) {
    const out = shapeSocial(platform, action, receipt);
    if (!out.done) return out;
    if (out.empty) await this.forgetCall(receipt.runId);
    if (out.error?.code === "RATE_LIMITED") await this.noteLimited(out.error.message);
    if (this.done.size > 80) this.done.clear();
    this.done.set(receipt.runId, out);
    return out;
  }

  private usagePath() {
    return join(this.root, "social-usage.json");
  }

  private async loadUsage(): Promise<Usage> {
    try {
      const data = record(JSON.parse(await readFile(this.usagePath(), "utf8")));
      return {
        calls: Array.isArray(data?.calls)
          ? data.calls.filter((call): call is [number, string] => Array.isArray(call) && call.length === 2 && typeof call[0] === "number")
          : [],
        limitedUntil: typeof data?.limitedUntil === "number" ? data.limitedUntil : null,
      };
    } catch {
      return { calls: [], limitedUntil: null };
    }
  }

  private async changeUsage(change: (data: Usage) => void) {
    this.usageWrite = this.usageWrite.then(async () => {
      const data = await this.loadUsage();
      change(data);
      const cutoff = this.now() / 1000 - 26 * 3600;
      data.calls = data.calls.filter((call) => call[0] >= cutoff).slice(-600);
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await writeFile(this.usagePath(), JSON.stringify(data), { mode: 0o600 });
    }).catch(() => undefined);
    await this.usageWrite;
  }

  async noteCall(runId: string) {
    await this.changeUsage((data) => { data.calls.push([this.now() / 1000, runId]); });
  }

  async forgetCall(runId: string) {
    await this.changeUsage((data) => { data.calls = data.calls.filter((call) => call[1] !== runId); });
  }

  async noteLimited(message: string) {
    const seconds = Math.min(Number(/(\d+)\s*s\b/u.exec(message)?.[1] ?? 0), 86_400);
    if (!seconds) return;
    await this.changeUsage((data) => { data.limitedUntil = this.now() / 1000 + seconds; });
  }

  private limitsFrom(text: string | undefined) {
    const found: Record<string, number> = {};
    for (const match of String(text ?? "").matchAll(/(\d+)\s*\/\s*(hour|day)/giu)) {
      if (!(match[2]!.toLowerCase() in found)) found[match[2]!.toLowerCase()] = Number(match[1]);
    }
    const validated = Object.fromEntries(Object.entries(found).filter(([, value]) => value > 0 && value < 100_000));
    return { ...LIMITS, ...validated } as { hour: number; day: number };
  }

  async usage() {
    const now = this.now() / 1000;
    const data = await this.loadUsage();
    const midnight = new Date(this.now());
    midnight.setUTCHours(0, 0, 0, 0);
    const limits = this.limitsFrom(this.limitsText);
    return {
      hour: { used: data.calls.filter((call) => call[0] > now - 3600).length, limit: limits.hour },
      day: { used: data.calls.filter((call) => call[0] >= midnight.getTime() / 1000).length, limit: limits.day },
      resetsAt: new Date(midnight.getTime() + 86_400_000).toISOString(),
      limitedUntil: data.limitedUntil && data.limitedUntil > now ? data.limitedUntil : null,
      paused: (await this.monid.freePaused?.()) ?? null,
    };
  }

  async status(): Promise<SocialStatus> {
    let balance: SocialStatus["balance"] = null;
    try {
      balance = (await this.monid.balance?.()) ?? null;
    } catch {
      balance = null;
    }
    const tools = Object.fromEntries(Object.entries(SOCIAL_TOOLS).map(([platform, actions]) => [
      platform, Object.keys(actions),
    ])) as SocialStatus["tools"];
    return { usage: await this.usage(), tools, balance };
  }

  async resume(): Promise<SocialStatus> {
    await this.monid.freeResume?.();
    return this.status();
  }
}

// ---------------------------------------------------------------------------
// What the agent is handed: fewer rows and shorter text than the card draws
// ---------------------------------------------------------------------------

function isoDate(stamp: number | undefined) {
  return typeof stamp === "number" && Number.isFinite(stamp) ? new Date(stamp).toISOString().slice(0, 10) : undefined;
}

function short(value: string | undefined, limit: number) {
  return value !== undefined && value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export function socialSummary(out: SocialResult, most = 15): Record<string, unknown> {
  const base: Record<string, unknown> = { platform: out.platform, action: out.action, runId: out.runId, cost: "free ($0)" };
  if (out.error) return { ...base, ok: false, code: out.error.code, error: out.error.message };
  if (out.empty) return { ...base, ok: true, empty: true, note: out.note ?? "Nothing matched." };
  if (out.kind === "posts") {
    const stats = out.stats;
    return {
      ...base,
      ok: true,
      posts: ((out.items ?? []) as SocialPost[]).slice(0, most).map((item) => Object.fromEntries(Object.entries({
        title: short(item.title, 160), text: short(item.text, 240), author: item.author, community: item.community,
        views: item.views, likes: item.likes, comments: item.comments, posted: isoDate(item.at),
        times_typical: item.lift, url: item.url, id: item.id,
      }).filter(([, value]) => value !== undefined))),
      summary: stats && Object.fromEntries(Object.entries({
        posts: stats.posts, views: stats.views, likes: stats.likes, comments: stats.comments,
        typical: stats.typical, breakouts: stats.breakouts,
      }).filter(([, value]) => value !== null && value !== 0)),
      top_creators: stats?.creators.slice(0, 5).map((entry) => entry.name),
      signal: out.signal,
    };
  }
  if (out.kind === "comments") {
    return {
      ...base, ok: true,
      comments: ((out.items ?? []) as SocialComment[]).slice(0, Math.max(most, 25)).map((item) => Object.fromEntries(Object.entries({
        author: item.author, text: short(item.text, 320), likes: item.likes, replies: item.replies,
      }).filter(([, value]) => value !== undefined))),
    };
  }
  if (out.kind === "transcript") {
    const script = out.transcript;
    return {
      ...base, ok: true,
      transcript: script && {
        opening: script.opening, opens_with: script.hook, seconds: script.seconds,
        words: script.words, language: script.language, text: short(script.text, 6_000),
      },
    };
  }
  if (out.kind === "profile") {
    if (!out.profile) return { ...base, ok: true, empty: true };
    const { avatar, ...profile } = out.profile;
    return { ...base, ok: true, profile: { ...profile, joined: isoDate(profile.joined) } };
  }
  if (!out.post) return { ...base, ok: true, empty: true };
  const { image, ...post } = out.post;
  return { ...base, ok: true, post: { ...post, posted: isoDate(post.at) } };
}

export const socialProvider = PROVIDER;
export type { SocialAction, SocialPlatform, SocialRequest, SocialResult };
