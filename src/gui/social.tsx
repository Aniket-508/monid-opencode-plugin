/** @jsxImportSource solid-js */
import { batch, createEffect, createMemo, createResource, createSignal, For, onCleanup, Show, untrack, type Accessor } from "solid-js";
import {
  socialPlatform, socialRequest, type SocialAction, type SocialComment, type SocialPlatform, type SocialPost,
  type SocialProfile, type SocialResult, type SocialStats, type SocialStatus, type SocialTranscript,
} from "../shared/social";
import { Button, ErrorText, money, useAction, type ViewProps } from "./ui";

const platformNames = { reddit: "Reddit", tiktok: "TikTok", youtube: "YouTube", instagram: "Instagram" } satisfies Record<SocialPlatform, string>;
const actionNames = {
  search: "Search", posts: "Recent posts", post: "Post details", comments: "Comments",
  profile: "Profile", transcript: "Transcript", reels: "Reels",
} satisfies Record<SocialAction, string>;
const platformActions: Partial<Record<SocialPlatform, Partial<Record<SocialAction, string>>>> = {
  reddit: { posts: "Subreddit posts", profile: "User profile" },
  tiktok: { posts: "Account videos", post: "Video details" },
  youtube: { posts: "Channel videos", post: "Video details", profile: "Channel profile" },
};
const resultLimits = { search: true, posts: true, comments: true, reels: true, post: false, profile: false, transcript: false } satisfies Record<SocialAction, boolean>;
const percentFormat = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

type ReadKind = { readonly platform: SocialPlatform; readonly action: SocialAction };
type RunKey = ReadKind & { readonly runId: string };
type Lookup = RunKey | (ReadKind & { readonly jobId: string });
type ReadState = { readonly checking: boolean; readonly result?: SocialResult; readonly error?: unknown; readonly runId?: string };
type PastRead = { readonly request: ReadKind; readonly state: ReadState };
type DisplayProps = Pick<ViewProps, "hideIds" | "openLink">;

function actionName(platform: SocialPlatform, action: SocialAction) {
  return platformActions[platform]?.[action] ?? actionNames[action];
}

function readName(kind: ReadKind) {
  return `${platformNames[kind.platform]} · ${actionName(kind.platform, kind.action)}`;
}

function dateLabel(value: string | number | undefined) {
  if (value === undefined) return;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function percent(value: number | undefined) {
  if (value !== undefined) return percentFormat.format(value);
}

function blocked({ usage }: SocialStatus) {
  if (usage.paused) return "Free reads are paused after an unexpected charge.";
  if (usage.limitedUntil !== null && usage.limitedUntil * 1000 > Date.now()) {
    return `Rate limited until ${dateLabel(usage.limitedUntil * 1000)}.`;
  }
  if (usage.day.used >= usage.day.limit) return "Daily free quota reached.";
  if (usage.hour.used >= usage.hour.limit) return "Hourly free quota reached.";
  return undefined;
}

function targetField({ platform, action }: ReadKind) {
  if (action === "search") return { key: "query", label: "Search terms", placeholder: "What should we look for?", length: 300 } as const;
  if (action === "posts" || action === "profile" || action === "reels") {
    const [label, placeholder] = platform === "reddit" ? (action === "posts"
      ? ["Subreddit name or URL", "r/subreddit"] : ["Reddit username or profile URL", "u/username"])
      : platform === "youtube" ? ["Channel handle, ID or URL", "@channel"] : ["Account handle or profile URL", "@username"];
    return { key: "handle", label, placeholder, length: 500 } as const;
  }
  const type = platform === "youtube" || platform === "tiktok" ? "Video" : "Post";
  return { key: "target", label: `${type} URL or ID`, placeholder: "https://… or an ID", length: 2000 } as const;
}

/** Keep one poll in flight. The server consumes the job key as soon as it hands back a run ID. */
function useRead(props: ViewProps, request: Accessor<Lookup | undefined>, settled?: () => void) {
  const [state, setState] = createSignal<ReadState>();
  let retry: (() => void) | undefined;

  createEffect(() => {
    const initial = request();
    if (!initial) return;
    let lookup = initial;
    let active = true;
    let checking = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: SocialResult | undefined;

    async function check() {
      if (!active || checking) return;
      clearTimeout(timer);
      checking = true;
      setState({ checking, result, runId: "runId" in lookup ? lookup.runId : undefined });
      try {
        const next = "jobId" in lookup
          ? await props.api.socialResult({ jobId: lookup.jobId })
          : await props.api.socialShow({ runId: lookup.runId, platform: lookup.platform, action: lookup.action });
        if (!active) return;
        result = next;
        if ("jobId" in lookup && next.runId !== lookup.jobId) {
          lookup = { runId: next.runId, platform: lookup.platform, action: lookup.action };
        }
        setState({ checking: false, result, runId: "runId" in lookup ? lookup.runId : undefined });
        if (next.done) settled?.();
        else timer = setTimeout(check, 2000);
      } catch (error) {
        if (!active) return;
        setState({ checking: false, result, error, runId: "runId" in lookup ? lookup.runId : undefined });
        settled?.();
      } finally {
        checking = false;
      }
    }

    retry = check;
    onCleanup(() => {
      active = false;
      clearTimeout(timer);
      retry = undefined;
    });
    // Track only the lookup; use the current API at the moment of each request.
    untrack(() => { void check(); });
  });

  return { state, retry: () => retry?.() };
}

function displayStatus(state?: ReadState) {
  if (state?.error) return "Could not check status";
  if (state?.result?.error) return state.result.error.code === "RATE_LIMITED" ? "Rate limited" : "Read failed";
  if (state?.result?.empty) return "No matches";
  const label = (state?.result?.status ?? "Checking status").toLowerCase().replaceAll("_", " ");
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
}

function httpsLink(value: string | undefined) {
  if (!value) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.protocol === "https:" && !url.username && !url.password) return url;
}

