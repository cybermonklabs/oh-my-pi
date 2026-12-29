import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { sameItems } from "@oh-my-pi/pi-tui/native/memo";
import { isEnoent, logger, prompt, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "../../async/job-manager";
import backgroundTanDispatchPrompt from "../../prompts/system/background-tan-dispatch.md" with { type: "text" };
import tanContextSwitchPrompt from "../../prompts/system/tan-context-switch.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../../registry/agent-registry";
import * as sdk from "../../sdk";
import type { AgentSession } from "../../session/agent-session";
import { BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE } from "../../session/messages";
import { isHiddenUserCompanion } from "../../session/queued-messages";
import { installRetryFallbackRole, type RetryFallbackRole } from "../../session/retry-fallback-chains";
import { SessionManager } from "../../session/session-manager";
import type { SessionStorage } from "../../session/session-storage";
import type { SessionStoreInput } from "../../session/writer-lease";
import { followMCPTools, recordMCPToolGrants, subagentRetryFallbackRole } from "../../task/executor";
import { createSubagentSettings } from "../../task/subagent-settings";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../../session/session-entries";
import type { InteractiveModeContext } from "../types";

import { cfgTaskEnableLsp } from "../../task/settings";

const TAN_LABEL_PREVIEW_LENGTH = 80;

function previewWork(work: string): string {
	const singleLine = work.trim().replace(/\s+/g, " ");
	if (singleLine.length <= TAN_LABEL_PREVIEW_LENGTH) return singleLine;
	return `${singleLine.slice(0, TAN_LABEL_PREVIEW_LENGTH - 1)}…`;
}

function extractAssistantText(message: AssistantMessage | undefined): string {
	if (!message) return "";
	return message.content
		.filter(content => content.type === "text")
		.map(content => content.text)
		.join("")
		.trim();
}

/**
 * Remove a clone whose dispatch failed. Its manager is sealed first, so
 * closing it writes nothing more and only gives up the clone's ownership lease
 * and writer. Then its transcript goes from the storage the fork wrote it to
 * (the parent session's; a row under `session.storage: sql`), with its local
 * artifacts directory. A fork that failed before writing leaves only the
 * directory, if anything.
 */
async function removeCloneSession(
	cloneFile: string,
	clone: SessionManager | undefined,
	storage: SessionStoreInput,
): Promise<void> {
	if (clone) {
		clone.seal();
		await clone.close().catch((error: unknown) => {
			logger.warn("/tan: failed to close the clone of a failed dispatch", { cloneFile, error: String(error) });
		});
	}
	try {
		await SessionManager.deleteSessionFile(cloneFile, storage);
		return;
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("/tan: failed to remove the clone of a failed dispatch", { cloneFile, error: String(error) });
			return;
		}
	}
	await fs.rm(cloneFile.slice(0, -".jsonl".length), { recursive: true, force: true }).catch(error => {
		logger.warn("/tan: failed to remove the clone's artifacts", { cloneFile, error: String(error) });
	});
}

export class TanCommandController {
	constructor(private readonly ctx: InteractiveModeContext) {}

