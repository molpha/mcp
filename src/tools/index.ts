import type { ToolDependencies } from "../clients.js";
import { registerBuildVerifierCalldataTool } from "./build_verifier_calldata.js";
import { registerDataTools } from "./data.js";
import { registerDeriveSourceIdTool } from "./derive_source_id.js";
import { registerDescribeAccessTool } from "./describe_access.js";
import { registerDescribeFeedTool } from "./describe_feed.js";
import { registerExecuteSubscriptionRoundTool } from "./execute_subscription_round.js";
import { registerExecuteX402RoundTool } from "./execute_x402_round.js";
import { registerGetCapabilitiesTool } from "./get_capabilities.js";
import { registerGetLatestValueTool } from "./get_latest_value.js";
import { registerGetX402StatusTool } from "./get_x402_status.js";
import { registerMarketReadTools, registerMarketWriteTools } from "./markets.js";
import { registerAnalyzeSourceTool, registerSimulateSourceTool } from "./policy_tools.js";
import { registerGetProviderTool, registerListProvidersTool } from "./providers.js";
import { registerQuoteSourcePaymentTool } from "./quote_source_payment.js";
import { registerBeginSessionTool } from "./hosted/begin_session.js";
import { registerCompleteSessionTool } from "./hosted/complete_session.js";
import { registerExecuteSessionRoundTool } from "./hosted/execute_subscription_round.js";
import { registerExecutePreparedX402RoundTool } from "./hosted/execute_x402_round.js";
import { registerPrepareSubmitAttestationTool } from "./hosted/prepare_submit_attestation.js";
import { registerPrepareX402RoundTool } from "./hosted/prepare_x402_round.js";
import { registerSendSignedTransactionTool } from "./hosted/send_signed_transaction.js";
import { registerHostedMarketTools } from "./hosted/markets.js";
import { registerSubmitAttestationTool } from "./submit_attestation.js";
import { type ToolServer } from "./types.js";

/**
 * The stdio server holds a signer and offers each operation as one call. The hosted server
 * (`dependencies.hosted`) holds none: the same operations take the caller's wallet address and
 * are split around the one step only that wallet can do, signing. A local server that holds no signer
 * (`dependencies.readOnly`) offers only the read tools.
 */
export function registerTools(server: ToolServer, dependencies: ToolDependencies = {}): void {
  registerGetCapabilitiesTool(server, dependencies);
  registerDeriveSourceIdTool(server, dependencies);
  // A source's policy, read statically or evaluated over supplied inputs: no wallet, nothing signed.
  registerAnalyzeSourceTool(server, dependencies);
  registerSimulateSourceTool(server, dependencies);
  registerDescribeFeedTool(server, dependencies);
  registerGetLatestValueTool(server, dependencies);
  registerDescribeAccessTool(server, dependencies);
  registerGetX402StatusTool(server, dependencies);
  registerBuildVerifierCalldataTool(server, dependencies);
  // Provider discovery and a price quote need no signer, so every server offers them.
  registerListProvidersTool(server, dependencies);
  registerGetProviderTool(server, dependencies);
  registerQuoteSourcePaymentTool(server, dependencies);
  // Molpha Data: derive + dry-run on every server (never a value); a signed read runs this server's own round tools, or, on a
  // server that cannot sign here, returns the derived source for the session or x402 tools.
  registerDataTools(server, dependencies);
  // Prediction markets settled by Molpha: reads on every server; one-call writes only where a signer is held.
  registerMarketReadTools(server, dependencies);
  if (dependencies.hosted) {
    registerBeginSessionTool(server, dependencies);
    registerCompleteSessionTool(server, dependencies);
    registerExecuteSessionRoundTool(server, dependencies);
    registerPrepareX402RoundTool(server, dependencies);
    registerExecutePreparedX402RoundTool(server, dependencies);
    registerPrepareSubmitAttestationTool(server, dependencies);
    registerSendSignedTransactionTool(server, dependencies);
    registerHostedMarketTools(server, dependencies);
  } else if (!dependencies.readOnly) {
    registerExecuteSubscriptionRoundTool(server, dependencies);
    registerExecuteX402RoundTool(server, dependencies);
    registerSubmitAttestationTool(server, dependencies);
    registerMarketWriteTools(server, dependencies);
  }
}
