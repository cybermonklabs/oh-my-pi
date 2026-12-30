/**
 * Helper for wiring the `sendUserInput` action of {@link ExtensionAPI}.
 *
 * Runs text the way the RPC mode runs a `prompt` command, shared by the
 * interactive UI, ACP and `initializeExtensions` (print, RPC and subagents),
 * in this order:
 *   1. extension `input` handlers, with `source: "extension"`: one can consume
 *      the text (answered `command`) or rewrite it and add images, as for typed
 *      input;
 *   2. `/skill:<name>` through the RPC skill invocation (`resolveRpcSkillInvocation`
 *      and `runRpcSkillCommand`);
 *   3. built-in slash commands: those with a text-mode `handle` (the ones RPC and
 *      ACP run through `executeAcpBuiltinSlashCommand`) run it with the host's
 *      {@link SlashCommandHost}, the hooks its own typed input gives them; the
 *      TUI-only rest answer `terminal-only`;
 *   4. everything else goes through `session.prompt()`, which runs extension and
 *      custom commands, expands file slash commands and templates, and sends any
 *      other text, a slash text no command names included, to the model.
 *
 * Unlike typed input, the answer says what happened, so a bridge that forwards
 * a person's text can report a refusal instead of guessing.
 */
import { resolveRpcSkillInvocation, runRpcSkillCommand } from "../../modes/rpc/rpc-skill-invocation";
import { type AgentSession, PromptDroppedError } from "../../session/agent-session";
import type { PromptOptions } from "../../session/agent-session-types";
import { bindInputLifetime, captureInputLifetime, type InputLifetime } from "../../session/input-lifetime";
import { BUILTIN_SLASH_COMMANDS_INTERNAL, lookupBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import type { SlashCommandHost, SlashCommandRuntime } from "../../slash-commands/types";
import type { SendUserInputOptions, SendUserInputResult } from "./types";

const SESSION_CHANGED_ERROR = "The session changed while processing extension input.";

/** A built-in slash command, marked with how `sendUserInput` answers it. */
export interface UserInputBuiltinCommand {
	name: string;
	aliases: readonly string[];
	description: string;
	/** True when only the interactive terminal runs it, so `sendUserInput` answers `terminal-only`. */
	terminalOnly: boolean;
}

/**
 * Every built-in slash command, for a bridge that offers completion or explains a `terminal-only` answer.
 * A function, not a constant, so importing this module never reads the registry while modules still load.
 */
export function listUserInputBuiltinCommands(): UserInputBuiltinCommand[] {
	return BUILTIN_SLASH_COMMANDS_INTERNAL.map(command => ({
		name: command.name,
		aliases: command.aliases ?? [],
		description: command.acpDescription ?? command.description,
		terminalOnly: command.handle === undefined,
	}));
}

/**
 * Hooks for a host with no client to report to (print mode, subagents, an SDK embedder that passes none):
 * a built-in's output only returns to the extension, and plugin reload refreshes the session alone. A host
 * that keeps a live MCP manager (print mode) passes its `/mcp` hooks, as its own typed built-ins get them.
 */
export function headlessSlashCommandHost(
	session: AgentSession,
	mcp?: Pick<SlashCommandHost, "mcpManager" | "reconnectMcpServer">,
): SlashCommandHost {
	return {
		output: () => {},
		// Nothing to re-advertise to; `refreshSkillsAndCommands()` still fires `subscribeCommandMetadataChanged`.
		refreshCommands: () => {},
		reloadPlugins: restartExtensions => session.reloadSources(restartExtensions),
		...mcp,
	};
}

type UserInputRoute = Pick<PromptOptions, "tag" | "origin" | "inputAdmission" | "prepareInput" | "images"> & {
	streamingBehavior: NonNullable<PromptOptions["streamingBehavior"]>;
};

function trackLiveQueue(session: AgentSession, route: UserInputRoute): void {
	if (!route.inputAdmission && session.hasRunInProgress) {
		route.inputAdmission = route.prepareInput?.(true);
	}
}

/**
 * Run `text` in `session` as typed input; see {@link ExtensionAPI.sendUserInput}. `host` is the
 * {@link SlashCommandHost} the host's own typed input passes to built-ins, so a built-in's output, title
 * and config changes reach the host's client as they do when typed there.
 */
export async function sendSessionUserInput(
	session: AgentSession,
	text: string,
	options?: SendUserInputOptions,
	host?: SlashCommandHost,
): Promise<SendUserInputResult> {
	const expectedSessionId = options?.expectedSessionId;
	if (expectedSessionId !== undefined && expectedSessionId !== session.sessionManager.getSessionId()) {
		throw new Error(SESSION_CHANGED_ERROR);
	}
	const lifetime = captureInputLifetime(session.sessionManager);
	const streamingBehavior = options?.deliverAs ?? "steer";
	const tag = options?.tag;
	let admission: PromptOptions["inputAdmission"];
	const prepareInput: PromptOptions["prepareInput"] =
		tag === undefined
			? undefined
			: queueBound => {
					admission = session.createQueuedInputAdmission(tag, streamingBehavior);
					if (queueBound) admission.track();
					return admission;
				};
	if (prepareInput && session.hasRunInProgress) prepareInput(true);
	try {
		// Keep the origin read inside admission cleanup in case its getter throws.
		const route: UserInputRoute = {
			streamingBehavior,
			tag,
			origin: options?.origin,
			inputAdmission: admission,
			prepareInput,
		};
		const result = await submitUserInput(session, text, route, host, lifetime);
		return admission?.withdrawn ? { handled: "withdrawn" } : result;
	} catch (error) {
		if (admission?.withdrawn) return { handled: "withdrawn" };
		if (error instanceof PromptDroppedError && !lifetime.ownsJournal()) throw new Error(SESSION_CHANGED_ERROR);
		throw error;
	} finally {
		admission?.finish();
	}
}

async function submitUserInput(
	session: AgentSession,
	text: string,
	route: UserInputRoute,
	host: SlashCommandHost | undefined,
	lifetime: InputLifetime,
): Promise<SendUserInputResult> {
	const inputIsWanted = () => {
		if (route.inputAdmission?.withdrawn) return false;
		if (!lifetime.isCurrent()) throw new Error(SESSION_CHANGED_ERROR);
		return true;
	};
	if (!lifetime.isCurrent()) {
		await lifetime.waitForSelection();
		if (!inputIsWanted()) return { handled: "withdrawn" };
	}
	// The ingress hook RPC's `prompt` and interactive Enter run before anything else; a handler that
	// forwards input through `sendUserInput` tells its own calls apart by `source`.
	const runner = session.extensionRunner;
	if (runner?.hasHandlers("input")) {
		const admission = route.inputAdmission;
		let interrupted = false;
		const input = await runner.emitInput(text, undefined, "extension", () => {
			if (admission?.withdrawn) return (interrupted = true);
			return lifetime.selectionPending ?? (interrupted ||= !lifetime.isCurrent());
		});
		if (admission?.withdrawn) return { handled: "withdrawn" };
		if (input.handled) return { handled: "command" };
		if (interrupted) throw new Error(SESSION_CHANGED_ERROR);
		if (input.text !== undefined) text = input.text;
		route.images = input.images;
	}
	await lifetime.waitForSelection();
	if (!inputIsWanted()) return { handled: "withdrawn" };
	if (!text.trim() && !route.images?.length) return { handled: "command" };

	const skill = resolveRpcSkillInvocation(session, text);
	if (skill) {
		trackLiveQueue(session, route);
		const submitted = await runRpcSkillCommand(session, skill, bindInputLifetime(route, lifetime));
		if (!submitted && !inputIsWanted()) return { handled: "withdrawn" };
		return { handled: "skill" };
	}

	const parsed = parseSlashCommand(text);
	const builtin = parsed ? lookupBuiltinSlashCommand(parsed.name) : undefined;
	if (parsed && builtin) {
		// The same text-mode `handle` `executeAcpBuiltinSlashCommand` runs for RPC and ACP; that module is
		// not imported here because the action builders load this one while the registry initializes.
		if (!builtin.handle) return { handled: "terminal-only" };
		const commandHost = host ?? headlessSlashCommandHost(session);
		// A built-in command can have side effects as soon as its handler begins.
		route.inputAdmission?.finish();
		route.inputAdmission = undefined;
		const printed: string[] = [];
		const runtime: SlashCommandRuntime = {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: session.sessionManager.getCwd(),
			...commandHost,
			// The caller's origin overrides the typed-input host's origin.
			origin: route.origin,
			output: (line, status) => {
				printed.push(line);
				return commandHost.output(line, status);
			},
			warn: commandHost.warn
				? line => {
						printed.push(line);
						commandHost.warn?.(line);
					}
				: undefined,
			report: commandHost.report
				? (title, text) => {
						printed.push(text);
						commandHost.report?.(title, text);
					}
				: undefined,
		};
		const result = await builtin.handle(parsed, bindInputLifetime(runtime, lifetime));
		const output = printed.length > 0 ? { output: printed.join("\n") } : undefined;
		if (result && "prompt" in result) {
			await lifetime.waitForSelection();
			if (!inputIsWanted()) return { handled: "withdrawn" };
			trackLiveQueue(session, route);
			await session.prompt(
				result.prompt,
				bindInputLifetime({ ...route, typedText: text, throwOnDrop: true }, lifetime),
			);
			return { handled: "prompt", ...output };
		}
		// `/retry` and the like start a turn without submitting a message; hosts must not treat it as local.
		const agentInvoked = result?.agentInvoked === true ? { agentInvoked: true } : undefined;
		return { handled: "command", ...agentInvoked, ...output };
	}

	trackLiveQueue(session, route);
	const submitted = await session.prompt(text, bindInputLifetime({ ...route, throwOnDrop: true }, lifetime));
	// The outer admission converts a withdrawn prompt separately from locally handled commands.
	return { handled: submitted ? "prompt" : "command" };
}
