/**
 * Shared extension runtime wiring for print and RPC modes.
 *
 * Both modes initialize the extension runner with the same action handlers
 * that delegate to the {@link AgentSession}. Only error reporting, shutdown
 * behavior, and UI context differ between callers — those stay as
 * caller-supplied hooks.
 */
import * as path from "node:path";
import { toError } from "@oh-my-pi/pi-utils";
import { runExtensionCompact, runExtensionSetModel } from "../extensibility/extensions/compact-handler";
import { getSessionSlashCommands } from "../extensibility/extensions/get-commands-handler";
import { sendSessionUserInput } from "../extensibility/extensions/send-user-input-handler";
import type {
	ExtensionActions,
	ExtensionAgentInfo,
	ExtensionError,
	ExtensionMode,
	ExtensionUIContext,
} from "../extensibility/extensions/types";
import { sendOperatorMessage } from "../registry/agent-chat";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	bareAgentId,
	collectAgentFamily,
	MAIN_AGENT_ID,
} from "../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import { computeSessionContextBreakdownWithSavings } from "../session/context-usage-runtime";
import type { SlashCommandHost } from "../slash-commands/types";
import { USER_INTERRUPT_LABEL } from "../session/messages";

function toExtensionAgentInfo(ref: AgentRef): ExtensionAgentInfo {
	return {
		id: ref.id,
		status: ref.status,
		kind: ref.kind,
		...(ref.sessionFile === null ? {} : { sessionFile: ref.sessionFile }),
	};
}

/**
 * The `pi.agents` actions of `session`, limited to its own agent and that agent's registry descendants: a subagent's
 * name is unique only within its session's tree, and a host can run several top-level sessions in one process (ACP).
 *
 * The actions stay installed across `/new` and a session switch, so they read the session's transcript on each call.
 */
export function createExtensionAgentActions(
	session: Pick<AgentSession, "getAgentId" | "sessionManager">,
): Required<Pick<ExtensionActions, "agentsList" | "agentsGet" | "agentsEnsureLive" | "agentsPrompt">> {
	const registry = AgentRegistry.global();
	const ownAgentId = (): string => session.getAgentId() ?? MAIN_AGENT_ID;
	const isOwnSessionFile = (file: string): boolean => {
		const own = session.sessionManager.getSessionFile();
		return own !== undefined && path.resolve(file) === path.resolve(own);
	};
	const familyRefs = (): AgentRef[] => {
		const family = collectAgentFamily(registry, ownAgentId());
		return registry.list().filter(ref => family.has(ref.id));
	};
	/**
	 * The agent `id` names. An agent of an earlier transcript stays in the family after `/new` or a switch and can hold
	 * the bare name, so an agent of that name in the current transcript's tree comes first.
	 */
	const resolve = (id: string): AgentRef | undefined => {
		const refs = familyRefs();
		const named = refs.filter(ref => bareAgentId(ref.id, ref.parentId) === id);
		const sessionFile = session.sessionManager.getSessionFile();
		return (
			(sessionFile === undefined ? undefined : named.find(ref => isSessionTreeRef(ref, sessionFile))) ??
			refs.find(ref => ref.id === id) ??
			named[0]
		);
	};
	const notVisible = (id: string): Error => new Error(`Agent "${id}" is not visible to this session.`);
	return {
		agentsList: () => familyRefs().map(toExtensionAgentInfo),
		agentsGet: id => {
			const ref = resolve(id);
			return ref && toExtensionAgentInfo(ref);
		},
		agentsEnsureLive: async (id, options) => {
			const parentSessionFile = options?.parentSessionFile;
			// Only this session's own transcript: a scan of any other would add that session's agents to this family.
			if (parentSessionFile !== undefined && isOwnSessionFile(parentSessionFile)) {
				const known = resolve(id);
				if (!known || !isSessionTreeRef(known, parentSessionFile)) {
					await registerPersistedSubagents(registry, parentSessionFile, {
						rootParentId: ownAgentId(),
						shouldContinue: () => isOwnSessionFile(parentSessionFile),
						storage: session.sessionManager.getStorage(),
					});
					// The session moved on during the scan: the reviver reads the live session, so it would reopen an
					// agent the caller named by the transcript that was left in the next session's directory and settings.
					if (!isOwnSessionFile(parentSessionFile)) throw notVisible(id);
				}
			}
			const target = resolve(id);
			if (!target) throw notVisible(id);
			await AgentLifecycleManager.global().ensureLive(target.id);
			const live = registry.get(target.id);
			if (!live) throw new Error(`agent ${id} not in registry after revive`);
			return toExtensionAgentInfo(live);
		},
		agentsPrompt: async (id, text, options) => {
			const target = resolve(id);
			if (!target) throw notVisible(id);
			await sendOperatorMessage(target.id, text, {
				lifecycle: AgentLifecycleManager.global(),
				prompt: (live, body) =>
					live.prompt(body, { streamingBehavior: options?.deliverAs ?? "steer", throwOnDrop: true }),
			});
		},
	};
}

