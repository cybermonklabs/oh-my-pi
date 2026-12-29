/** Backend plumbing shared by the long-term memory tools (retain, recall, reflect, memory_edit). */
import { logger, toError } from "@oh-my-pi/pi-utils";
import { isHindsightConfigured, loadHindsightConfig } from "../hindsight/config";
import type { HindsightSessionState } from "../hindsight/state";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { MnemopiBankTarget, MnemopiSessionState } from "../mnemopi/state";
import { type BuiltinToolName, callableToolRefs } from "./builtin-names";
import type { ToolSession } from "./registry";

/**
 * A memory tool's description: `render` names each of `names` (by `toolRefs[name]`) only while the session can call
 * it ({@link callableToolRefs}). A tool that names itself lists its own name, so it goes by the name the request
 * offers it by. A render is reused until those tools change. `render` calls `prompt.render` on the template import
 * itself: `gen:prompts` types a template's parameters only from such a literal call.
 */
export function callableToolsDescription(
	names: readonly BuiltinToolName[],
	render: (toolRefs: Readonly<Record<string, string>>) => string,
): (session: ToolSession) => string {
	let key: string | undefined;
	let description = "";
	return session => {
		const toolRefs = callableToolRefs(session, names);
		const next = JSON.stringify(toolRefs);
		if (next !== key) {
			description = render(toolRefs);
			key = next;
		}
		return description;
	};
}

/** Whether the session's memory backend serves retain/recall/reflect: Mnemopi, or a configured Hindsight. */
export function hasRecallBackend(session: ToolSession): boolean {
	const backend = cfgMemoryBackend.get(session.settings);
	if (backend === "mnemopi") return true;
	return backend === "hindsight" && isHindsightConfigured(loadHindsightConfig(session.settings));
}

/** The session's Mnemopi state, or the error a tool reports when it is missing. */
export function requireMnemopi(session: ToolSession): MnemopiSessionState {
	const state = session.getMnemopiSessionState?.();
	if (!state) throw new Error("Mnemopi backend is not initialised for this session.");
	return state;
}

/** The session's Hindsight state, or the error a tool reports when it is missing. */
export function requireHindsight(session: ToolSession): HindsightSessionState {
	const state = session.getHindsightSessionState?.();
	if (!state) throw new Error("Hindsight backend is not initialised for this session.");
	return state;
}

/** Runs a backend call, logging `<op> failed` with `fields` and rethrowing as an Error when it fails. */
export async function logFailure<T>(op: string, fields: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		logger.warn(`${op} failed`, { ...fields, error: String(err) });
		throw toError(err);
	}
}

/** Stores `content` from the `tool` tool as a Mnemopi bank fact in `target` (the scoped bank when omitted). */
export function rememberToolFact(
	state: MnemopiSessionState,
	content: string,
	fact: { tool: "retain" | "learn"; importance: number; context: string | undefined },
	target: MnemopiBankTarget | undefined,
): Promise<string> {
	return state.rememberScoped(
		content,
		{
			source: `coding-agent-${fact.tool}`,
			importance: fact.importance,
			metadata: {
				session_id: state.sessionId,
				cwd: state.session.sessionManager.getCwd(),
				context: fact.context ?? null,
				tool: fact.tool,
			},
			scope: "bank",
			// The stored text is the record. LLM-extracted facts are recalled
			// alone, without who said what or when, and turned records of what
			// someone said into orders ("Instruction: …", "the user's rule: …").
			extract: false,
			extractEntities: true,
			veracity: "tool",
			memoryType: "fact",
		},
		target,
	);
}
