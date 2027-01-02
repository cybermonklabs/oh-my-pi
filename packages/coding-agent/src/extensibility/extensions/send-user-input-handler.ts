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
 *      ACP run through `executeAcpBuiltinSlashCommand`) whose host feature the
 *      host's {@link SlashCommandHost} provides run it with those hooks, the ones
 *      its own typed input gives them; the rest answer `terminal-only`;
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
import { BUILTIN_SLASH_COMMANDS_INTERNAL, lookupBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import type {
	SlashCommandHost,
	SlashCommandHostFeature,
	SlashCommandRuntime,
	SlashCommandSpec,
} from "../../slash-commands/types";
import type { SendUserInputOptions, SendUserInputResult } from "./types";

const SESSION_CHANGED_ERROR = "The session changed while processing extension input.";

/** A built-in slash command, marked with how `sendUserInput` answers it. */
export interface UserInputBuiltinCommand {
	name: string;
	aliases: readonly string[];
	description: string;
	/** True when the relay host cannot run it (see {@link listUserInputBuiltinCommands}), so `sendUserInput` answers `terminal-only`. */
	terminalOnly: boolean;
}

/** The host hooks a {@link SlashCommandSpec.hostFeature} reads. */
type HostFeatureHooks = Pick<
	SlashCommandRuntime,
	"setPlanMode" | "runLoopCommand" | "runGoalCommand" | "startGuidedGoal" | "live"
>;

const HOST_FEATURE_PROVIDED: Record<SlashCommandHostFeature, (hooks: HostFeatureHooks) => boolean> = {
	plan: hooks => hooks.setPlanMode !== undefined,
	loop: hooks => hooks.runLoopCommand !== undefined,
	goal: hooks => hooks.runGoalCommand !== undefined && hooks.startGuidedGoal !== undefined,
	live: hooks => hooks.live !== undefined,
};

const NO_HOST_HOOKS: HostFeatureHooks = {};

/** Whether `sendUserInput` runs `command` through a host with `hooks`: it has a text-mode `handle` whose host feature the hooks provide. */
function relayRuns(
	command: SlashCommandSpec,
	hooks: HostFeatureHooks,
): command is SlashCommandSpec & Required<Pick<SlashCommandSpec, "handle">> {
	if (!command.handle) return false;
	return command.hostFeature === undefined || HOST_FEATURE_PROVIDED[command.hostFeature](hooks);
}

let processUserInputHost: SlashCommandHost | undefined;

/**
 * Record the host that runs `sendUserInput` for the process's own session (the interactive terminal, RPC, ACP or
 * print mode), the one {@link listUserInputBuiltinCommands} describes when it is given no host. Subagent sessions
 * in the same process run relayed input with no host hooks and do not set it.
 */
export function setProcessUserInputHost(host: SlashCommandHost): void {
	processUserInputHost = host;
}

/**
 * Every built-in slash command, for a bridge that offers completion or explains a `terminal-only` answer, marked
 * terminal-only exactly where `sendUserInput` through `host` answers so. Without a host it describes the process's
 * own session (see {@link setProcessUserInputHost}), or a host with no hooks before one is set.
 * A function, not a constant, so importing this module never reads the registry while modules still load.
 */
export function listUserInputBuiltinCommands(
	host: SlashCommandHost | undefined = processUserInputHost,
): UserInputBuiltinCommand[] {
	const hooks = host ?? NO_HOST_HOOKS;
	return BUILTIN_SLASH_COMMANDS_INTERNAL.map(command => ({
		name: command.name,
		aliases: command.aliases ?? [],
		description: command.acpDescription ?? command.description,
		terminalOnly: !relayRuns(command, hooks),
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
): Promise<SendUserInputResult> {
	// The input belongs to the session it was sent to; `/new` or a switch to another session replaces that,
	// and a return to it later is a new activation, not the one the input was sent to.
	// It is checked before each `input` handler, before dispatch, and when the prompt is admitted.
	const sessionId = session.sessionManager.getSessionId();
	const activation = session.sessionActivation;
	const sessionIsCurrent = (): boolean =>
		session.sessionManager.getSessionId() === sessionId && session.sessionActivation === activation;
	const inputIsCurrent = (): boolean => stop?.() === undefined && sessionIsCurrent();
	const assertInputCurrent = (): void => {
		const stopped = stop?.();
		if (stopped) throw stopped;
		if (!sessionIsCurrent()) throw new Error(SESSION_CHANGED_ERROR);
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
			streamingBehavior,
			tag,
			origin: options?.origin,
			inputAdmission: admission,
			prepareInput,
			assertInputCurrent,
		};
		const result = await submitUserInput(session, text, route, host, inputIsCurrent);
		return admission?.withdrawn ? { handled: "withdrawn" } : result;
	} catch (error) {
		if (admission?.withdrawn) return { handled: "withdrawn" };
		throw error;
	} finally {
		admission?.finish();
	}
}

/**
 * Waits for a prompt or skill to be sent. One that an abort drops counts as sent, as typed input that loses its turn
 * does; one that the session refuses because it is being replaced, reloaded or closed rejects.
 */
async function sentToSession(session: AgentSession, sending: Promise<boolean>): Promise<boolean> {
	try {
		return await sending;
	} catch (error) {
		if (!(error instanceof PromptDroppedError)) throw error;
		if (session.isSessionTransitioning || session.isDisposed) throw new Error(SESSION_CHANGED_ERROR);
		return true;
	}
}

async function submitUserInput(
	session: AgentSession,
	text: string,
	route: UserInputRoute,
	host: SlashCommandHost | undefined,
	inputIsCurrent: () => boolean,
): Promise<SendUserInputResult> {
	route.assertInputCurrent();
	// The ingress hook RPC's `prompt` and interactive Enter run before anything else; a handler that
	// forwards input through `sendUserInput` tells its own calls apart by `source`.
	const runner = session.extensionRunner;
	if (runner?.hasHandlers("input")) {
		const admission = route.inputAdmission;
		// Checked before each handler: a handler that outlasts the input's session, or the host, hands it to no other.
		const input = await runner.emitInput(
			text,
			undefined,
			"extension",
			() => admission?.withdrawn === true || !inputIsCurrent(),
		);
		if (admission?.withdrawn) return { handled: "withdrawn" };
		// Never answer for, or run the input in, the session that replaced its own.
		route.assertInputCurrent();
		if (input.handled) return { handled: "command" };
		if (input.text !== undefined) text = input.text;
		route.images = input.images;
	}
	if (!text.trim() && !route.images?.length) return { handled: "command" };

	const skill = resolveRpcSkillInvocation(session, text);
	if (skill) {
		trackLiveQueue(session, route);
		await sentToSession(session, runRpcSkillCommand(session, skill, route));
		return { handled: "skill" };
	}

	const parsed = parseSlashCommand(text);
	const builtin = parsed ? lookupBuiltinSlashCommand(parsed.name) : undefined;
	if (parsed && builtin) {
		// The same text-mode `handle` `executeAcpBuiltinSlashCommand` runs for RPC and ACP; that module is
		// not imported here because the action builders load this one while the registry initializes.
		if (!relayRuns(builtin, host ?? NO_HOST_HOOKS)) return { handled: "terminal-only" };
		const commandHost = host ?? headlessSlashCommandHost(session);
		// A built-in command can have side effects as soon as its handler begins.
		route.inputAdmission?.finish();
		route.inputAdmission = undefined;
		const printed: string[] = [];
		const result = await builtin.handle(parsed, {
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
		});
		const output = printed.length > 0 ? { output: printed.join("\n") } : undefined;
		if (result && "prompt" in result) {
			trackLiveQueue(session, route);
			// An abort that drops the prompt still answers `prompt`, as a typed prompt that loses its turn does.
			await sentToSession(session, session.prompt(result.prompt, { ...route, typedText: text, throwOnDrop: true }));
			return { handled: "prompt", ...output };
		}
		// `/retry` and the like start a turn without submitting a message; hosts must not treat it as local.
		const agentInvoked = result?.agentInvoked === true ? { agentInvoked: true } : undefined;
		return { handled: "command", ...agentInvoked, ...output };
	}

	trackLiveQueue(session, route);
	const submitted = await sentToSession(session, session.prompt(text, { ...route, throwOnDrop: true }));
	// The outer admission converts a withdrawn prompt separately from locally handled commands.
	return { handled: submitted ? "prompt" : "command" };
}
