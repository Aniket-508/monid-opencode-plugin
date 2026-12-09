/** @jsxImportSource solid-js */
/// <reference types="vite/client" />
import type { OpenCodeClient } from "@opencode/client";
import { Command, MenuItem, Panel, Plugin, Slot, Store, Style, Theme, type MountedSession, type PanelTab, type SetupContext } from "@opencode/plugin/gui";
import { Schema } from "effect";
import { createEffect, createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { MonidRpc, type ReviewItem } from "../rpc";
import desktopTheme from "../themes/desktop.json";
import { Activity } from "./gui/activity";
import { Catalog } from "./gui/catalog";
import { FlowPanel, Flows, Studio } from "./gui/flows";
import { QuotePanel } from "./gui/quote";
import { scopedApi } from "./gui/rpc";
import { Social, SocialRun } from "./gui/social";
import { Button, ErrorText, money, type ViewProps } from "./gui/ui";
import css from "./gui/workspace.css?inline";

const definition = Plugin.define({
  stores: { display: Store.global(Schema.Struct({ hideIds: Schema.Boolean }), { hideIds: false }) },
  icons: {
    monid: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#0016d7"/><path d="M12 4.5v15M5.5 8.25l13 7.5m0-7.5-13 7.5" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/></svg>',
  },
});

type Host = SetupContext<typeof definition>;
const tabs = [
  ["catalog", "Find a tool"], ["flows", "Flows"], ["studio", "Studio"],
  ["social", "Social"], ["activity", "Activity"], ["reviews", "Reviews"],
] as const;
type Page = (typeof tabs)[number][0];
type Navigation = { sessionKey: string; page: Page };
const tab: PanelTab = { id: "workspace", title: "Monid", closable: "compact", fallback: true };

function Reviews(props: ViewProps & { revision: number }) {
  const [selected, select] = createSignal<ReviewItem>();
  const [items, { refetch }] = createResource(
    () => props.sessionId ? { id: props.sessionId, revision: props.revision } : undefined,
    async ({ id }) => {
      try {
        return { data: await props.api.reviews({ sessionId: id }) };
      } catch (error) {
        return { error };
      }
    },
  );
  function detail(item: ReviewItem) {
    const onBack = () => select(undefined);
    if (item.kind === "quote") return <QuotePanel {...props} id={item.id} onBack={onBack} />;
    if (item.kind === "flow") return <FlowPanel {...props} id={item.id} onBack={onBack} />;
    return <div class="m-stack"><Button onClick={onBack}>Back to reviews</Button><SocialRun {...props} request={item} /></div>;
  }
  return <Show when={selected()} keyed fallback={
    <section class="m-stack" aria-label="Session reviews">
      <div class="m-row m-spread"><h3>Session reviews</h3><Button onClick={() => void refetch()} disabled={items.loading}>Refresh</Button></div>
      <p class="m-muted">Quotes, plans and public social reads from this session.</p>
      <ErrorText error={items()?.error} />
      <Show when={items.loading}><p role="status">Loading reviews…</p></Show>
      <Show when={!items.loading && !items()?.error && !items()?.data?.length}>
        <p class="m-card m-muted">No items yet. Create a quote or use a Monid-enabled agent in this session.</p>
      </Show>
      <div class="m-list">
        <For each={items()?.data}>{(item) => <Button class="m-review-item" onClick={() => select(item)}>
          <span class="m-badge">{item.kind === "quote" ? "Quote" : item.kind === "flow" ? "Flow" : "Social"}</span>
          <span>{item.title}</span>
        </Button>}</For>
      </div>
    </section>
  }>{detail}</Show>;
}

function Workspace(props: {
  host: Host; session: MountedSession; client: OpenCodeClient;
  navigation?: Navigation; revision: number;
}) {
  const host = props.host;
  const sessionKey = props.session.key;
  const stop = new AbortController();
  onCleanup(() => stop.abort());
  const api = scopedApi(props.client, props.session.location ?? { directory: props.session.directory }, stop.signal);
  const prefs = host.stores.display;
  const [page, setPage] = createSignal<Page>("catalog");
  createEffect(() => {
    if (props.navigation?.sessionKey === sessionKey) setPage(props.navigation.page);
  });
  const [balance, { refetch }] = createResource(async () => {
    try {
      return { data: await api.overview({ limit: 1, days: 1 }) };
    } catch (error) {
      return { error };
    }
  });
  const view: ViewProps = {
    api,
    get sessionId() { return props.session.pending ? undefined : props.session.id; },
    get hideIds() { return prefs.value.hideIds; },
    async confirm(title, description, confirm) {
      if (stop.signal.aborted) return false;
      const approved = await host.dialogs.confirm({ title, description, confirm, cancel: "Cancel", danger: true });
      return approved && !stop.signal.aborted;
    },
    openLink(value) {
      const url = URL.parse(value);
      if (url?.protocol === "https:" && !url.username && !url.password && !/[\\\s\p{Cc}]/u.test(value)) host.system.openExternal(url.href);
    },
    notify(description, variant = "info") {
      if (!stop.signal.aborted) host.toast.show({ title: "Monid", description, variant: variant === "info" ? "default" : variant });
    },
  };

  return <main class="monid-workspace" data-mode={host.appearance.mode()} aria-label="Monid workspace">
    <div class="m-content">
      <header class="m-hero m-stack">
        <div class="m-row m-spread">
          <div class="m-row"><host.ui.Icon name={host.icons.monid} /><h2>Monid</h2></div>
          <Button aria-pressed={view.hideIds} onClick={() => prefs.set({ hideIds: !view.hideIds })}>{view.hideIds ? "Show IDs" : "Hide IDs"}</Button>
        </div>
        <p>Find a tool, review the price, then run it.</p>
        <div class="m-row m-spread">
          <div class="m-row">
            <Show when={balance()?.data?.workspace && !view.hideIds}><span class="m-muted">{balance()?.data?.workspace?.name}</span></Show>
            <Show when={balance()?.data?.balance} fallback={<span class="m-muted" role="status">{balance.loading ? "Checking balance…" : "Balance unavailable"}</span>}>
              {(amount) => <strong>{money(amount().value, amount().currency)} balance</strong>}
            </Show>
            <Show when={balance()?.data?.free}><span class="m-badge">Free reads paused</span></Show>
          </div>
          <Button onClick={() => void refetch()} disabled={balance.loading} aria-label="Refresh Monid balance">Refresh</Button>
        </div>
      </header>
      <nav class="m-nav" aria-label="Monid views">
        <For each={tabs}>{([name, label]) => <Button aria-pressed={page() === name} onClick={() => setPage(name)}>{label}</Button>}</For>
      </nav>
      <Switch>
        <Match when={page() === "catalog"}><Catalog {...view} /></Match>
        <Match when={page() === "flows"}><Flows {...view} /></Match>
        <Match when={page() === "studio"}><Studio {...view} /></Match>
        <Match when={page() === "social"}><Social {...view} /></Match>
        <Match when={page() === "activity"}><Activity {...view} /></Match>
        <Match when={page() === "reviews"}><Reviews {...view} revision={props.revision} /></Match>
      </Switch>
    </div>
  </main>;
}

export default Plugin.define({
  ...definition,
  setup(host) {
    const key = `${host.id}:${tab.id}`;
    const [navigation, setNavigation] = createSignal<Navigation>();
    const [revision, updateRevision] = createSignal(0);
    function open(session: MountedSession | undefined, page: Page) {
      if (!session) return;
      setNavigation({ sessionKey: session.key, page });
      host.layout.open(key, session, { tab: "select" });
    }
    host.add(Style, css);
    host.add(Theme, desktopTheme);
    host.add(Panel, {
      id: tab.id,
      region: "side",
      width: 520,
      mobile: { title: "Monid", kind: "menu", order: 45, icon: host.icons.monid },
      list: ({ open }) => open.includes(tab.id) ? [tab] : [],
      render: (props) => <Show keyed when={`${props.session.key}\n${props.session.location?.directory ?? props.session.directory}\n${props.session.location?.workspaceID ?? ""}`}>{(_scope) =>
        <Show keyed when={props.session.server.client}>{(client) =>
          <Workspace host={host} client={client} session={props.session} navigation={navigation()} revision={revision()} />
        }</Show>
      }</Show>,
    });
    host.add(MenuItem, (): MenuItem | undefined => {
      const session = host.sessions.current();
      if (!session) return;
      return {
        menu: "session.panel", id: "workspace", title: "Monid", description: "Catalog, Flows, and run approvals",
        icon: host.icons.monid, opened: host.layout.state(key, session) !== "closed",
        run: () => open(host.sessions.current(), "catalog"),
      };
    });
    host.add(Slot, {
      at: "session.header",
      render: (props) => <Show when={props.active}>
        <host.ui.Button icon={host.icons.monid} onClick={() => open(props.session, "catalog")}>Monid</host.ui.Button>
      </Show>,
    });
    host.add(Command, (): Command => ({
      id: "workspace", title: "Open Monid workspace", group: "Monid", section: "session", slash: { name: "monid" },
      enabled: Boolean(host.sessions.current()), run: () => open(host.sessions.current(), "catalog"),
    }));
    host.add(Command, (): Command => ({
      id: "review", title: "Review Monid quotes and runs", group: "Monid", section: "session", slash: { name: "monid-review" },
      enabled: Boolean(host.sessions.current()), run: () => open(host.sessions.current(), "reviews"),
    }));
    createEffect(() => {
      const session = host.sessions.current();
      if (!session) return;
      const stop = session.server.client.rpc(MonidRpc).events.on("review", ({ data }) => {
        if (data.sessionId !== session.id || host.sessions.current()?.key !== session.key) return;
        updateRevision((value) => value + 1);
        host.toast.show({ title: "Monid review ready", actions: [{ label: "Open reviews", run: () => open(session, "reviews") }] });
      });
      onCleanup(stop);
    });
  },
});
