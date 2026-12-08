import type { RpcClient } from "@opencode/client/promise/api";
import type { Context, Dialog, ToastVariant } from "@opencode/plugin/tui/context";
import { stripVTControlCharacters } from "node:util";
import type { MonidRpc } from "../../rpc";

export interface UI {
  readonly sessionId?: string;
  readonly api: RpcClient<typeof MonidRpc>;
  readonly dialog: Pick<Dialog, "alert" | "clear" | "confirm" | "prompt" | "select">;
  readonly active: () => boolean;
  readonly sensitive: () => boolean;
  notify(message: string, variant?: ToastVariant): void;
  show(title: string, value: unknown, full?: boolean): Promise<void>;
}

export function money(value: number, currency: string): string {
  return value.toLocaleString("en-US", { style: "currency", currency, maximumFractionDigits: 6 });
}

export function printable(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function displayError(error: unknown): string {
  if (error instanceof Error) return printable(error.message);
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return printable(error.message);
  return printable(String(error));
}

const privateKey = /^(?:id|(?:run|session|workspace|flow|quote|job|post|account)[_-]?id)$/i;
const privateToken = /\b(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(?:run|ses|wrk|wsp)_[a-z0-9_-]{8,})\b/gi;
const previewLimit = 36_000;

export function createUI(context: Context, api: UI["api"], sessionId: string | undefined, active: UI["active"], sensitive: UI["sensitive"]): UI {
  const notify: UI["notify"] = (message, variant = "info") => {
    if (active()) context.ui.toast.show({ title: "Monid", message: printable(message), variant });
  };
  return {
    sessionId, api, active, sensitive, notify,
    dialog: {
      alert: (options) => context.ui.dialog.alert({
        title: printable(options.title), message: printable(options.message),
      }),
      clear: () => { if (active()) context.ui.dialog.clear(); },
      confirm: (options) => context.ui.dialog.confirm({
        ...options, title: printable(options.title), message: printable(options.message),
      }),
      prompt: (options) => context.ui.dialog.prompt({
        ...options, title: printable(options.title),
        description: options.description === undefined ? undefined : printable(options.description),
        placeholder: options.placeholder === undefined ? undefined : printable(options.placeholder),
      }),
      select: (options) => context.ui.dialog.select({
        ...options, title: printable(options.title),
        options: options.options.map((option) => ({
          ...option, title: printable(option.title),
          description: option.description === undefined ? undefined : printable(option.description),
          category: option.category === undefined ? undefined : printable(option.category),
          footer: option.footer === undefined ? undefined : printable(option.footer),
        })),
      }),
    },
    show(title, value, full = false) {
      if (!active()) return Promise.resolve();
      const hide = sensitive();
      const json = typeof value === "string" ? value : JSON.stringify(value, (key, item) =>
        hide && privateKey.test(key) && typeof item === "string" ? "[hidden]" : item, 2)
        ?.replace(/[\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16)}`);
      const text = printable(hide ? (json ?? "No result.").replace(privateToken, "[hidden]") : json ?? "No result.");
      const truncated = !full && text.length > previewLimit;
      const label = printable(hide ? title.replace(privateToken, "[hidden]") : title);
      const height = Math.max(3, Math.min(20, context.renderer.height - 10));
      const theme = context.theme;
      const { promise, resolve } = Promise.withResolvers<void>();
      context.ui.dialog.show(() => (
        <box flexDirection="column" gap={1} paddingX={2} paddingY={1}>
          <text fg={theme.markdown.heading}>{label}</text>
          <scrollbox focused height={height} scrollY scrollbarOptions={{ trackOptions: { foregroundColor: theme.scrollbar.base } }}>
            <text fg={theme.text.base} wrapMode="char">{truncated ? text.slice(0, previewLimit) : text}</text>
          </scrollbox>
          {truncated && <text fg={theme.text.muted}>Preview truncated. Use Copy to get the full text.</text>}
          <box flexDirection="row" gap={3}>
            <text fg={theme.text.muted}>↑↓ scroll · Esc back</text>
            <text fg={theme.markdown.link} onMouseUp={() => {
              const copied = context.renderer.copyToClipboardOSC52(text);
              notify(copied ? "Copied to clipboard." : "Clipboard is unavailable in this terminal.", copied ? "success" : "error");
            }}>Copy</text>
          </box>
        </box>
      ), () => resolve());
      context.ui.dialog.set({ size: context.renderer.width >= 92 ? "large" : "medium", centered: true });
      return promise;
    },
  };
}
