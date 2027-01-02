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
 *      {@link SlashCommandHost}, the hooks its own typed input gives them, when
 *      the host has the hook it reads; the rest answer `terminal-only`;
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
	GoalCommandOptions,
	GuidedGoalKickoff,
	SlashCommandHost,
	SlashCommandRuntime,
	SlashCommandSpec,
} from "../../slash-commands/types";
import type { SendUserInputOptions, SendUserInputResult } from "./types";
import { currentUserInputRelayHooks, type UserInputRelayHook, type UserInputRelayHooks } from "./user-input-scope";

const SESSION_CHANGED_ERROR = "The session changed while processing extension input.";

/** A built-in slash command, marked with how `sendUserInput` answers it. */
export interface UserInputBuiltinCommand {
	name: string;
	aliases: readonly string[];
	description: string;
	/** True when `sendUserInput` in the calling extension's session answers `terminal-only` for it. */
	terminalOnly: boolean;
}

const RELAY_HOOKS: readonly UserInputRelayHook[] = [
	"setPlanMode",
	"runLoopCommand",
	"runGoalCommand",
	"startGuidedGoal",
	"live",
];

/** The relay hooks `host` has, for the session whose `sendUserInput` runs built-ins with it. */
export function userInputRelayHooks(
	host: Pick<SlashCommandRuntime, UserInputRelayHook> | undefined,
): UserInputRelayHooks {
	return new Set(RELAY_HOOKS.filter(hook => host?.[hook] !== undefined));
}

/** The host hook `command`'s text-mode `handle` reads, when it needs one. */
function relayHook(command: SlashCommandSpec): UserInputRelayHook | undefined {
	switch (command.hostFeature) {
		case undefined:
			return undefined;
		case "plan":
			return "setPlanMode";
		case "loop":
			return "runLoopCommand";
		case "goal":
			return command.name === "guided-goal" ? "startGuidedGoal" : "runGoalCommand";
		case "live":
			return "live";
	}
}

/** Whether `sendUserInput` runs `command` through a host with `relayHooks`: it has a text-mode `handle` and the host has the hook it reads. */
function relayRuns(
	command: SlashCommandSpec,
	relayHooks: UserInputRelayHooks,
): command is SlashCommandSpec & Required<Pick<SlashCommandSpec, "handle">> {
	if (!command.handle) return false;
	const hook = relayHook(command);
	return hook === undefined || relayHooks.has(hook);
}

/**
 * Every built-in slash command, for a bridge that offers completion or explains a `terminal-only` answer, marked
 * terminal-only exactly where `sendUserInput` answers so in the session whose extension calls it: from its factory,
 * its handlers and the work they start. Outside extension code no session is known, and it lists each
 * host-feature command terminal-only.
 * A function, not a constant, so importing this module never reads the registry while modules still load.
 */
export function listUserInputBuiltinCommands(): UserInputBuiltinCommand[] {
	const relayHooks = currentUserInputRelayHooks();
	return BUILTIN_SLASH_COMMANDS_INTERNAL.map(command => ({
		name: command.name,
		aliases: command.aliases ?? [],
		description: command.acpDescription ?? command.description,
		terminalOnly: !relayRuns(command, relayHooks),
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
	goalAbortGeneration?: number;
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
			goalAbortGeneration: host?.goalAbortGeneration?.(),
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
		if (!relayRuns(builtin, userInputRelayHooks(host))) return { handled: "terminal-only" };
		const commandHost = host ?? headlessSlashCommandHost(session);
		const runGoalCommand = builtin.name === "goal" ? commandHost.runGoalCommand : undefined;
		const startGuidedGoal = builtin.name === "guided-goal" ? commandHost.startGuidedGoal : undefined;
		const goalInput: GoalCommandOptions | undefined =
			runGoalCommand || startGuidedGoal
				? {
						abortGeneration: route.goalAbortGeneration,
						assertCurrent: () => {
							route.assertInputCurrent();
							if (route.inputAdmission?.withdrawn) throw new Error("The goal command was withdrawn.");
						},
						onGoalCommitted: () => {
							route.inputAdmission ??= route.prepareInput?.(false);
							route.inputAdmission?.markTaken();
						},
					}
				: undefined;
		if (goalInput) {
			trackLiveQueue(session, route);
		} else {
			// A built-in command can have side effects as soon as its handler begins.
			route.inputAdmission?.finish();
			route.inputAdmission = undefined;
		}
		let releaseGoalFirstTurn: (() => void) | undefined;
		using _firstTurnReservation = { [Symbol.dispose]: () => releaseGoalFirstTurn?.() };
		let guidedKickoff: GuidedGoalKickoff | undefined;
		let kickoffSent = false;
		await using _guidedKickoff = {
			[Symbol.asyncDispose]: async () => {
				if (!kickoffSent) await guidedKickoff?.dropped();
			},
		};
		const printed: string[] = [];
		const result = await builtin.handle(parsed, {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: session.sessionManager.getCwd(),
			...commandHost,
			runGoalCommand: runGoalCommand
				? (args, goalOptions) =>
						runGoalCommand(args, {
							...goalOptions,
							...goalInput,
							onFirstTurnReserved: release => {
								releaseGoalFirstTurn = release;
							},
						})
				: undefined,
			startGuidedGoal: startGuidedGoal
				? (initial, goalOptions) =>
						startGuidedGoal(initial, {
							...goalOptions,
							...goalInput,
							onGuidedKickoff: kickoff => {
								guidedKickoff = kickoff;
							},
						})
				: undefined,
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
			const kickoff = guidedKickoff;
			const sending = session.prompt(result.prompt, {
				...route,
				typedText: text,
				throwOnDrop: true,
				...(goalInput
					? { isCurrent: () => commandHost.goalAbortGeneration?.() === route.goalAbortGeneration }
					: {}),
				...(releaseGoalFirstTurn ? { expandPromptTemplates: false, onPromptAdmitted: releaseGoalFirstTurn } : {}),
				...(kickoff
					? {
							onInputSettled: (reached: boolean) => {
								if (!reached) void kickoff.dropped();
							},
						}
					: {}),
			});
			// An abort that drops the prompt still answers `prompt`, as a typed prompt that loses its turn does.
			await sentToSession(
				session,
				sending.then(sent => {
					kickoffSent = sent;
					return sent;
				}),
			);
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
