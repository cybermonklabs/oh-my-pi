import type { AsyncJobDeliverySink, AsyncJobManagerApi } from "../../src/async";
import type { EvalAgentHandleRef } from "../../src/eval/handle-bridge";
import type { ToolSession } from "../../src/tools";
import { attachTestResultOwner, currentResult } from "../helpers/async-result-owner";

export function attachEvalFixture(
	manager: AsyncJobManagerApi,
	sink: AsyncJobDeliverySink = () => ({ kind: "declined", reason: "fixture holds results for eval" }),
): Pick<ToolSession, "asyncJobManager" | "getAgentId" | "captureResultOwnerBinding"> {
	const binding = attachTestResultOwner(manager, "Main", sink);
	return { asyncJobManager: manager, getAgentId: () => "Main", captureResultOwnerBinding: () => binding };
}

export function fixtureHandle(manager: AsyncJobManagerApi, id: string): EvalAgentHandleRef {
	const { agentId, jobIncarnation, resultId } = currentResult(manager, id);
	if (!agentId) throw new Error(`Fixture job ${id} has no agent address`);
	return { kind: "agent", id, agentId, jobIncarnation, resultId };
}
