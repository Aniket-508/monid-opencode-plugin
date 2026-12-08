import {
  socialPlatform, socialRequest, type SocialAction, type SocialPlatform, type SocialRequest, type SocialResult, type SocialStatus,
} from "../shared/social";
import { displayError, money, type UI } from "./ui";

const platformName = {
  reddit: "Reddit",
  tiktok: "TikTok",
  youtube: "YouTube",
  instagram: "Instagram",
} satisfies Record<SocialPlatform, string>;

const actionName = {
  search: "Search",
  posts: "Recent posts",
  post: "Post details",
  comments: "Comments",
  profile: "Profile",
  transcript: "Transcript",
  reels: "Reels",
} satisfies Record<SocialAction, string>;

const platformActions: Partial<Record<SocialPlatform, Partial<Record<SocialAction, string>>>> = {
  reddit: { posts: "Subreddit posts", profile: "User profile" },
  tiktok: { posts: "Account videos", post: "Video details" },
  youtube: { posts: "Channel videos", post: "Video details", profile: "Channel profile" },
};

const hasLimit = {
  search: true, posts: true, comments: true, reels: true, post: false, profile: false, transcript: false,
} satisfies Record<SocialAction, boolean>;

type RunKey = { runId: string; platform: SocialPlatform; action: SocialAction };
type Read = Pick<RunKey, "platform" | "action"> & {
  lookup: { jobId: string } | { runId: string };
  result?: SocialResult;
  error?: string;
};

function names(platform: SocialPlatform, action: SocialAction) {
  return `${platformName[platform]} · ${platformActions[platform]?.[action] ?? actionName[action]}`;
}

function report(ui: UI, error: unknown) {
  const message = displayError(error);
  if (ui.active()) ui.notify(message, "error");
  return message;
}

function usageLine({ usage }: SocialStatus) {
  return `${usage.hour.used}/${usage.hour.limit} hour · ${usage.day.used}/${usage.day.limit} day`;
}

function blocked({ usage }: SocialStatus) {
  if (usage.paused) return "Free reads paused after an unexpected charge";
  if (usage.limitedUntil !== null && usage.limitedUntil * 1_000 > Date.now()) {
    return `Rate limited until ${new Date(usage.limitedUntil * 1_000).toLocaleString()}`;
  }
  if (usage.day.used >= usage.day.limit) return "Daily free quota reached";
  if (usage.hour.used >= usage.hour.limit) return "Hourly free quota reached";
  return undefined;
}

function usageDetails({ usage, balance }: SocialStatus) {
  return {
    hour: usage.hour,
    day: usage.day,
    dailyReset: new Date(usage.resetsAt).toLocaleString(),
    limitedUntil: usage.limitedUntil === null ? null : new Date(usage.limitedUntil * 1_000).toLocaleString(),
    workspaceBalance: balance ? money(balance.value, balance.currency) : null,
    paused: usage.paused ? { ...usage.paused, at: new Date(usage.paused.at * 1_000).toLocaleString() } : null,
  };
}

function targetPrompt(platform: SocialPlatform, action: SocialAction) {
  if (action === "search") return { title: "Search terms", placeholder: "What should we look for?" };
  if (action === "posts" || action === "profile" || action === "reels") {
    if (platform === "reddit") return action === "posts"
      ? { title: "Subreddit name or URL", placeholder: "r/subreddit" }
      : { title: "Reddit username or profile URL", placeholder: "u/username" };
    if (platform === "youtube") return { title: "Channel handle, ID or URL", placeholder: "@channel, UC… or https://www.youtube.com/@channel" };
    return { title: "Account handle or profile URL", placeholder: "@username" };
  }
  return platform === "youtube" || platform === "tiktok"
    ? { title: "Video URL or ID", placeholder: "https://… or the video ID" }
    : { title: "Post URL or ID", placeholder: "https://… or the post ID" };
}

function targetValue({ query, handle, url, id }: SocialRequest) {
  return query ?? handle ?? url ?? id;
}

