import { z } from "zod";
import { freePause } from "./monid";

export const socialPlatform = z.enum(["reddit", "tiktok", "youtube", "instagram"]);
export const socialAction = z.enum(["search", "posts", "post", "comments", "profile", "transcript", "reels"]);
export const socialRequest = z.object({
  platform: socialPlatform,
  action: socialAction,
  query: z.string().trim().max(300).optional(),
  handle: z.string().trim().max(500).optional(),
  url: z.string().trim().max(2000).optional(),
  id: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  language: z.string().trim().max(12).optional(),
});

const post = z.object({
  id: z.string().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  text: z.string().optional(),
  author: z.string().optional(),
  community: z.string().optional(),
  handle: z.string().optional(),
  likes: z.number().optional(),
  comments: z.number().optional(),
  shares: z.number().optional(),
  views: z.number().optional(),
  seconds: z.number().optional(),
  at: z.number().optional(),
  image: z.string().optional(),
  ratio: z.number().optional(),
  tags: z.array(z.string()).optional(),
  platform: z.string().optional(),
  lift: z.number().optional(),
});
const comment = z.object({
  id: z.string().optional(),
  author: z.string().optional(),
  text: z.string().optional(),
  likes: z.number().optional(),
  replies: z.number().optional(),
  at: z.number().optional(),
  depth: z.number().optional(),
});
const profile = z.object({
  handle: z.string().optional(),
  name: z.string().optional(),
  bio: z.string().optional(),
  followers: z.number().optional(),
  following: z.number().optional(),
  posts: z.number().optional(),
  likes: z.number().optional(),
  postKarma: z.number().optional(),
  commentKarma: z.number().optional(),
  verified: z.boolean().optional(),
  private: z.boolean().optional(),
  avatar: z.string().optional(),
  url: z.string().optional(),
  link: z.string().optional(),
  joined: z.number().optional(),
  channelId: z.string().optional(),
  platform: z.string().optional(),
});
const transcript = z.object({
  videoId: z.string().optional(),
  language: z.string().optional(),
  text: z.string().optional(),
  opening: z.string().optional(),
  hook: z.string().optional(),
  words: z.number().optional(),
  seconds: z.number().optional(),
  segments: z.array(z.object({ s: z.number(), d: z.number(), t: z.string() })).optional(),
});
const best = z.object({
  title: z.string().optional(), text: z.string().optional(), url: z.string().optional(),
  image: z.string().optional(), views: z.number().optional(), likes: z.number().optional(),
  comments: z.number().optional(), shares: z.number().optional(),
});
const ranked = z.object({
  name: z.string(), handle: z.string().optional(), posts: z.number(),
  reach: z.number().nullable().optional(), best: best.nullable().optional(),
});
const stats = z.object({
  posts: z.number(),
  metric: z.enum(["likes", "views"]),
  typical: z.number().nullable(),
  views: z.number().nullable(),
  likes: z.number().nullable(),
  comments: z.number().nullable(),
  shares: z.number().nullable(),
  creators: z.array(ranked),
  communities: z.array(ranked),
  tags: z.array(z.object({ tag: z.string(), posts: z.number() })),
  days: z.record(z.string(), z.number()),
  fresh: z.number(),
  breakouts: z.number(),
});
export const creatorSignal = z.object({
  posts: z.number(),
  typicalViews: z.number().nullable().optional(),
  bestViews: z.number().nullable().optional(),
  reachRate: z.number().optional(),
  engagement: z.number().optional(),
  perWeek: z.number().optional(),
  lastPostDays: z.number().optional(),
  steady: z.number().optional(),
  spark: z.array(z.number()),
});

export const socialResult = z.object({
  runId: z.string(),
  platform: socialPlatform,
  action: socialAction,
  kind: z.enum(["posts", "comments", "post", "profile", "transcript"]),
  status: z.string(),
  done: z.boolean(),
  empty: z.boolean().optional(),
  note: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  httpStatus: z.number().nullable().optional(),
  createdAt: z.string().optional(),
  completedAt: z.string().optional(),
  items: z.array(post.extend(comment.shape)).optional(),
  stats: stats.optional(),
  signal: creatorSignal.optional(),
  post: post.nullable().optional(),
  profile: profile.nullable().optional(),
  transcript: transcript.nullable().optional(),
});

export const socialUsage = z.object({
  hour: z.object({ used: z.number().int().nonnegative(), limit: z.number().int().nonnegative() }),
  day: z.object({ used: z.number().int().nonnegative(), limit: z.number().int().nonnegative() }),
  resetsAt: z.string(),
  limitedUntil: z.number().nullable(),
  paused: freePause.nullable(),
});
export const socialStatus = z.object({
  usage: socialUsage,
  tools: z.record(socialPlatform, z.array(socialAction)),
  balance: z.object({ value: z.number(), currency: z.string() }).nullable(),
});

export type SocialPlatform = z.infer<typeof socialPlatform>;
export type SocialAction = z.infer<typeof socialAction>;
export type SocialRequest = z.infer<typeof socialRequest>;
export type SocialResult = z.infer<typeof socialResult>;
export type SocialStatus = z.infer<typeof socialStatus>;
export type SocialStats = z.infer<typeof stats>;
export type SocialPost = z.infer<typeof post>;
export type SocialComment = z.infer<typeof comment>;
export type SocialProfile = z.infer<typeof profile>;
export type SocialTranscript = z.infer<typeof transcript>;

export const socialStatusRpc = { input: z.object({}), output: socialStatus };
export const socialStartRpc = { input: socialRequest, output: z.object({ jobId: z.string() }) };
export const socialResultRpc = { input: z.object({ jobId: z.string().min(1).max(200) }), output: socialResult };
export const socialResumeRpc = { input: z.object({}), output: socialStatus };
export const socialShowRpc = {
  input: z.object({ runId: z.string().min(1).max(200), platform: socialPlatform, action: socialAction }),
  output: socialResult,
};
