import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import type { CustomCommandContext } from "../../../../extensibility/custom-commands/types";
import type { SessionSend } from "../../../../session/provider-send";
import summaryPrompt from "./prompts/text-summary.md" with { type: "text" };
import { normalizeTextReviewContextSummary } from "./text-review";
import type { TextReviewSource } from "@oh-my-pi/pi-tui/overlays/annotation-types";

type SummaryContext = Pick<CustomCommandContext, "model" | "modelRegistry" | "sessionManager" | "sendFromCommitted">;

/**
 * The picked message is no longer on the session's current branch (a `/tree` move, a rewind), so its summary request
 * is not sent. The message names the cause, with the stale refusal that sent the session back to build again, if any.
 */
export class SummarySourceGoneError extends Error {
	override readonly name = "SummarySourceGoneError";
}

/**
 * Generate grounding context for a session message the user picked, with the selected session model, never a hidden
 * fallback model. The request goes out through the session that runs the command (`annotate-summary`,
 * {@link CustomCommandContext.sendFromCommitted}), built from the conversation it has committed. Each build is sent
 * only while the picked entry is still on the session's current branch; once it is gone the summary rejects with
 * {@link SummarySourceGoneError}. After a stale refusal the session builds once more, and a second refusal rejects with
 * its cause (`StaleRequestError`). With no model, no session, or no session entry behind the source, nothing is sent.
 */
export async function generateTextReviewContextSummary(
	ctx: SummaryContext,
	source: Pick<TextReviewSource, "text" | "provenance">,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const model = ctx.model;
	const sendFromCommitted = ctx.sendFromCommitted;
	const entryId = source.provenance?.kind === "session" ? source.provenance.entryId : undefined;
	if (!model || !sendFromCommitted || entryId === undefined) return undefined;

	// The 60 s budget bounds the model, not a human's `/pause`: wait a pause out
	// before arming it.
	await agentPauseGate.dispatchHold(signal)();
	const timeout = AbortSignal.timeout(60_000);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let previous: SessionSend | undefined;
	const message = await sendFromCommitted("annotate-summary", async request => {
		// On the second build: the stale refusal the first one met.
		const refused = previous?.refusal();
		previous = request;
		if (!ctx.sessionManager.getBranch().some(entry => entry.id === entryId)) {
			throw new SummarySourceGoneError(
				`the picked message (entry ${entryId}) is no longer on the session's current branch${refused ? ` (${refused.message})` : ""}`,
				{ cause: refused },
			);
		}
		return request.completeImpl(
			model,
			{
				systemPrompt: [prompt.render(summaryPrompt)],
				messages: [{ role: "user", content: source.text, timestamp: Date.now() }],
			},
			{
				apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
				disableReasoning: true,
				maxTokens: 512,
				// The session's side stream holds the request at the provider boundary
				// under `/pause` too. A pause engaged once the budget runs can still
				// expire it, and the review then has no summary.
				signal: requestSignal,
			},
		);
	});
	if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
	const completion = message.content
		.filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
		.map(part => part.text)
		.join("");
	return normalizeTextReviewContextSummary(completion) || undefined;
}
