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
import {
	bindInputLifetime,
	captureInputLifetime,
	extensionInputFor,
	type InputLifetime,
	InputSessionChangedError,
	runWithExtensionInput,
} from "../../session/input-lifetime";
import { BUILTIN_SLASH_COMMANDS_INTERNAL, lookupBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import type { SlashCommandHost, SlashCommandRuntime } from "../../slash-commands/types";
import type { SendUserInputOptions, SendUserInputResult } from "./types";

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

type UserInputTracking = Pick<PromptOptions, "onPromptQueued"> & Pick<SlashCommandRuntime, "trackScheduledAgentWork">;

type UserInputRoute = Pick<PromptOptions, "tag" | "origin" | "inputAdmission" | "prepareInput" | "images"> &
	UserInputTracking & {
		streamingBehavior: NonNullable<PromptOptions["streamingBehavior"]>;
		assertInputCurrent: () => void;
	};

/** Whether input sent now waits before it runs: behind a run, or for a plugin reload or a project move. */
function inputWaits(session: AgentSession): boolean {
	return session.hasRunInProgress || session.isInputBlocked;
}

function trackLiveQueue(session: AgentSession, route: UserInputRoute): void {
	if (!route.inputAdmission && inputWaits(session)) {
		route.inputAdmission = route.prepareInput?.(true);
	}
}

/**
 * Run `text` in `session` as typed input; see {@link ExtensionAPI.sendUserInput}. `host` is the
 * {@link SlashCommandHost} the host's own typed input passes to built-ins, so a built-in's output, title
 * and config changes reach the host's client as they do when typed there. Once `stop` returns a reason (a
 * host that is shutting down, or past its time limit), the input stops before its next step and the call
 * rejects with that reason.
 */
export async function sendSessionUserInput(
	session: AgentSession,
	text: string,
	options?: SendUserInputOptions,
	host?: SlashCommandHost,
	stop?: () => Error | undefined,
	tracking?: UserInputTracking,
): Promise<SendUserInputResult> {
	const expectedSessionId = options?.expectedSessionId;
	const inherited = extensionInputFor(session.sessionManager);
	const sessionId = session.sessionManager.getSessionId();
	if (expectedSessionId !== undefined && expectedSessionId !== sessionId) {
		throw new InputSessionChangedError();
	}
	const activation = session.sessionActivation;
	const sessionIsCurrent = (): boolean =>
		session.sessionManager.getSessionId() === sessionId && session.sessionActivation === activation;
	const lifetime = captureInputLifetime(
		session.sessionManager,
		() => stop?.() === undefined && sessionIsCurrent() && inherited?.isCurrent() !== false,
	);
	const assertInputCurrent = (): void => {
		const stopped = stop?.();
		if (stopped) throw stopped;
		if (!sessionIsCurrent() || !lifetime.ownsJournal() || inherited?.isCurrent() === false) {
			throw new InputSessionChangedError();
		}
	};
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
	if (prepareInput && inputWaits(session)) prepareInput(true);
	try {
		// Keep the origin read inside admission cleanup in case its getter throws.
		const route: UserInputRoute = {
			...tracking,
			streamingBehavior,
			tag,
			origin: options?.origin,
			inputAdmission: admission,
			prepareInput,
			assertInputCurrent,
		};
		const result = await submitUserInput(session, text, route, host, lifetime, inherited !== undefined);
		return admission?.withdrawn ? { handled: "withdrawn" } : result;
	} catch (error) {
		if (admission?.withdrawn) return { handled: "withdrawn" };
		if (error instanceof PromptDroppedError) assertInputCurrent();
		throw error;
	} finally {
		admission?.finish();
	}
}

/**
 * Waits for a prompt or skill to be sent. One that an abort drops counts as sent, as typed input that loses its turn
 * does. One that the session refuses because it is being replaced, reloaded or closed rejects, and so does one whose
 * session or journal no longer owns it: `inputIsWanted` throws for that. A drop of a withdrawn input resolves false.
 */
async function sentToSession(
	session: AgentSession,
	sending: Promise<boolean>,
	inputIsWanted: () => boolean,
): Promise<boolean> {
	try {
		return await sending;
	} catch (error) {
		if (!(error instanceof PromptDroppedError)) throw error;
		if (!inputIsWanted()) return false;
		if (session.isSessionTransitioning || session.isDisposed) throw new InputSessionChangedError();
		return true;
	}
}

async function submitUserInput(
	session: AgentSession,
	text: string,
	route: UserInputRoute,
	host: SlashCommandHost | undefined,
	lifetime: InputLifetime,
	relayed: boolean,
): Promise<SendUserInputResult> {
	const inputIsWanted = () => {
		if (route.inputAdmission?.withdrawn) return false;
		route.assertInputCurrent();
		if (!lifetime.isCurrent()) throw new InputSessionChangedError();
		return true;
	};
	if (lifetime.selectionPending) {
		// Input sent while its session is being left is refused at once. Only input that a hook of an earlier
		// submission relays waits for the selection, with the submission it came from.
		if (!relayed) {
			route.assertInputCurrent();
			throw new InputSessionChangedError();
		}
		await lifetime.waitForSelection();
	}
	if (!inputIsWanted()) return { handled: "withdrawn" };
	// The ingress hook RPC's `prompt` and interactive Enter run before anything else; a handler that
	// forwards input through `sendUserInput` tells its own calls apart by `source`.
	const runner = session.extensionRunner;
	if (runner?.hasHandlers("input")) {
		const admission = route.inputAdmission;
		let interrupted = false;
		const input = await runWithExtensionInput(lifetime, () =>
			runner.emitInput(text, undefined, "extension", () => {
				if (admission?.withdrawn) return (interrupted = true);
				return lifetime.selectionPending ?? (interrupted ||= !lifetime.isCurrent());
			}),
		);
		if (lifetime.selectionPending) await lifetime.waitForSelection();
		if (!inputIsWanted()) return { handled: "withdrawn" };
		if (interrupted) throw new InputSessionChangedError();
		if (input.handled) return { handled: "command" };
		if (input.text !== undefined) text = input.text;
		route.images = input.images;
	}
	await lifetime.waitForSelection();
	if (!inputIsWanted()) return { handled: "withdrawn" };
	if (!text.trim() && !route.images?.length) return { handled: "command" };

	const skill = resolveRpcSkillInvocation(session, text);
	if (skill) {
		trackLiveQueue(session, route);
		const submitted = await sentToSession(
			session,
			runRpcSkillCommand(session, skill, bindInputLifetime({ ...route, throwOnDrop: true }, lifetime)),
			inputIsWanted,
		);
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
			trackScheduledAgentWork: route.trackScheduledAgentWork,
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
			// An abort that drops the prompt still answers `prompt`, as a typed prompt that loses its turn does.
			const submitted = await sentToSession(
				session,
				session.prompt(
					result.prompt,
					bindInputLifetime({ ...route, typedText: text, throwOnDrop: true }, lifetime),
				),
				inputIsWanted,
			);
			if (!submitted && !inputIsWanted()) return { handled: "withdrawn" };
			return { handled: "prompt", ...output };
		}
		// `/retry` and the like start a turn without submitting a message; hosts must not treat it as local.
		const agentInvoked = result?.agentInvoked === true ? { agentInvoked: true } : undefined;
		return { handled: "command", ...agentInvoked, ...output };
	}

	trackLiveQueue(session, route);
	const submitted = await sentToSession(
		session,
		session.prompt(text, bindInputLifetime({ ...route, throwOnDrop: true }, lifetime)),
		inputIsWanted,
	);
	if (!submitted && !inputIsWanted()) return { handled: "withdrawn" };
	// The outer admission converts a withdrawn prompt separately from locally handled commands.
	return { handled: submitted ? "prompt" : "command" };
}
