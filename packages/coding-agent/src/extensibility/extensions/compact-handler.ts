/**
 * Helper for wiring the `compact` action of an {@link ExtensionContext}.
 *
 * Extension-facing APIs accept `string | CompactOptions`, but `AgentSession.compact`
 * takes two positional arguments `(instructions, options)`. This helper splits the
 * union so the same adapter can be reused by print-mode, rpc-mode, ACP and the executor.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import type { ManualPass } from "../../session/agent-session-types";
import { findCompactMode } from "../../session/compact-modes";
import type { CompactOptions } from "./types";

interface CompactableSession {
	beginManualPass(kind: "compact", initiator: "extension", options?: { signal?: AbortSignal }): ManualPass;
	compact(instructions?: string, options?: CompactOptions & { pass?: ManualPass }): Promise<unknown>;
}

/**
 * An extension's `ctx.compact()` where no terminal runs it (print, RPC, ACP, subagents). The compaction takes the
 * session's maintenance record as the extension's at the call, before anything else runs, and the extension's
 * `signal` cancels it; a busy or disposed session, or a signal that already aborted, refuses it there.
 */
export async function runExtensionCompact(
	session: CompactableSession,
	instructionsOrOptions: string | CompactOptions | undefined,
): Promise<void> {
	const instructions = typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined;
	const given: CompactOptions =
		instructionsOrOptions && typeof instructionsOrOptions === "object" ? instructionsOrOptions : {};
	const { signal, ...options } = given;
	// A refusal that needs no record comes first and touches nothing: a mode that makes no summary, given focus.
	const mode = options.mode ? findCompactMode(options.mode) : undefined;
	if (mode?.rejectsFocus && (instructions || options.internalGuidance)) {
		throw new Error(`/compact ${mode.name} does not take focus instructions.`);
	}
	const pass = session.beginManualPass("compact", "extension", signal ? { signal } : undefined);
	try {
		await session.compact(instructions, { ...options, pass });
	} finally {
		// A pass the session never took up (the call failed before it) frees the session.
		pass.abandonIfUnclaimed();
	}
}

interface SetModelCapableSession {
	modelRegistry: { getApiKey(model: Model): Promise<string | undefined> };
	setModel(model: Model): Promise<unknown>;
}

/**
 * Helper for wiring the `setModel` action of an {@link ExtensionContext}.
 *
 * Returns false when no API key is available for the requested model.
 */
export async function runExtensionSetModel(session: SetModelCapableSession, model: Model): Promise<boolean> {
	const key = await session.modelRegistry.getApiKey(model);
	if (!key) return false;
	await session.setModel(model);
	return true;
}