function ExternalLink(props: { url?: string; label: string; openLink: ViewProps["openLink"] }) {
  return (
    <Show when={httpsLink(props.url)}>{(url) => (
      <Button type="button" title={url().hostname} onClick={() => props.openLink(url().href)}>{props.label}</Button>
    )}</Show>
  );
}

function MetricRows(props: { fields: readonly (readonly [string, number | string | null | undefined])[] }) {
  const known = createMemo(() => props.fields.filter(([, value]) => value != null && value !== ""));
  return (
    <Show when={known().length}>
      <dl>
        <For each={known()}>{([label, value]) => (
          <><dt>{label}</dt><dd>{typeof value === "number" ? value.toLocaleString() : value}</dd></>
        )}</For>
      </dl>
    </Show>
  );
}

function PostCard(props: DisplayProps & { post: SocialPost }) {
  const post = () => props.post;
  return (
    <article class="m-card m-stack">
      <h4>{post().title || (post().author ? `Post by ${post().author}` : "Post")}</h4>
      <Show when={post().text}><p>{post().text}</p></Show>
      <MetricRows fields={[
        ["Author", post().author], ["Handle", post().handle === post().author ? undefined : post().handle], ["Community", post().community],
        ["Posted", dateLabel(post().at)], ["Views", post().views],
        [post().platform === "reddit" ? "Score" : "Likes", post().likes], ["Comments", post().comments], ["Shares", post().shares],
        ["Duration (seconds)", post().seconds], ["Upvote ratio", percent(post().ratio)],
        ["Performance vs. typical post", post().lift === undefined ? undefined : `${post().lift}×`],
        ["Tags", post().tags?.map((tag) => `#${tag}`).join(" ")], ["Post ID", props.hideIds ? undefined : post().id],
      ]} />
      <div class="m-row">
        <ExternalLink url={post().url} label="Open original post" openLink={props.openLink} />
        <ExternalLink url={post().image} label="Open post image" openLink={props.openLink} />
      </div>
    </article>
  );
}

function CommentCard(props: { comment: SocialComment; hideIds: boolean; reddit: boolean }) {
  const comment = () => props.comment;
  return (
    <article class="m-card m-stack">
      <h4>{comment().author || "Comment"}</h4>
      <Show when={comment().text}><p>{comment().text}</p></Show>
      <MetricRows fields={[
        ["Posted", dateLabel(comment().at)],
        [props.reddit ? "Score" : "Likes", comment().likes], ["Replies", comment().replies], ["Reply depth", comment().depth],
        ["Comment ID", props.hideIds ? undefined : comment().id],
      ]} />
    </article>
  );
}

