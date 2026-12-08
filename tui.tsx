import { Plugin } from "@opencode/plugin/tui";
import type { Context, Destination } from "@opencode/plugin/tui/context";
import { createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { MonidRpc, pluginId } from "./rpc";
import { openActivity } from "./src/tui/activity";
import { openCatalog, openQuote } from "./src/tui/catalog";
import { openFlow, openFlows, openStudio } from "./src/tui/flows";
import { openSocial, openSocialRun } from "./src/tui/social";
import { createUI, displayError, money, printable, type UI } from "./src/tui/ui";

const page = "workspace";

async function openReviews(ui: UI) {
  if (!ui.sessionId) {
    await ui.dialog.alert({ title: "Monid reviews", message: "Open a session to review its agent quotes, plans and social results." });
    return;
  }
  while (ui.active()) {
    const items = await ui.api.reviews({ sessionId: ui.sessionId });
    if (!ui.active()) return;
    if (!items.length) {
      await ui.dialog.alert({ title: "Monid reviews", message: "No Monid items in this session. Use Find a tool or ask a Monid-enabled agent to quote a call." });
      return;
    }
    const item = await ui.dialog.select({
      title: "Monid · Session reviews",
      options: items.map((item) => ({
        title: printable(item.title), value: item,
        description: item.kind === "quote" ? "Quote and receipt" : item.kind === "flow" ? "Flow board" : "Social result",
      })),
    });
    if (!item || !ui.active()) return;
    if (item.kind === "quote") await openQuote(ui, item.id);
    else if (item.kind === "flow") await openFlow(ui, item.id);
    else await openSocialRun(ui, item);
  }
}

function Dashboard(props: { context: Context; data?: Record<string, unknown> }) {
  const ctx = props.context;
  const theme = ctx.theme;
  const sessionId = typeof props.data?.sessionId === "string" ? props.data.sessionId : undefined;
  const back: Destination = sessionId ? { type: "session", sessionID: sessionId } : { type: "home" };
  const [settings, updateSettings] = ctx.storage.store("display", { initial: { hideIds: false } });
  const hidden = () => settings.hideIds;
  const [busy, setBusy] = createSignal(false);
  const [overview, { refetch }] = createResource(async () => {
    try {
      return { data: await ctx.client.rpc(MonidRpc).overview({ limit: 8, days: 14 }) };
    } catch (error) {
      return { error: displayError(error) };
    }
  });
  let mounted = true;
  onCleanup(() => { mounted = false; });

  async function run(action: (ui: UI) => Promise<void>) {
    if (!mounted || busy()) return;
    setBusy(true);
    const ui = createUI(ctx, ctx.client.rpc(MonidRpc), sessionId, () => mounted, hidden);
    try {
      await action(ui);
    } catch (error) {
      if (mounted) await ui.dialog.alert({ title: "Monid", message: displayError(error).slice(0, 600) });
    } finally {
      if (mounted) setBusy(false);
    }
  }

  const entries = [
    { key: "1", title: "Find a tool", detail: "Search, inspect inputs and get a quote", action: (ui: UI) => openCatalog(ui, sessionId) },
    { key: "2", title: "Flows", detail: "Plan with a model, compare or chain steps", action: openFlows },
    { key: "3", title: "Social", detail: "Read public social data at verified $0", action: openSocial },
    { key: "4", title: "Studio", detail: "Compare image and video generators", action: openStudio },
    { key: "5", title: "Activity", detail: "Workspace spend, runs and receipts", action: openActivity },
    { key: "6", title: "Session reviews", detail: sessionId ? "Agent quotes, plans and social reads" : "Available from a session", action: openReviews },
  ];
  ctx.keymap.layer(() => ({
    priority: 15,
    enabled: () => !busy(),
    commands: [
      ...entries.map((entry) => ({ bind: entry.key, run: () => run(entry.action) })),
      { bind: "r", run: () => { void refetch(); } },
      { bind: "h", run: async () => { await updateSettings((draft) => { draft.hideIds = !draft.hideIds; }); } },
      { bind: "escape", run: () => ctx.ui.router.navigate(back) },
    ],
  }));
  onMount(() => {
    if (props.data?.review === true) void run(openReviews);
    else if (typeof props.data?.query === "string") {
      const query = props.data.query;
      void run((ui) => openCatalog(ui, sessionId, query));
    }
  });

  return (
    <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0}>
      <scrollbox flexGrow={1} flexShrink={1} minHeight={0} scrollY>
        <box flexDirection="column" gap={1} paddingX={2} paddingY={1} width="100%" maxWidth={86}>
          <box flexDirection="column" backgroundColor={theme.background.raised.base} paddingX={2} paddingY={1}>
            <text fg={theme.markdown.heading}>✦  MONID</text>
            <text fg={theme.text.base}>Tool workspace</text>
            <text fg={theme.text.muted}>Find an endpoint and review its price before running.</text>
          </box>
          <box flexDirection="column" paddingX={1}>
            <Show when={overview()?.data} fallback={
              <text fg={theme.text.muted} wrapMode="word">{overview.loading ? "Connecting to Monid…" : overview()?.error || "Workspace status unavailable"}</text>
            }>
              {(data) => <>
                <text fg={theme.text.base}>
                  {data().workspace ? printable(data().workspace!.name) : "Workspace unavailable"}
                  {data().balance ? `  ·  ${money(data().balance!.value, data().balance!.currency)} balance` : "  ·  Balance unavailable"}
                </text>
                <text fg={data().free ? theme.text.feedback.warning.base : theme.text.muted}>
                  {data().free ? "Free reads paused after a reported charge" : `${data().spend.runs} runs in the last 14 days (recent sample)`}
                </text>
              </>}
            </Show>
          </box>
          <box flexDirection="column" border borderColor={theme.border.base} paddingX={1}>
            <For each={entries}>{(entry) => (
              <box flexDirection="row" gap={1} paddingX={1} onMouseUp={() => { void run(entry.action); }}>
                <text fg={theme.markdown.link} flexShrink={0}>{entry.key}</text>
                <text fg={theme.text.base} width={16} flexShrink={0}>{entry.title}</text>
                <text fg={theme.text.muted} flexShrink={1}>{entry.detail}</text>
              </box>
            )}</For>
          </box>
        </box>
      </scrollbox>
      <text fg={theme.text.muted} flexShrink={0} marginLeft={2}>1–6 open  ·  R refresh  ·  H {hidden() ? "show IDs" : "hide IDs"}  ·  Esc back</text>
    </box>
  );
}

