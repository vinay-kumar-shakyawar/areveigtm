import { apiHandler } from "@/server/api/handler";
import { sendCampaignTestEmail, testSendInput } from "@/server/modules/campaigns/test-send";

/**
 * Sends one real test email for this campaign (a review-queue draft, a saved
 * step rendered for an enrolled person, or fixed template text) to a workspace
 * member. Explicit user action; rate limited; never changes campaign state.
 */
export const POST = apiHandler({ body: testSendInput, allowApiKey: false, rateLimit: { limit: 20, windowSec: 600 } }, async ({ ctx, body, params }) => {
  return { result: await sendCampaignTestEmail(ctx, params.id, body) };
});