/** Action name for an extension-originated send failure. */
export type ExtensionSendAction = "extension_send" | "extension_send_user";

export interface InitializeExtensionsOptions {
	/** Reports an error thrown by an extension-initiated send. */
	reportSendError: (action: ExtensionSendAction, error: Error) => void;
	/** Reports a runtime error surfaced through {@link ExtensionRunner.onError}. */
	reportRuntimeError: (error: ExtensionError) => void;
	/** Optional shutdown hook (rpc mode signals its loop; print mode is a no-op). */
	onShutdown?: () => void;
	/** Pi-compatible mode exposed to extension contexts. Defaults to `"print"`. */
	mode?: ExtensionMode;
	/** Optional UI context (rpc supplies one; print runs headless). */
	uiContext?: ExtensionUIContext;
	/** Optional lifecycle hook for extension-originated messages that can start an agent turn. */
	markAgentInvokingMessage?: () => void;
	/** Optional lifecycle hook for extension-originated sends whose success/failure determines turn ownership. */
	trackAgentInvokingMessage?: (task: Promise<unknown>) => void;
	/** Optional observer of every extension-originated send, turn-triggering or not. */
	trackExtensionSend?: (task: Promise<unknown>) => void;
	/** Optional filter applied to tool names an extension activates. */
	filterActiveTools?: (toolNames: string[]) => string[];
	/**
	 * Optional wrapper around extension-initiated session changes (new, branch,
	 * navigate, switch, reload), so the host can quiesce and reattach its own per-session
	 * state exactly as it does for its own session-change commands.
	 * `detachesRun` is true for changes that stop the running agent (new, switch);
	 * branch and navigation leave a live run streaming to its normal end.
	 */
	wrapSessionChange?: <T extends { cancelled: boolean }>(
		change: () => Promise<T>,
		options: { detachesRun: boolean },
	) => Promise<T>;
	/**
	 * How the built-ins an extension runs through `sendUserInput` reach the host's client: the
	 * {@link SlashCommandHost} the host's own typed input passes them (RPC; print mode passes the
	 * headless host with its MCP hooks). Omitted (subagents), a built-in's output only returns to the
	 * extension.
	 */
	slashCommandHost?: SlashCommandHost;
	/**
	 * Undefined while input may run. Once it returns a reason, each `sendUserInput` call still pending stops
	 * before its next step (no later `input` handler, no dispatch, no admission past a plugin reload) and
	 * rejects with that reason. Called at each step, so it can read the clock.
	 */
	sendUserInputStop?: () => Error | undefined;
}

/**
 * Initialize the session's extension runner with the standard action set
 * shared by non-interactive modes, then emit `session_start`.
 *
 * No-op when the session was constructed without an extension runner.
 */