export default Plugin.define({
  id: pluginId,
  setup(context) {
    const { ui } = context;
    const open = (mode: "home" | "review" | "catalog", query?: string) => {
      const current = ui.router.current();
      const sessionId = current.type === "session" ? current.sessionID : current.type === "plugin" && current.id === pluginId ? current.data?.sessionId : undefined;
      ui.router.navigate({ type: "plugin", name: page, data: { sessionId, review: mode === "review", query } });
    };
    const unregister = ui.router.register({ name: page, render: ({ data }) => <Dashboard context={context} data={data} /> });
    const removeHome = ui.slot({ append: "home.footer.status", render: () => (
      <text fg={context.theme.markdown.link} onMouseUp={() => open("home")}>✦ /monid</text>
    ) });
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { id: "monid.workspace", title: "Open Monid workspace", group: "Monid", palette: true, slash: { name: "monid" }, run: () => open("home") },
        { id: "monid.review", title: "Review this session's Monid items", group: "Monid", palette: true, slash: { name: "monid-review" }, run: () => open("review") },
        { id: "monid.search", title: "Search Monid catalog", group: "Monid", palette: true, slash: { name: "monid-search", arguments: true }, run: (query) => open("catalog", query?.trim() ?? "") },
      ],
    }));
    const removeReview = context.client.rpc(MonidRpc).events.on("review", ({ data }) => {
      ui.toast.show({ title: "Monid", message: "New session item. Use /monid-review to open it.", sessionID: data.sessionId, variant: "info" });
    });
    return () => { removeReview(); removeHome(); unregister(); };
  },
});