function ProfileCard(props: DisplayProps & { profile: SocialProfile }) {
  const profile = () => props.profile;
  return (
    <article class="m-card m-stack">
      <h4>{profile().name || profile().handle || "Profile"}</h4>
      <Show when={profile().bio}><p>{profile().bio}</p></Show>
      <MetricRows fields={[
        ["Handle", profile().handle], [profile().platform === "youtube" ? "Subscribers" : "Followers", profile().followers],
        ["Following", profile().following], ["Posts", profile().posts], ["Likes", profile().likes],
        ["Post karma", profile().postKarma], ["Comment karma", profile().commentKarma],
        ["Verified", profile().verified === undefined ? undefined : profile().verified ? "Yes" : "No"],
        ["Private", profile().private === undefined ? undefined : profile().private ? "Yes" : "No"],
        ["Joined", dateLabel(profile().joined)],
        ["Channel ID", props.hideIds ? undefined : profile().channelId],
      ]} />
      <div class="m-row">
        <ExternalLink url={profile().url} label="Open profile" openLink={props.openLink} />
        <ExternalLink url={profile().link} label="Open profile website" openLink={props.openLink} />
        <ExternalLink url={profile().avatar} label="Open profile image" openLink={props.openLink} />
      </div>
    </article>
  );
}

function TranscriptCard(props: { transcript: SocialTranscript; hideIds: boolean }) {
  const transcript = () => props.transcript;
  return (
    <section class="m-card m-stack" aria-label="Transcript">
      <h4>Transcript</h4>
      <MetricRows fields={[
        ["Language", transcript().language], ["Words", transcript().words], ["Duration (seconds)", transcript().seconds],
        ["Opening style", transcript().hook], ["Opening", transcript().opening],
        ["Video ID", props.hideIds ? undefined : transcript().videoId],
      ]} />
      <Show when={transcript().text}><p style={{ "white-space": "pre-wrap" }}>{transcript().text}</p></Show>
      <Show when={transcript().segments?.length}>
        <details>
          <summary>Timed segments ({transcript().segments?.length})</summary>
          <ol class="m-list">
            <For each={transcript().segments}>{(segment) => (
              <li><strong>{(segment.s / 1000).toLocaleString()} s</strong> <span class="m-muted">({(segment.d / 1000).toLocaleString()} s long)</span> {segment.t}</li>
            )}</For>
          </ol>
        </details>
      </Show>
    </section>
  );
}

function RankedPosts(props: { title: string; items: SocialStats["creators"]; metric: string; openLink: ViewProps["openLink"] }) {
  return (
    <Show when={props.items.length}>
      <details>
        <summary>{props.title}</summary>
        <ol class="m-list">
          <For each={props.items}>{(entry) => (
            <li class="m-stack">
              <strong>{entry.name}{entry.handle && entry.handle !== entry.name ? ` (${entry.handle})` : ""}</strong>
              <MetricRows fields={[["Posts", entry.posts], [props.metric, entry.reach], ["Top post", entry.best?.title ?? entry.best?.text]]} />
              <ExternalLink url={entry.best?.url} label={`Open top post from ${entry.name}`} openLink={props.openLink} />
            </li>
          )}</For>
        </ol>
      </details>
    </Show>
  );
}