async function chooseTarget(ui: UI, request: SocialRequest): Promise<SocialRequest | undefined> {
  const { platform, action } = request;
  const prompt = targetPrompt(platform, action);
  let value = targetValue(request);
  while (ui.active()) {
    const typed = await ui.dialog.prompt({ ...prompt, value });
    if (typed === undefined || !ui.active()) return;
    value = typed.trim();
    if (!value) {
      ui.notify(`Enter ${prompt.title.toLowerCase()}.`, "error");
      continue;
    }
    const field = action === "search" ? "query"
      : action === "posts" || action === "reels" || action === "profile" ? "handle"
      : value.includes("://") ? "url" : "id";
    if (field === "url" && (!/^https:\/\//iu.test(value) || !URL.canParse(value))) {
      ui.notify("Enter an HTTPS link or a post ID.", "error");
      continue;
    }
    const next = socialRequest.safeParse({ platform, action, limit: request.limit, language: request.language, [field]: value });
    if (next.success) return next.data;
    ui.notify(`${prompt.title}: ${next.error.issues[0]!.message}`, "error");
  }
}

async function editRequest(ui: UI, platform: SocialPlatform, action: SocialAction) {
  let request = await chooseTarget(ui, { platform, action });
  let current = "run";
  while (request && ui.active()) {
    const choice = await ui.dialog.select({
      title: names(platform, action),
      current,
      options: [
        { title: "Confirm free read", value: "run", description: "Only starts if the server confirms the tool is free" },
        { title: targetPrompt(platform, action).title, value: "target", description: targetValue(request) },
        ...(hasLimit[action] ? [{ title: "Maximum results", value: "limit", description: String(request.limit ?? "Provider default") }] : []),
        ...(action === "transcript" ? [{ title: "Transcript language", value: "language", description: request.language ?? "Provider default" }] : []),
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    if (choice === "run") {
      const target = targetValue(request)!;
      const preview = target.length > 120 ? `${target.slice(0, 120)}…` : target;
      const approved = await ui.dialog.confirm({
        title: `Run ${names(platform, action)}?`,
        message: `Target: ${preview}\nThis uses free quota. A tool that is no longer free will not run.`,
        label: { confirm: "Start free read", cancel: "Back" },
      });
      if (approved && ui.active()) return request;
    } else if (choice === "target") {
      request = (await chooseTarget(ui, request)) ?? request;
    } else if (choice === "limit") {
      const value = await ui.dialog.prompt({
        title: "Maximum results", description: "1–50; leave blank to use the provider default", value: request.limit?.toString(),
      });
      if (value === undefined || !ui.active()) continue;
      const text = value.trim();
      const parsed = socialRequest.shape.limit.safeParse(text ? Number(text) : undefined);
      if ((!text || /^\d+$/u.test(text)) && parsed.success) request = { ...request, limit: parsed.data };
      else ui.notify("Enter a whole number from 1 to 50.", "error");
    } else if (choice === "language") {
      const value = await ui.dialog.prompt({
        title: "Transcript language", description: "Language code, or blank for the provider default", placeholder: "en", value: request.language,
      });
      if (value === undefined || !ui.active()) continue;
      const language = value.trim();
      const parsed = socialRequest.shape.language.safeParse(language || undefined);
      if (parsed.success) request = { ...request, language: parsed.data };
      else ui.notify("Enter a language code of up to 12 characters.", "error");
    }
  }
}

async function refreshRead(ui: UI, read: Read) {
  try {
    const result = "jobId" in read.lookup
      ? await ui.api.socialResult({ jobId: read.lookup.jobId })
      : await ui.api.socialShow({ runId: read.lookup.runId, platform: read.platform, action: read.action });
    read.result = result;
    read.error = undefined;
    // The initial job key is consumed when it yields the actual Monid run key, not necessarily on completion.
    if ("jobId" in read.lookup && read.lookup.jobId !== result.runId) read.lookup = { runId: result.runId };
  } catch (error) {
    read.error = report(ui, error);
  }
}

function readStatus(read: Read) {
  if (read.error) return "Unable to read status";
  if (read.result?.error) return read.result.error.code === "RATE_LIMITED" ? "Rate limited" : "Needs attention";
  if (read.result?.empty) return "No matches";
  const label = (read.result?.status ?? "Starting").toLowerCase().replaceAll("_", " ");
  return `${label[0]?.toUpperCase() ?? ""}${label.slice(1)}`;
}

async function browseItems(ui: UI, result: SocialResult) {
  const items = result.items ?? [];
  const comments = result.kind === "comments";
  const headings = items.map((item, index) => {
    const label = ("title" in item ? item.title : undefined) || item.text || item.author || (comments ? "Comment" : "Post");
    return `${index + 1}. ${label.replace(/\s+/gu, " ").trim().slice(0, 96)}`;
  });
  let current = 0;
  while (ui.active()) {
    const index = await ui.dialog.select({
      title: `${platformName[result.platform]} · ${comments ? "Comments" : "Posts"}`,
      current,
      options: items.map((item, value) => ({
        title: headings[value]!,
        value,
        description: [item.author, "views" in item && item.views !== undefined ? `${item.views.toLocaleString()} views` : undefined,
          item.likes !== undefined ? `${item.likes.toLocaleString()} likes` : undefined].filter(Boolean).join(" · "),
      })),
    });
    if (index === undefined || !ui.active()) return;
    current = index;
    await ui.show(headings[index]!, items[index]);
  }
}

function readDetails(read: Read) {
  const result = read.result;
  return {
    platform: platformName[read.platform],
    action: platformActions[read.platform]?.[read.action] ?? actionName[read.action],
    runId: "runId" in read.lookup ? read.lookup.runId : undefined,
    status: result?.status ?? readStatus(read),
    httpStatus: result?.httpStatus,
    created: result?.createdAt,
    completed: result?.completedAt,
    note: result?.note ?? (result?.empty ? "No matching public data was returned." : undefined),
    error: read.error ?? result?.error,
  };
}

async function openRead(ui: UI, read: Read) {
  if (ui.active() && !read.result) await refreshRead(ui, read);
  let current: string | undefined;
  while (ui.active()) {
    const result = read.result;
    const title = names(read.platform, read.action);
    const choice = await ui.dialog.select({
      title: `${readStatus(read)} · ${title}`,
      current,
      options: [
        ...(!result?.done ? [{ title: "Refresh progress", value: "refresh", description: read.error ?? "Read current status without starting another run" }] : []),
        ...(result?.items?.length ? [{ title: `Browse ${result.items.length} ${result.kind === "comments" ? "comments" : "posts"}`, value: "items" }] : []),
        ...(result?.post ? [{ title: "View post", value: "post" }] : []),
        ...(result?.profile ? [{ title: "View profile", value: "profile" }] : []),
        ...(result?.transcript ? [{ title: "View transcript", value: "transcript" }, { title: "Transcript details and segments", value: "segments" }] : []),
        ...(result?.stats || result?.signal ? [{ title: "Post and creator insights", value: "insights" }] : []),
        { title: "Status and details", value: "details", description: result?.error?.message ?? result?.note },
        ...("runId" in read.lookup ? [{ title: "Raw provider output and receipt", value: "raw" }] : []),
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    try {
      if (choice === "refresh") {
        await refreshRead(ui, read);
        if (read.result?.done) current = undefined;
      } else if (choice === "items" && result) await browseItems(ui, result);
      else if (choice === "post") await ui.show(`${title} · Post`, result?.post);
      else if (choice === "profile") await ui.show(`${title} · Profile`, result?.profile);
      else if (choice === "transcript") await ui.show(`${title} · Transcript`, result?.transcript?.text ?? "No transcript text returned.");
      else if (choice === "segments" && result?.transcript) {
        const { text: _text, ...details } = result.transcript;
        await ui.show(`${title} · Transcript details`, details);
      } else if (choice === "insights") await ui.show(`${title} · Insights`, { posts: result?.stats, creator: result?.signal });
      else if (choice === "details") await ui.show(`${title} · Status and details`, readDetails(read));
      else if (choice === "raw" && "runId" in read.lookup) {
        const receipt = await ui.api.runDetail({ runId: read.lookup.runId });
        if (ui.active()) await ui.show(`${title} · Raw provider output and receipt`, receipt);
      }
    } catch (error) {
      report(ui, error);
    }
  }
}

export async function openSocialRun(ui: UI, { runId, platform, action }: RunKey) {
  await openRead(ui, { platform, action, lookup: { runId } });
}

async function recentReads(ui: UI, reads: readonly Read[]) {
  let current: number | undefined;
  while (ui.active()) {
    const index = await ui.dialog.select({
      title: "Social · Reads from this visit",
      current,
      options: reads.map((read, value) => ({ title: names(read.platform, read.action), value, description: readStatus(read) })),
    });
    if (index === undefined || !ui.active()) return;
    current = index;
    await openRead(ui, reads[index]!);
  }
}

async function platformMenu(ui: UI, platform: SocialPlatform, initial: SocialStatus, reads: Read[]) {
  let status = initial;
  let current: string | undefined;
  while (ui.active()) {
    const restriction = blocked(status);
    const choice = await ui.dialog.select({
      title: `${platformName[platform]} · ${usageLine(status)}`,
      current,
      options: [
        ...status.tools[platform].map((action) => ({
          title: platformActions[platform]?.[action] ?? actionName[action],
          value: action,
          description: restriction ?? targetPrompt(platform, action).title,
          disabled: restriction !== undefined,
        })),
        { title: "Refresh availability and quota", value: "refresh", description: restriction },
      ],
    });
    if (!choice || !ui.active()) break;
    current = choice;
    try {
      if (choice === "refresh") {
        status = await ui.api.socialStatus({});
      } else {
        const action = status.tools[platform].find((candidate) => candidate === choice);
        if (!action || restriction) continue;
        const request = await editRequest(ui, platform, action);
        if (!request || !ui.active()) continue;
        const { jobId } = await ui.api.socialStart(request);
        const read: Read = { platform, action, lookup: { jobId } };
        reads.unshift(read);
        await openRead(ui, read);
        if (ui.active()) status = await ui.api.socialStatus({});
      }
    } catch (error) {
      report(ui, error);
    }
  }
  return status;
}

export async function openSocial(ui: UI) {
  let status = await ui.api.socialStatus({});
  const reads: Read[] = [];
  let current: string | undefined;
  while (ui.active()) {
    const restriction = blocked(status);
    const choice = await ui.dialog.select({
      title: `Monid · Social · ${usageLine(status)}`,
      current,
      options: [
        ...socialPlatform.options.map((platform) => ({
          title: platformName[platform],
          value: platform,
          description: restriction ?? (status.tools[platform].length ? `${status.tools[platform].length} free actions available` : "No actions available"),
          disabled: status.tools[platform].length === 0,
        })),
        ...(reads.length ? [{ title: "Reads from this visit", value: "reads" }] : []),
        { title: "Quota and free-read status", value: "quota", description: restriction },
        { title: "Refresh availability and quota", value: "refresh" },
        ...(status.usage.paused ? [{ title: "Resume free reads", value: "resume" }] : []),
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    try {
      if (choice === "quota") {
        await ui.show("Social · Quota and free-read status", usageDetails(status));
      } else if (choice === "refresh") {
        status = await ui.api.socialStatus({});
      } else if (choice === "reads") {
        await recentReads(ui, reads);
        if (ui.active()) status = await ui.api.socialStatus({});
      } else if (choice === "resume") {
        const approved = await ui.dialog.confirm({
          title: "Resume free reads?",
          message: "Free reads were paused because one was charged. Resuming clears the pause and does not start a run or reset quotas.",
          label: { confirm: "Resume free reads", cancel: "Back" },
        });
        if (!approved || !ui.active()) continue;
        status = await ui.api.socialResume({});
        current = "quota";
      } else {
        const platform = socialPlatform.safeParse(choice);
        if (platform.success) status = await platformMenu(ui, platform.data, status, reads);
      }
    } catch (error) {
      report(ui, error);
    }
  }
}