	/** Dispatch `work` to a background clone of this session; resolves `false` when nothing was dispatched. */
	async start(work: string, images?: ImageContent[]): Promise<boolean> {
		const trimmedWork = work.trim();
		if (!trimmedWork) {
			this.ctx.showStatus("Usage: /tan <work>");
			return false;
		}

		const session = this.ctx.session;

		// The clone asks for the model this session asked for; its own runs choose the route that serves them.
		const model = session.requestedModel ?? session.model;
		const routing = session.requestedModelRouting;
		if (!model) {
			this.ctx.showError("No active model available for /tan.");
			return false;
		}

		const manager = session.asyncJobManager;
		if (!manager) {
			this.ctx.showError("Background jobs are disabled; enable async jobs to use /tan.");
			return false;
		}

		const parentFile = this.ctx.sessionManager.getSessionFile();
		if (!parentFile) {
			this.ctx.showError("/tan requires a persisted session.");
			return false;
		}
		await session.applyPendingPrompt("stored prompt tan");

		const parentSessionId = session.sessionId;
		// Explicit keys stay pinned; automatic candidates must remain model-gated
		// if the clone later switches models or falls back during authentication.
		const taskPromptCacheKey = this.ctx.sessionManager.getHeader()?.taskPromptCacheKey;
		const parentPromptCacheKey =
			session.agent.promptCacheKey ?? (taskPromptCacheKey === undefined ? parentSessionId : undefined);
		const thinkingLevel = session.configuredThinkingLevel();
		// While the parent withholds a change, the clone sends the parent's build, the prompt that goes out with that
		// change, as its fixed prompt. Otherwise the clone sends the parent's prompt as it stands.
		const withheldPromptBuild = session.withheldPromptBuild;
		const systemPrompt = withheldPromptBuild ?? [...session.systemPrompt];
		// That prompt is a copy of what the parent sends. Where the parent's base keeps other bytes in place of its live
		// build (a kept restored transcript prompt, or one a release kept), the clone reads its instruction sections'
		// live texts from that build, given beside it.
		const livePromptBuild = session.livePromptBuild;
		// The copied prompt carries the parent's memory recall; the clone inherits it as delivered.
		const parentMnemopiSessionState = session.getMnemopiSessionState?.();
		// The clone's tools: the parent's, or while the parent withholds a change the ones it has once that change goes
		// out, which the build lists and the change's copied notices give as available after the rebuild.
		const afterHold = withheldPromptBuild ? session.toolSetAfterHold() : undefined;
		const toolNames = afterHold?.enabled ?? session.getEnabledToolNames();
		const parentActiveToolNames = session.getActiveToolNames();
		const activeToolNames = afterHold?.active ?? parentActiveToolNames;
		const mountedToolNames = afterHold?.mounted ?? session.getMountedXdevToolNames();
		// A clone that declares the tools the parent's requests declare starts on the parent's prompt as sent, which
		// its copied transcript stores, and sends the build once the change goes out: the parent's operator inputs
		// decide the restore (`tanParent`). One that declares other tools cannot read the parent's cached prompt (the
		// tools come first in the cache order), so it holds nothing: it sends the build from its first request, and its
		// first settings notice tells its model the change is no longer held.
		const restoresParentPrompt = sameItems(afterHold?.active, parentActiveToolNames);
		const modelRegistry = session.modelRegistry;
		// Snapshot the parent's rebindable extensions and root policy at dispatch.
		// The child rebinds these (skipping discovery) so it re-registers the
		// parent's runtime providers on the shared model registry before the SDK's
		// syncExtensionSources prune runs — without this the child builds an empty
		// extension set and unregisters the parent's provider auth (no-key error).
		const parentPreparedExtensions = session.preparedExtensions;
		// Path-list fallback for the (rare) parent build path that produced no
		// prepared factories; the child rebinds from paths so it still re-registers
		// providers rather than pruning the shared registry from an empty set.
		const parentExtensionPaths = session.extensionPaths;
		const parentExtensionRoots = session.effectiveExtensionRoots;
		const ownerId = session.getAgentId() ?? MAIN_AGENT_ID;
		const mcpManager = this.ctx.mcpManager;
		const cwd = this.ctx.sessionManager.getCwd();
		const parentArtifactsDir = this.ctx.sessionManager.getArtifactsDir();
		// Snapshot the parent session's local:// mapping when dispatching. The
		// interactive SessionManager is mutable and may switch transcripts while
		// this background tan is still running. Use the session-manager id (not
		// `session.sessionId`, which can diverge after `/fresh` or a provider
		// session override) so the tan resolves the same local root the parent's
		// large-paste writes and `local://` reads use — notably the Windows
		// short-root fallback keys `%TEMP%/omp-local/<id>` off this id.
		const parentLocalSessionId = this.ctx.sessionManager.getSessionId();
		const localProtocolOptions = {
			getArtifactsDir: () => parentArtifactsDir,
			getSessionId: () => parentLocalSessionId,
		};
		// Nest the clone inside the parent's artifact directory (like a subagent
		// session) rather than as a top-level sibling, so it shares the parent's
		// artifacts in place — no copy needed.
		const sessionDir = parentFile.slice(0, -6);
		const settings = createSubagentSettings(this.ctx.settings);
		const enableLsp = cfgTaskEnableLsp.get(this.ctx.settings) !== false;
		// Keep the clone's existing spawn policy explicit so a cold revive doesn't take the old-record fallback.
		const spawns = "*";
		const agentRegistry = AgentRegistry.global();
		const cloneId = `Tan-${Snowflake.next()}`;
		const [primaryRoute, ...fallbackRoutes] = routing?.routes ?? [];
		const retryFallback: RetryFallbackRole | undefined =
			primaryRoute && routing
				? {
						primary: primaryRoute.selector,
						chain: fallbackRoutes.map(route => route.selector),
						exclusive: true,
						inheritedRouting: {
							disableModelFallback: routing.disableModelFallback,
							disableServerSideFallback: routing.disableServerSideFallback,
						},
					}
				: undefined;
		const modelRole = subagentRetryFallbackRole(cloneId);
		if (retryFallback) installRetryFallbackRole(settings, modelRole, retryFallback);
		const cloneFile = path.join(sessionDir, `${cloneId}.jsonl`);
		const label = `/tan ${previewWork(trimmedWork)}`;

		await this.ctx.sessionManager.ensureOnDisk();
		await this.ctx.sessionManager.flush();

		// The clone lives where this session lives, so a failed dispatch removes it from there.
		const parentStorage = this.ctx.sessionManager.getStorage();
		let jobId = "";
		let forkedClone: SessionManager | undefined;
		try {
			const cloneManager = await SessionManager.forkFrom(parentFile, cwd, sessionDir, parentStorage, {
				copyArtifacts: false,
				suppressBreadcrumb: true,
				sessionFile: cloneFile,
				// A tan is a fresh agent forking the parent's transcript only for
				// context; its cost must reflect its own work, not the parent's
				// accumulated spend that session cost is otherwise derived from.
				resetInheritedCost: true,
				// The parent may be mid-turn: pair any tool call it left unresolved
				// with an unknown-outcome result (the parent may still be running it)
				// so the clone inherits a terminal transcript instead of rendering the
				// parent's in-flight call as its own pending work (issue #11118).
				repairInterruptedTail: true,
			});
			forkedClone = cloneManager;

			jobId = manager.register(
				"task",
				label,
				async ({ signal }) => {
					if (signal.aborted) throw new Error("Aborted before execution");

					let clone: AgentSession | undefined;
					// Mint proxies at clone time (not dispatch time) and subscribe first,
					// so the clone follows MCP reloads for its whole run. A fork of the owner
					// starts from the owner's view, so it renders the owner's exact tools.
					// The clone's dispose closes its view and keeps the view's grants on the
					// clone's record, where a revive of the parked clone reads them back.
					const mcpFollower = mcpManager
						? followMCPTools(mcpManager, {
								scope: cloneManager.getSessionId(),
								onClose: recordMCPToolGrants(cloneId),
							})
						: undefined;
					try {
						try {
							const created = await sdk.createAgentSession({
								cwd,
								costGate: session.costGate,
								sessionManager: cloneManager,
								model,
								modelRole: retryFallback && modelRole,
								exclusiveRetryFallbackRole: retryFallback?.exclusive ? modelRole : undefined,
								disableModelFallback: retryFallback?.inheritedRouting?.disableModelFallback,
								disableServerSideFallback: retryFallback?.inheritedRouting?.disableServerSideFallback,
								thinkingLevel,
								systemPrompt,
								tanParent: restoresParentPrompt ? session : undefined,
								livePromptBuild,
								toolNames,
								mountedToolNames,
								advertiseHeadlessAsk: activeToolNames.includes("ask"),
								providerSessionId: `${parentSessionId}:tan:${Snowflake.next()}`,
								providerPromptCacheKey: parentPromptCacheKey,
								taskPromptCacheKey,
								modelRegistry,
								authStorage: modelRegistry.authStorage,
								spawns,
								settings,
								hasUI: false,
								enableMCP: false,
								mcpTools: mcpFollower?.proxyTools(),
								mcpToolScope: mcpFollower?.scope,
								enableLsp,
								agentId: cloneId,
								agentDisplayName: "tan",
								parentTaskPrefix: cloneId,
								asyncJobManager: manager,
								parentAgentId: ownerId,
								// The clone's own spawns join the owner's subagent tree, as their transcripts nest in it.
								rootSessionId: parentLocalSessionId,
								agentRegistry,
								disableExtensionDiscovery: true,
								// `[]` is truthy and would make the child pick bindPreparedExtensions([])
								// over a populated path fallback, so collapse an empty list to undefined.
								preloadedPreparedExtensions: parentPreparedExtensions?.length
									? parentPreparedExtensions
									: undefined,
								preloadedExtensionPaths: parentExtensionPaths?.length ? [...parentExtensionPaths] : undefined,
								extensionRoots: () => parentExtensionRoots,
								localProtocolOptions,
								parentMnemopiSessionState,
							});
							clone = created.session;
							await clone.setActiveToolPresentation(toolNames, mountedToolNames);
						} catch (error) {
							mcpFollower?.dispose();
							throw error;
						}
						mcpFollower?.bind(clone);
						clone.sessionManager?.appendSessionInit?.({
							systemPrompt: clone.systemPrompt ?? systemPrompt,
							task: trimmedWork,
							tools: clone.getEnabledToolNames(),
							mountedTools: clone.getMountedXdevToolNames(),
							resolvedModel: primaryRoute?.identity,
							retryFallback,
							spawns,
						});
						const abortClone = () => {
							void clone?.abort();
						};
						signal.addEventListener("abort", abortClone, { once: true });
						// The fork inherits the parent's todo list via session entries;
						// its reminders would drag the tan back onto the parent's task.
						// Clear runtime state and persist an empty edit so reloads agree.
						clone.setTodoPhases([]);
						cloneManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: [] });
						const injectContextSwitch = () => {
							clone?.agent.appendMessage({
								role: "developer",
								content: tanContextSwitchPrompt,
								attribution: "agent",
								timestamp: Date.now(),
							});
						};
						// The fork's request enters the transcript only once the initial
						// prompt dispatches (its first `agent_start`). Compaction that
						// fires before then is the pre-prompt pass on the inherited
						// context: the pending request has not been appended yet and the
						// dispatch adds it immediately after, so restoring it here would
						// send the assignment twice — re-inject only the notice above it.
						// Once the request is in history, restore the notice and request
						// together only when summarization actually dropped the request:
						// the notice must never claim a request that no longer follows it,
						// and a request the summarizer kept (a recent turn within
						// `compaction.keepRecentTokens`, or a prior re-injection still
						// live) must not be duplicated onto the tail, which would present
						// the same assignment again and risk restarting completed work.
						// The restore replays the request as the clone admitted it (normalized
						// images, hidden companions), matched by the text of the turn's first
						// user message: a prompt template may have expanded the `/tan` work.
						let requestDispatched = false;
						let requestText: string | undefined;
						let admittedRequest: AgentMessage[] | undefined;
						const isRequest = (message: AgentMessage) => {
							if (message.role !== "user") return false;
							const text = requestText ?? trimmedWork;
							const content = message.content;
							return typeof content === "string"
								? content === text
								: content.some(part => part.type === "text" && part.text === text);
						};
						const textRequest: AgentMessage = {
							role: "user",
							content: [{ type: "text", text: trimmedWork }],
							attribution: "user",
							timestamp: 0,
						};
						const unsubscribeCompaction = clone.subscribe(event => {
							if (event.type === "agent_start") {
								requestDispatched = true;
								return;
							}
							if (event.type === "message_end") {
								const message = event.message;
								if (!requestDispatched || requestText !== undefined || message.role !== "user") return;
								const content = message.content;
								requestText =
									typeof content === "string"
										? content
										: content.find((part): part is TextContent => part.type === "text")?.text;
								return;
							}
							const messages = clone?.agent.state.messages ?? [];
							if (event.type === "auto_compaction_start") {
								const end = messages.findLastIndex(isRequest);
								if (!requestDispatched || end === -1) return;
								let start = end;
								while (start > 0 && isHiddenUserCompanion(messages[start - 1]!)) start--;
								admittedRequest = messages.slice(start, end + 1);
								return;
							}
							if (event.type !== "auto_compaction_end" || !event.result || event.aborted) return;
							if (!requestDispatched) {
								injectContextSwitch();
								return;
							}
							if (messages.some(isRequest)) return;
							injectContextSwitch();
							for (const message of admittedRequest ?? [textRequest]) {
								clone?.agent.appendMessage({ ...message, timestamp: Date.now() });
							}
						});
						try {
							if (signal.aborted) {
								abortClone();
								throw new Error("Aborted before execution");
							}
							// Inject a context-switch developer message so the clone knows
							// it is a tangential fork — its parent owns the prior conversation;
							// this agent must focus exclusively on the user's request.
							injectContextSwitch();
							await clone.prompt(trimmedWork, { attribution: "user", images });
							await clone.waitForIdle();
							while (clone.hasPendingAsyncWork()) {
								if (signal.aborted) throw new Error("Aborted while settling descendant work");
								await untilAborted(signal, clone.settleAsyncWork());
							}
							return extractAssistantText(clone.getLastAssistantMessage()) || "(no output)";
						} finally {
							unsubscribeCompaction();
							signal.removeEventListener("abort", abortClone);
						}
					} finally {
						// Keep the finished tan in the Agent Hub instead of unregistering it:
						// flip the ref to parked BEFORE dispose so the sdk dispose wrapper
						// skips its unregister, then null the disposed session so the hub
						// treats it as a transcript-only parked agent. An aborted tan is
						// terminal — let dispose unregister it. The clone's own jobs end as its
						// tan job ended: a stop (its cancel) or the tan's finish stops them, and
						// a shutdown (the parent's teardown) cuts them off.
						if (clone) {
							if (signal.aborted) {
								agentRegistry.setStatus(cloneId, "aborted");
								await clone.dispose({
									ownedJobsEnd: signal.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON ? "shutdown" : "stop",
								});
							} else {
								agentRegistry.setStatus(cloneId, "parked");
								await clone.dispose({ ownedJobsEnd: "stop" });
								agentRegistry.detachSession(cloneId);
							}
						}
					}
				},
				{ ownerId, agentId: cloneId },
			);
		} catch (error) {
			await removeCloneSession(cloneFile, forkedClone, parentStorage);
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return false;
		}

		const content = prompt.render(backgroundTanDispatchPrompt, { jobId, work: trimmedWork });
		// /tan is meant to run alongside an active session. While the parent turn is
		// still streaming, queue the dispatch breadcrumb for the next turn rather than
		// steering the in-flight response; when idle this same call appends + persists
		// the entry immediately (identical to omitting deliverAs).
		const wasStreaming = session.isStreaming;
		await session.sendCustomMessage(
			{
				customType: BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
				content,
				display: true,
				attribution: "user",
				details: { jobId, work: trimmedWork, sessionFile: cloneFile },
			},
			{ triggerTurn: false, deliverAs: "nextTurn" },
		);
		if (!wasStreaming) this.ctx.rebuildChatFromMessages();
		this.ctx.showStatus(`Dispatched background tan ${jobId}`);
		return true;
	}
}