function Insights(props: { result: SocialResult; openLink: ViewProps["openLink"] }) {
  const metric = () => props.result.platform === "reddit" ? "score" : props.result.stats?.metric;
  return (
    <section class="m-card m-stack" aria-label="Post and creator metrics">
      <h4>Post and creator metrics</h4>
      <Show when={props.result.stats}>{(stats) => (
        <>
          <p class="m-muted">Based on returned posts, not all activity on the platform.</p>
          <MetricRows fields={[
            ["Posts", stats().posts], [`Median ${metric()}`, stats().typical], ["Total views", stats().views],
            [props.result.platform === "reddit" ? "Total score" : "Total likes", stats().likes], ["Total comments", stats().comments],
            ["Total shares", stats().shares], ["Posted in the last seven days", stats().fresh], ["Breakout posts", stats().breakouts],
          ]} />
          <RankedPosts title="Top creators" items={stats().creators} metric={`Total ${metric()}`} openLink={props.openLink} />
          <RankedPosts title="Top communities" items={stats().communities} metric={`Total ${metric()}`} openLink={props.openLink} />
          <Show when={stats().tags.length}>
            <details><summary>Top tags</summary><MetricRows fields={stats().tags.map(({ tag, posts }) => [`#${tag}`, posts] as const)} /></details>
          </Show>
          <Show when={Object.keys(stats().days).length}>
            <details><summary>Posts by day (UTC)</summary><MetricRows fields={Object.entries(stats().days).sort(([left], [right]) => left.localeCompare(right))} /></details>
          </Show>
        </>
      )}</Show>
      <Show when={props.result.signal}>{(signal) => (
        <>
          <h5>Creator activity</h5>
          <MetricRows fields={[
            ["Posts sampled", signal().posts], ["Median views", signal().typicalViews], ["Most views", signal().bestViews],
            ["Engagement", percent(signal().engagement)],
            ["Posts per week", signal().perWeek], ["Days since last post", signal().lastPostDays],
            ["Median views as a share of most views", percent(signal().steady)],
            ["Recent views per post (oldest first)", signal().spark.length ? signal().spark.map((value) => value.toLocaleString()).join(" · ") : undefined],
          ]} />
        </>
      )}</Show>
    </section>
  );
}

function ReadPanel(props: DisplayProps & { request: ReadKind; state?: ReadState; retry?: () => void; busy?: boolean }) {
  return (
    <section class="m-stack" aria-label="Social read result">
      <div class="m-row">
        <h3>{readName(props.request)}</h3>
        <span class="m-badge" role="status">{displayStatus(props.state)}</span>
        <Show when={props.retry && !props.state?.result?.done}>
          <Button type="button" onClick={props.retry} disabled={!props.state || props.state.checking || props.busy}>Check status</Button>
        </Show>
      </div>
      <Show when={props.state?.error}><ErrorText error={props.state?.error} /></Show>
      <Show when={!props.hideIds && props.state?.runId}>{(id) => <p class="m-muted">Run ID: <code>{id()}</code></p>}</Show>
      <Show when={props.state?.result}>{(result) => (
        <>
          <Show when={result().error}>{(error) => <ErrorText error={error().message} />}</Show>
          <Show when={result().note}><p>{result().note}</p></Show>
          <Show when={result().empty && !result().note}><p>No matching public data was returned.</p></Show>
          <MetricRows fields={[
            ["HTTP status", result().httpStatus], ["Created", dateLabel(result().createdAt)],
            ["Completed", dateLabel(result().completedAt)],
          ]} />
          <Show when={result().post}>{(post) => <PostCard post={post()} hideIds={props.hideIds} openLink={props.openLink} />}</Show>
          <Show when={result().profile}>{(profile) => <ProfileCard profile={profile()} hideIds={props.hideIds} openLink={props.openLink} />}</Show>
          <Show when={result().transcript}>{(transcript) => <TranscriptCard transcript={transcript()} hideIds={props.hideIds} />}</Show>
          <Show when={result().items?.length}>
            <section class="m-stack">
              <h4>{result().kind === "comments" ? "Comments" : "Posts"} ({result().items?.length})</h4>
              <ol class="m-list">
                <For each={result().items}>{(item) => (
                  <li>
                    <Show when={result().kind === "comments"} fallback={<PostCard post={item} hideIds={props.hideIds} openLink={props.openLink} />}>
                      <CommentCard comment={item} hideIds={props.hideIds} reddit={result().platform === "reddit"} />
                    </Show>
                  </li>
                )}</For>
              </ol>
            </section>
          </Show>
          <Show when={!result().empty && (result().stats || result().signal)}>
            <Insights result={result()} openLink={props.openLink} />
          </Show>
        </>
      )}</Show>
    </section>
  );
}

export function SocialRun(props: ViewProps & { readonly request: { runId: string; platform: SocialPlatform; action: SocialAction } }) {
  const read = useRead(props, () => props.request);
  return <ReadPanel request={props.request} state={read.state()} retry={read.retry} hideIds={props.hideIds} openLink={props.openLink} />;
}

