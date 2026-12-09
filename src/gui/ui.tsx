/** @jsxImportSource solid-js */
import { createMemo, createSignal, For, onCleanup, Show, splitProps, type ComponentProps } from "solid-js";
import type { MonidApi } from "./rpc";
import type { PriceTotal } from "../shared/pricing";
import { normalizeResultCards, type ResultCard, type ResultLink } from "../shared/result-cards";

export interface ViewProps {
  readonly api: MonidApi;
  readonly sessionId?: string;
  readonly hideIds: boolean;
  confirm(title: string, description: string, confirm: string): Promise<boolean>;
  openLink(url: string): void;
  notify(message: string, variant?: "success" | "error" | "info"): void;
}

export function money(value: number, currency: string) {
  return value.toLocaleString("en-US", { style: "currency", currency, maximumFractionDigits: 6 });
}

export function priceLabel({ min, max, exact, currency }: PriceTotal) {
  if (max === null) return min === null ? "Not quotable" : `From ${money(min, currency)}`;
  if (max === 0) return "$0 · Free";
  if (exact) return money(max, currency);
  return min !== null && min !== max ? `${money(min, currency)} – ${money(max, currency)}` : `Up to ${money(max, currency)}`;
}

export function errorMessage(error: unknown) {
  return error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message : String(error ?? "Unknown error");
}

export function ErrorText(props: { error: unknown }) {
  return <Show when={props.error !== undefined && props.error !== null}>
    <p class="m-error" role="alert">{errorMessage(props.error)}</p>
  </Show>;
}

export function Button(props: ComponentProps<"button"> & { variant?: "primary" | "danger" }) {
  const [local, rest] = splitProps(props, ["variant", "type", "class"]);
  return <button {...rest} type={local.type ?? "button"} data-variant={local.variant} class={`m-button${local.class ? ` ${local.class}` : ""}`} />;
}

const privateKey = /^(?:id|(?:run|session|workspace|flow|quote|job|post|account)[_-]?id)$/i;
const privateToken = /\b(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?:run|ses|wrk|wsp)_[a-z0-9_-]{8,})\b/gi;

export function JsonView(props: { value: unknown; hideIds?: boolean }) {
  const rendered = createMemo(() => {
    const json = JSON.stringify(props.value, (key, value) => props.hideIds && privateKey.test(key) && typeof value === "string" ? "[hidden]" : value, 2);
    return (props.hideIds ? json?.replace(privateToken, "[hidden]") : json)
      ?.replace(/[\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16)}`) ?? "No output reported.";
  });
  return <pre class="m-json" tabIndex={0}>{rendered()}</pre>;
}

function Link(props: { link?: ResultLink; label?: string; openLink(url: string): void }) {
  return <Show when={props.link}>{(link) =>
    <Button onClick={() => props.openLink(link().href)}>{props.label ?? `Open ${link().host}`}</Button>
  }</Show>;
}

function Card({ card, openLink }: { card: ResultCard; openLink(url: string): void }) {
  return <article class="m-card m-stack">
    <div class="m-row m-spread">
      <strong>{card.title ?? (card.kind === "media" ? "Generated media" : "Result")}</strong>
      <Show when={card.rank}><span class="m-badge">#{card.rank}</span></Show>
    </div>
    {card.kind === "web" && <>
      <Show when={card.site}><small class="m-muted">{card.site}</small></Show>
      <Show when={card.snippet}><p>{card.snippet}</p></Show>
      <Link link={card.link} openLink={openLink} />
    </>}
    {card.kind === "place" && <>
      <p>{card.address}</p>
      <Show when={card.rating !== undefined}><small>Rating {card.rating}{card.reviews ? ` · ${card.reviews} reviews` : ""}</small></Show>
      <div class="m-row">
        <Link link={card.map} label="Open map" openLink={openLink} />
        <Link link={card.photo} label="Open photo" openLink={openLink} />
        <Link link={card.website} label="Visit website" openLink={openLink} />
      </div>
    </>}
    {card.kind === "media" && <div class="m-row">
      <Link link={card.image} label="Open image" openLink={openLink} />
      <Link link={card.video} label="Open video" openLink={openLink} />
    </div>}
    {card.kind === "record" && <>
      <Show when={card.summary}><p>{card.summary}</p></Show>
      <For each={card.fields}>{(field) => <small><strong>{field.label}: </strong>{field.value}</small>}</For>
      <Link link={card.link} openLink={openLink} />
    </>}
  </article>;
}

export function ResultView(props: { value: unknown; hideIds?: boolean; openLink(url: string): void }) {
  const cards = createMemo(() => {
    const value = props.hideIds ? undefined : props.value;
    const model = normalizeResultCards(value);
    return model.kind === "cards" ? model : undefined;
  });
  const [raw, setRaw] = createSignal(false);
  return <Show when={cards()} fallback={<JsonView value={props.value} hideIds={props.hideIds} />}>
    {(model) => <div class="m-stack">
      <Show when={model().total > model().cards.length}>
        <small class="m-muted">Showing {model().cards.length} of {model().total} results</small>
      </Show>
      <For each={model().cards}>{(card) => <Card card={card} openLink={props.openLink} />}</For>
      <details onToggle={(event) => setRaw(event.currentTarget.open)}>
        <summary>Raw output</summary>
        <Show when={raw()}><JsonView value={props.value} hideIds={props.hideIds} /></Show>
      </details>
    </div>}
  </Show>;
}

export function useAction() {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  let active = true;
  onCleanup(() => { active = false; });
  return {
    busy, error,
    clear() { setError(undefined); },
    async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
      if (!active || busy()) return undefined;
      setBusy(true);
      setError(undefined);
      try {
        const value = await fn();
        return active ? value : undefined;
      } catch (cause) {
        if (active) setError(() => cause);
        return undefined;
      } finally {
        if (active) setBusy(false);
      }
    },
  };
}