export async function initializeExtensions(session: AgentSession, options: InitializeExtensionsOptions): Promise<void> {
	const runner = session.extensionRunner;
	if (!runner) return;

	const {
		reportSendError,
		reportRuntimeError,
		onShutdown,
		mode = "print",
		uiContext,
		markAgentInvokingMessage,
		trackAgentInvokingMessage,
		trackExtensionSend,
		filterActiveTools,
		wrapSessionChange = change => change(),
		slashCommandHost,
		sendUserInputStop,
	} = options;
	const shutdown = onShutdown ?? (() => {});

	runner.initialize(
		// ExtensionActions
		{
			sendMessage: (message, sendOptions) => {
				const sendTask = session.sendCustomMessage(message, sendOptions);
				trackExtensionSend?.(sendTask);
				if (sendOptions?.triggerTurn || sendOptions?.deliverAs === "aside") {
					// sendCustomMessage resolves `false` for outcomes that provably start no turn
					// (streaming queue, idle plan-mode fold, deferred ACP turn) — only a `true`
					// result should mark this send as agent-invoking, so downstream trackers (RPC's
					// hasAgentMessageTask) don't wait on agent events that will never arrive.
					const invokingTask = sendTask.then(started => {
						if (!started) throw new Error("send did not invoke the agent");
					});
					// A send that starts no turn (idle steer superseded by a concurrent turn,
					// plan-mode fold, deferred ACP turn) is a normal outcome, not a process error.
					// `trackAgentInvokingMessage` only attaches a handler while a prompt scope is
					// active (RpcExtensionUserMessageTracker); outside that window this rejection
					// would otherwise be unobserved and fatal the process. Mark it handled up front.
					invokingTask.catch(() => {});
					if (trackAgentInvokingMessage) {
						trackAgentInvokingMessage(invokingTask);
					} else {
						invokingTask.then(
							() => markAgentInvokingMessage?.(),
							() => {},
						);
					}
				}
				sendTask.catch(e => {
					reportSendError("extension_send", toError(e));
				});
			},
			sendUserMessage: (content, sendOptions) => {
				const sendTask = session.sendUserMessage(content, sendOptions);
				trackExtensionSend?.(sendTask);
				if (trackAgentInvokingMessage) {
					trackAgentInvokingMessage(sendTask);
				} else {
					markAgentInvokingMessage?.();
				}
				sendTask.catch(e => {
					reportSendError("extension_send_user", toError(e));
				});
				return sendTask;
			},
			sendUserInput: (text, inputOptions) => {
				const inputTask = sendSessionUserInput(session, text, inputOptions, slashCommandHost, sendUserInputStop);
				trackExtensionSend?.(inputTask);
				// A submitted prompt or skill starts a turn, and so does a built-in that reports one (`/retry`);
				// the rest handle the text locally.
				const invokingTask = inputTask.then(result => {
					if (result.handled !== "prompt" && result.handled !== "skill" && !result.agentInvoked) {
						throw new Error("input did not invoke the agent");
					}
				});
				invokingTask.catch(() => {});
				if (trackAgentInvokingMessage) {
					trackAgentInvokingMessage(invokingTask);
				} else {
					invokingTask.then(
						() => markAgentInvokingMessage?.(),
						() => {},
					);
				}
				return inputTask;
			},
			appendEntry: (customType, data) => {
				session.sessionManager.appendCustomEntry(customType, data);
			},
			...createExtensionAgentActions(session),
			setLabel: (targetId, label) => {
				session.sessionManager.appendLabelChange(targetId, label);
			},
			getActiveTools: () => session.getEnabledToolNames(),
			getAllTools: () => session.getAllToolInfos(),
			setActiveTools: (toolNames: string[]) =>
				session.setActiveToolsByName(filterActiveTools ? filterActiveTools(toolNames) : toolNames),
			getCommands: () => getSessionSlashCommands(session),
			setModel: model => runExtensionSetModel(session, model),
			getThinkingLevel: () => session.thinkingLevel,
			setThinkingLevel: level => session.setThinkingLevel(level),
			getServiceTiers: () => session.serviceTierByFamily,
			setServiceTier: (family, tier) => session.setServiceTierFamily(family, tier),
			getSessionName: () => session.sessionManager.getSessionName(),
			setSessionName: async name => {
				await session.sessionManager.setSessionName(name, "user");
			},
		},
		// ExtensionContextActions
		{
			getModel: () => session.model,
			isIdle: () => !session.isStreaming,
			abort: () => session.abort({ reason: USER_INTERRUPT_LABEL }),
			hasPendingMessages: () => session.queuedMessageCount > 0,
			withdrawQueued: (tags, options) => session.withdrawQueued(tags, options),
			shutdown,
			getContextUsage: () => session.getContextUsage(),
			getSystemPrompt: () => session.systemPrompt,
			getSkills: () => session.skills,
			setSkillHidden: (name, hidden) => session.setSkillHidden(name, hidden),
			getContextBreakdown: () => computeSessionContextBreakdownWithSavings(session),
			runEphemeralTurn: args => session.runEphemeralTurn(args),
			compact: instructionsOrOptions => runExtensionCompact(session, instructionsOrOptions),
		},
		// ExtensionCommandContextActions — commands invokable via prompt("/command")
		{
			getContextUsage: () => session.getContextUsage(),
			waitForIdle: () => session.agent.waitForIdle(),
			newSession: newOptions =>
				wrapSessionChange(
					async () => {
						const success = await session.newSession({ parentSession: newOptions?.parentSession });
						if (success && newOptions?.setup) {
							await newOptions.setup(session.sessionManager);
						}
						return { cancelled: !success };
					},
					{ detachesRun: true },
				),
			branch: entryId =>
				wrapSessionChange(
					async () => {
						const result = await session.branch(entryId);
						return { cancelled: result.cancelled };
					},
					{ detachesRun: false },
				),
			navigateTree: (targetId, navOptions) =>
				wrapSessionChange(
					async () => {
						const result = await session.navigateTree(targetId, { summarize: navOptions?.summarize });
						return { cancelled: result.cancelled };
					},
					{ detachesRun: false },
				),
			switchSession: sessionPath =>
				wrapSessionChange(
					async () => {
						const success = await session.switchSession(sessionPath);
						return { cancelled: !success };
					},
					{ detachesRun: true },
				),
			// Reload reopens the session file (as `session.reload()` does), detaching a live run;
			// it throws when cancelled, after the wrapper has seen the change as cancelled.
			reload: async () => {
				const result = await wrapSessionChange(
					async () => {
						// Without a session file reload is a no-op and nothing is detached.
						const sessionFile = session.sessionFile;
						if (!sessionFile) return { cancelled: true };
						return { cancelled: !(await session.switchSession(sessionFile)) };
					},
					{ detachesRun: true },
				);
				if (result.cancelled && session.sessionFile) throw new Error("Session reload cancelled");
			},
			compact: instructionsOrOptions => runExtensionCompact(session, instructionsOrOptions),
		},
		uiContext,
		mode,
	);

	runner.onError(reportRuntimeError);
	await runner.emit({ type: "session_start" });
}
