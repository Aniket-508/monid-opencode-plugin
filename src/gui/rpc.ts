import type { OpenCodeClient } from "@opencode/client";
import type { RpcCallOptions, RpcClient } from "@opencode/client/promise/api";
import { MonidRpc } from "../../rpc";

export type MonidApi = RpcClient<typeof MonidRpc>;

/** A panel never inherits the server's default location or sends a late approval after it closes. */
export function scopedApi(client: OpenCodeClient, location: NonNullable<RpcCallOptions["location"]>, signal: AbortSignal): MonidApi {
  return new Proxy(client.rpc(MonidRpc), {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (typeof method !== "function") return method;
      return (input: unknown, options?: RpcCallOptions) => {
        signal.throwIfAborted();
        return method(input, {
          ...options,
          location,
          signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
        } satisfies RpcCallOptions);
      };
    },
  });
}
