import { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import {
  allowanceRpc, approveRpc, discoverRpc, inspectRpc, overviewRpc, quoteRpc, readQuoteRpc,
  resumeFreeRpc, runDetailRpc, stopRunRpc,
} from "./src/shared/monid";
import {
  flowApproveRpc, flowCreateRpc, flowListRpc, flowModelsRpc, flowPlanRpc, flowPlanningRpc, flowProvidersRpc, flowReadRpc, flowResultRpc,
} from "./src/shared/flow";
import { socialResultRpc, socialResumeRpc, socialShowRpc, socialStartRpc, socialStatusRpc } from "./src/shared/social";
import { studioCreateRpc, studioOptionsRpc } from "./src/shared/studio";

const sessionId = z.string().min(1).max(200);
const reviewItem = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("quote"), id: z.uuid(), title: z.string() }),
  z.object({ kind: z.literal("flow"), id: z.uuid(), title: z.string() }),
  socialShowRpc.input.extend({ kind: z.literal("social"), title: z.string() }),
]);

export type ReviewItem = z.infer<typeof reviewItem>;
export const pluginId = "monid";

const errors = { monid_error: z.object({}) };
const method = <I extends z.ZodType, O extends z.ZodType>(contract: { input: I; output: O }) => ({ ...contract, errors });

export const MonidRpc = Rpc.define({
  id: pluginId,
  methods: {
    discover: method(discoverRpc),
    inspect: method(inspectRpc),
    quote: method(quoteRpc),
    readQuote: method(readQuoteRpc),
    approve: method(approveRpc),
    allowance: method(allowanceRpc),
    overview: method(overviewRpc),
    runDetail: method(runDetailRpc),
    stopRun: method(stopRunRpc),
    resumeFree: method(resumeFreeRpc),
    flowProviders: method(flowProvidersRpc),
    flowModels: method(flowModelsRpc),
    flowPlan: method(flowPlanRpc),
    flowPlanning: method(flowPlanningRpc),
    flowList: method(flowListRpc),
    flowRead: method(flowReadRpc),
    flowApprove: method(flowApproveRpc),
    flowResult: method(flowResultRpc),
    flowCreate: method(flowCreateRpc),
    socialStatus: method(socialStatusRpc),
    socialStart: method(socialStartRpc),
    socialResult: method(socialResultRpc),
    socialShow: method(socialShowRpc),
    socialResume: method(socialResumeRpc),
    studioOptions: method(studioOptionsRpc),
    studioCreate: method(studioCreateRpc),
    reviews: method({ input: z.object({ sessionId }), output: z.array(reviewItem) }),
  },
  events: { review: { schema: z.object({ sessionId, item: reviewItem }) } },
});

export function readReview(value: unknown) {
  return reviewItem.safeParse(value).data;
}
