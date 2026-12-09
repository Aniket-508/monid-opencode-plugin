import assert from "node:assert/strict";
import test from "node:test";
import { OpenCode } from "@opencode/client";
import { scopedApi } from "../src/gui/rpc";

test("desktop run RPCs stay on the panel's workspace and cannot submit after it closes", async () => {
  const requests: Request[] = [];
  const client = OpenCode.make({
    baseUrl: "http://127.0.0.1:12345",
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ output: [] });
    },
  });
  const lifetime = new AbortController();
  const api = scopedApi(client, { directory: "/project/reviewed" }, lifetime.signal);
  await api.discover({ query: "catalog" }, { location: { directory: "/project/other" } });
  assert.match(requests[0]!.url, /\/monid\/discover\?/);
  assert.equal(new URL(requests[0]!.url).searchParams.get("location[directory]"), "/project/reviewed");

  lifetime.abort();
  assert.throws(() => api.approve({ id: "5a4f2319-e0e5-4b41-8be9-2af48993d8e3" }), { name: "AbortError" });
  assert.equal(requests.length, 1, "closing the review must prevent a late paid approval request");
});