export function Social(props: ViewProps) {
  const [platform, setPlatform] = createSignal<SocialPlatform>("reddit");
  const [selectedAction, setSelectedAction] = createSignal<SocialAction>();
  const [current, setCurrent] = createSignal<Lookup>();
  const [history, setHistory] = createSignal<readonly PastRead[]>([]);
  const [selectedRead, setSelectedRead] = createSignal<PastRead>();
  const [availability, { refetch, mutate }] = createResource(() => props.api.socialStatus({}));
  const status = () => availability.error ? undefined : availability();
  const refresh = () => { void refetch(); };
  const read = useRead(props, current, refresh);
  const mutation = useAction();
  let active = true;
  onCleanup(() => { active = false; });

  const actions = () => status()?.tools[platform()] ?? [];
  const action = createMemo(() => {
    const requested = selectedAction();
    const supported = actions();
    return requested && supported.includes(requested) ? requested : supported[0];
  });
  const selection = createMemo(() => {
    const chosen = action();
    return chosen ? { platform: platform(), action: chosen } : undefined;
  });
  const pending = () => {
    const state = read.state();
    return current() !== undefined && !state?.result?.done && !state?.error;
  };

  function start(kind: ReadKind, data: FormData) {
    void mutation.run(async () => {
      const field = targetField(kind);
      const target = String(data.get("target") ?? "").trim();
      if (!target) throw new Error(`Enter ${field.label.toLowerCase()}.`);
      const key = field.key !== "target" ? field.key : target.includes("://") ? "url" : "id";
      if (key === "url" && !httpsLink(target)) throw new Error("Enter an HTTPS link or an ID.");
      const limit = data.get("limit");
      const language = String(data.get("language") ?? "").trim() || undefined;
      const parsed = socialRequest.safeParse({ ...kind, [key]: target, limit: limit ? Number(limit) : undefined, language });
      if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`).join("; "));
      const request = parsed.data;
      const exactInputs = [
        `${field.label}: ${target}`,
        ...(resultLimits[kind.action] ? [`Maximum results: ${request.limit ?? "Provider default"}`] : []),
        ...(kind.action === "transcript" ? [`Transcript language: ${request.language ?? "Provider default"}`] : []),
      ];
      if (!await props.confirm(
        `Run ${readName(kind)}?`,
        [...exactInputs, "This uses free quota. Monid checks the published $0 price before starting; if the tool is no longer free, it will not run."].join("\n"),
        "Start free read",
      ) || !active) return;
      const latest = await props.api.socialStatus({});
      if (!active) return;
      mutate(latest);
      const reason = blocked(latest);
      if (reason) throw new Error(reason);
      if (!latest.tools[kind.platform].includes(kind.action)) throw new Error("This action is no longer available.");
      const { jobId } = await props.api.socialStart(request);
      if (!active) return;
      const previous = current();
      const previousState = read.state();
      if (previous && previousState) setHistory((items) => [{ request: previous, state: previousState }, ...items]);
      setSelectedRead(undefined);
      setCurrent({ ...kind, jobId });
    });
  }

  function resume() {
    void mutation.run(async () => {
      if (!await props.confirm(
        "Resume free reads?",
        "Free reads were paused after an unexpected charge. Resuming does not start a run or reset quotas.",
        "Resume free reads",
      ) || !active) return;
      const updated = await props.api.socialResume({});
      if (!active) return;
      mutate(updated);
      const paused = updated.usage.paused !== null;
      props.notify(paused ? "Free reads are still paused." : "Monid free reads resumed.", paused ? "error" : "success");
    });
  }

  return (
    <div class="m-stack">
      <div class="m-row">
        <h2>Social</h2>
        <Button type="button" onClick={refresh} disabled={availability.loading || mutation.busy()}>Refresh availability and quota</Button>
      </div>
      <Show when={availability.loading}><p class="m-muted" role="status">Checking availability and quota…</p></Show>
      <Show when={availability.error}><ErrorText error={availability.error} /></Show>
      <Show when={status()}>{(info) => (
        <>
          <section class="m-card m-stack" aria-label="Social quota">
            <h3>Free-read quota</h3>
            <MetricRows fields={[
              ["Used this hour", `${info().usage.hour.used} / ${info().usage.hour.limit}`],
              ["Used today", `${info().usage.day.used} / ${info().usage.day.limit}`],
              ["Daily quota resets", dateLabel(info().usage.resetsAt)],
              ["Balance", info().balance ? money(info().balance!.value, info().balance!.currency) : "Not reported"],
            ]} />
            <Show when={blocked(info())}>{(reason) => <p role="status">{reason()}</p>}</Show>
            <Show when={info().usage.paused}>{(pause) => (
              <>
                <p>Monid reported a {money(pause().charge, info().balance?.currency ?? "USD")} charge for a run expected to be free.</p>
                <p class="m-muted">{[pause().provider, pause().endpoint, dateLabel(pause().at * 1000)].filter(Boolean).join(" · ")}</p>
                <Button type="button" onClick={resume} disabled={mutation.busy() || availability.loading}>Resume free reads</Button>
              </>
            )}</Show>
          </section>
          <section class="m-card m-stack" aria-label="Start a social read">
            <h3>Read public social data</h3>
            <div class="m-row">
              <label class="m-field">Platform
                <select value={platform()} onChange={(event) => batch(() => { setSelectedAction(undefined); setPlatform(event.currentTarget.value as SocialPlatform); })} disabled={mutation.busy()}>
                  <For each={socialPlatform.options}>{(option) => <option value={option}>{platformNames[option]}</option>}</For>
                </select>
              </label>
              <label class="m-field">Action
                <select disabled={!actions().length || mutation.busy()} onChange={(event) => setSelectedAction(event.currentTarget.value as SocialAction)}>
                  <Show when={!actions().length}><option value="">No actions available</option></Show>
                  <For each={actions()}>{(option) => <option value={option} selected={action() === option}>{actionName(platform(), option)}</option>}</For>
                </select>
              </label>
            </div>
            <Show when={selection()} keyed>{(kind) => {
              const target = targetField(kind);
              return (
                <form class="m-stack" onSubmit={(event) => {
                  event.preventDefault();
                  if (!availability.loading && !blocked(info()) && !pending() && !mutation.busy()) start(kind, new FormData(event.currentTarget));
                }}>
                  <fieldset class="m-stack" disabled={mutation.busy()}>
                    <legend>Read inputs</legend>
                    <label class="m-field">{target.label}
                      <input name="target" type="text" placeholder={target.placeholder} maxLength={target.length} required />
                    </label>
                    <Show when={resultLimits[kind.action]}>
                      <label class="m-field">Maximum results (optional)
                        <input name="limit" type="number" min={1} max={50} step={1} placeholder="Provider default" />
                      </label>
                    </Show>
                    <Show when={kind.action === "transcript"}>
                      <label class="m-field">Transcript language code (optional)
                        <input name="language" type="text" maxLength={12} placeholder="Provider default" />
                      </label>
                    </Show>
                  </fieldset>
                  <p class="m-muted">Monid verifies a published $0 price before each read. If the tool is no longer free, it will not run.</p>
                  <Show when={pending()}><p role="status" class="m-muted">A read is already in progress.</p></Show>
                  <div class="m-row">
                    <Button type="submit" variant="primary" disabled={availability.loading || !!blocked(info()) || pending() || mutation.busy()}>Review free read</Button>
                  </div>
                </form>
              );
            }}</Show>
          </section>
        </>
      )}</Show>
      <Show when={mutation.error()}><ErrorText error={mutation.error()} /></Show>
      <Show when={history().length}>
        <label class="m-field">Reads from this visit
          <select onChange={(event) => setSelectedRead(history()[Number(event.currentTarget.value)])}>
            <option value="-1" selected={!selectedRead()}>Latest read</option>
            <For each={history()}>{(item, index) => (
              <option value={index()} selected={selectedRead() === item}>{readName(item.request)} · {displayStatus(item.state)}</option>
            )}</For>
          </select>
        </label>
      </Show>
      <Show when={selectedRead()} fallback={
        <Show when={current()}>{(request) => <ReadPanel request={request()} state={read.state()} retry={read.retry} busy={mutation.busy()} hideIds={props.hideIds} openLink={props.openLink} />}</Show>
      }>{(item) => <ReadPanel request={item().request} state={item().state} hideIds={props.hideIds} openLink={props.openLink} />}</Show>
    </div>
  );
}
