import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isTurnStartEntry } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Usage } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { type Component, Text } from "@oh-my-pi/pi-tui";
import { RecapNotice } from "@oh-my-pi/pi-tui/chat/recap-notice";
import { StatusNotice } from "@oh-my-pi/pi-tui/chrome/status-notice";
import { isNativeRendering } from "@oh-my-pi/pi-tui/native/state";
import type { HistoricalReplay } from "@oh-my-pi/pi-tui/prompt/composer";
import type { HistoryBatch } from "@oh-my-pi/pi-tui/tui";
import { QueuedMessagesBand } from "@oh-my-pi/pi-tui/prompt/queued-messages";
import { previewLine, TRUNCATE_LENGTHS } from "@oh-my-pi/pi-tui/render/render-utils";
import { logger } from "@oh-my-pi/pi-utils";
import type { AdvisorMessageDetails } from "../../advisor";
import { InternalUrlRouter } from "../../internal-urls";
import { COLLAB_PROMPT_MESSAGE_TYPE, type CollabPromptDetails } from "../../collab/protocol";
import { settings } from "../../config/settings";
import { continuesConversation, conversationPosition } from "./conversation-position";
import { createAdvisorMessageCard } from "@oh-my-pi/pi-tui/chat/advisor-message";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { isReactionTarget, type ReactionTarget, splitReaction } from "@oh-my-pi/pi-tui/chat/reaction";
import { readMediaPath } from "@oh-my-pi/pi-tui/native/blobs";
import { createBackgroundTanDispatchBlock } from "@oh-my-pi/pi-tui/chat/background-tan-message";
import { BashExecutionComponent } from "@oh-my-pi/pi-tui/chat/bash-execution";
import { detectCacheInvalidation } from "@oh-my-pi/pi-tui/chat/cache-invalidation-marker";
import { ServedModelTracker } from "@oh-my-pi/pi-tui/chat/served-model-marker";
import { CollabPromptMessageComponent } from "@oh-my-pi/pi-tui/chat/collab-prompt-message";
import {
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	createHandoffSummaryMessageComponent,
} from "@oh-my-pi/pi-tui/chat/compaction-summary-message";
import { CustomMessageComponent } from "@oh-my-pi/pi-tui/chat/custom-message";
import { DynamicBorder } from "@oh-my-pi/pi-tui/chrome/dynamic-border";
import { EvalExecutionComponent } from "@oh-my-pi/pi-tui/chat/eval-execution";
import {
	type LateDiagnosticsFile,
	LateDiagnosticsMessageComponent,
	routeLateDiagnostics,
} from "@oh-my-pi/pi-tui/chat/late-diagnostics-message";
import {
	groupedReadUsageCallIds,
	ReadToolGroupComponent,
	readArgsCollapseIntoGroup,
} from "@oh-my-pi/pi-tui/chat/read-tool-group";
import { ReplyWriteComponent, replyDisplayMessage, toolResultReplies } from "@oh-my-pi/pi-tui/chat/reply-write";
import { SkillMessageComponent } from "@oh-my-pi/pi-tui/chat/skill-message";
import { StrippedToolCallsPlaceholder } from "@oh-my-pi/pi-tui/chat/stripped-tool-calls-placeholder";
import { imageContent, textContent } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import { messageBlock, PresentedBlock } from "@oh-my-pi/pi-tui/chat/transcript-presentation";
import { ToolActivityContainer } from "@oh-my-pi/pi-tui/chrome/tool-activity";
import {
	detailsNameJob,
	isSettledJobFrame,
	parksAsBackground,
	settleWithJobFrame,
	ToolExecutionComponent,
	type ToolExecutionHandle,
	toolRenderName,
} from "@oh-my-pi/pi-tui/chat/tool-execution";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { noticeRow, TranscriptNotice } from "@oh-my-pi/pi-tui/chrome/transcript-notice";
import { span } from "@oh-my-pi/pi-tui/native/describe";
import { createUsageRowBlock, turnElapsedMs } from "@oh-my-pi/pi-tui/overlays/usage-row";
import { UserMessageComponent } from "@oh-my-pi/pi-tui/chat/user-message";
import { decodeStreamedToolArgs, streamingStringKeysForTool } from "../../modes/controllers/tool-args-reveal";
import { createToolCallBlock } from "../../modes/controllers/tool-call-block";
import {
	materializeImageReferenceLinks,
	materializeImageReferenceLinksSync,
} from "@oh-my-pi/pi-tui/prompt/image-references";
import { normalizeBlobExtension } from "@oh-my-pi/pi-tui/prompt/image-format";
import { imageAttachmentSource } from "@oh-my-pi/pi-tui/prompt/image-source";
import { theme } from "@oh-my-pi/pi-tui/theme";
import type {
	CompactionQueuedMessage,
	InteractiveModeContext,
	QueuedMaintenance,
	RenderInitialMessagesOptions,
	RenderSessionContextOptions,
	ShowStatusOptions,
} from "../../modes/types";
import { extractVisibleAssistantText } from "../rpc/rpc-live";
import { holdsPresentedCustomMessage, opensUserTurnAsCustomMessage } from "../../session/cold-message";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "../../session/launch-completion";
import {
	BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
	type CustomMessage,
	isUserTurnInitiator,
	LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
} from "../../session/messages";
import type { SessionContext, StrippedToolCallsMarker } from "../../session/session-context";
import type { SessionEntry } from "../../session/session-entries";
import { listSessionRecaps } from "../../session/session-index";
import { PromptDroppedError } from "../../session/agent-session";
import { isRestorableQueuedMessage, toRestoredQueuedMessage } from "../../session/queued-messages";
import type { DroppedPrompt, ManualPass, ManualPassReleaseContext } from "../../session/agent-session-types";
import { type CompactMode, parseCompactArgs } from "../../session/compact-modes";
import { executeBuiltinSlashCommand, lookupBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import {
	type BuiltSkillCommandPrompt,
	buildSkillCommandPrompt,
	invokeSkillCommandFromText,
	isKnownSkillCommand,
} from "../skill-command";
import {
	createAssistantMessageComponent,
	getAssistantMessageLinkTargets,
	refreshAssistantMessageLinkTargets,
} from "@oh-my-pi/pi-tui/prompt/interactive-context-helpers";
import {
	assistantHasVisibleContent,
	assistantUsageIsBilled,
	buildAsyncResultComponent,
	buildFileMentionBlock,
	buildIrcMessageCard,
	buildParentIrcMessageCard,
	buildLaunchCompletionBlock,
	normalizeToolArgs,
	resolveAssistantErrorPresentation,
	splitAssistantMessageToolTimeline,
} from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";

import {
	cfgComposerRecallClearedDrafts,
	cfgDisplayCacheMissMarker,
	cfgDisplayCollapseCompacted,
	cfgDisplayHistoryReplayMessages,
	cfgDisplayShowTokenUsage,
	cfgDisplayShowTurnTime,
	cfgTerminalShowImages,
} from "../settings";
import { cfgReadToolResultPreview } from "../../tools/settings";

/**
 * Whether `entry` opens a turn the history replay and the live tail cut at: a turn start
 * ({@link isTurnStartEntry}) a person's request makes, which a custom message is only as a
 * user-initiated turn ({@link opensUserTurnAsCustomMessage}). It reads only the fields an older entry
 * keeps in memory (its type, a message's role) and a custom message's kind from its mark, so a walk
 * over a long history reads no record back from the session store.
 */
function opensUserTurn(entry: SessionEntry): boolean {
	return isTurnStartEntry(entry) && (entry.type !== "custom_message" || opensUserTurnAsCustomMessage(entry));
}

const TRANSCRIPT_RENDER_CHUNK_MESSAGES = 32;
const TRANSCRIPT_RENDER_CHUNK_MS = 8;
/**
 * Rows per historical scrollback page. On the PROXY transcript (1.2M rows)
 * 512-row pages reach the full scrollback in about 420 s against 677 s for
 * 128-row pages, with typing echo still under about 270 ms during the replay.
 */
const HISTORICAL_BATCH_ROWS = 512;
/**
 * Live blocks a historical replay keeps behind an open block (a pending tool
 * card, an open read group, a waiting poll or todo panel, a prompt a later
 * reply may react to) before it replaces the settled ones with their rows.
 * Matches the transcript container's live-block cap. The open block itself
 * stays live, so the history renders exactly as a synchronous rebuild does.
 */
const HISTORICAL_OPEN_BLOCK_LIMIT = 256;
/**
 * Upper bound on full-transcript replay restarts inside
 * {@link UiHelpers.renderInitialMessages}. Each restart discards the staged
 * tree and replays every message from scratch, so on a large resumed session
 * (issue #7811: ~6k entries) a single pass takes longer than the interval
 * between entries persisted by background sources — the restart condition
 * becomes permanently true and an unbounded loop livelocks at 100% CPU.
 * Entries that land after the final accepted pass are
 * durable in the session file and reach the display on the next rebuild.
 */
const TRANSCRIPT_REPLAY_MAX_ATTEMPTS = 5;
/**
 * Stands in for a prompt in the stored history that a reply in the live tail
 * reacts to: the reply drops its reaction, which the history replay draws on
 * the prompt.
 */
const STORED_PROMPT: Component & ReactionTarget = { render: () => [], invalidate: () => {}, setReaction: () => {} };

function waitForImmediate(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

type QueuedMessages = {
	steering: string[];
	followUp: string[];
	liveSteered: number;
};
type AddMessageOptions = {
	imageLinks?: readonly (string | undefined)[];
	reuseSettledComponent?: boolean;
};

type ImageChipSessionManager = Pick<
	InteractiveModeContext["sessionManager"],
	"putBlob" | "putBlobSync" | "getArtifactsDir" | "getSessionId"
>;

/** Where an image chip's bytes live: a file the chip opens directly, or the file behind an internal URL. */
type ImageChipSource = { kind: "file"; path: string } | { kind: "internal"; path: string };

/**
 * Internal URLs (`local://`) stay on the image for the model but resolve against the
 * session root, which `/move` relocates, so a chip cannot point at them. Their backing
 * file holds the original pasted bytes (the payload may be auto-resized), so the chip
 * opens a stable blob copy of that file. Undefined when no file backs the image.
 */
function imageChipSource(image: ImageContent, sessionManager: ImageChipSessionManager): ImageChipSource | undefined {
	const sourcePath = imageAttachmentSource(image)?.path;
	if (!sourcePath) return undefined;
	const router = InternalUrlRouter.instance();
	if (!router.canHandle(sourcePath)) return { kind: "file", path: sourcePath };
	try {
		const located = router.locateSync(sourcePath, {
			localProtocolOptions: {
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getSessionId: () => sessionManager.getSessionId(),
			},
		});
		return located === undefined ? undefined : { kind: "internal", path: located };
	} catch {
		return undefined;
	}
}

/** Chip targets for attached images: each file on disk, else a blob copy of the original bytes (or the payload). */
export async function materializeImageChipLinks(
	images: readonly ImageContent[],
	sessionManager: ImageChipSessionManager,
): Promise<(string | undefined)[]> {
	const putBlob = sessionManager.putBlob.bind(sessionManager);
	return Promise.all(
		images.map(async image => {
			const source = imageChipSource(image, sessionManager);
			if (source?.kind === "file") return source.path;
			if (source) {
				try {
					const bytes = await fs.promises.readFile(source.path);
					return (await putBlob(bytes, { extension: normalizeBlobExtension(path.extname(source.path)) }))
						.displayPath;
				} catch (error) {
					logger.warn("Failed to copy original image for its chip", {
						path: source.path,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return (await materializeImageReferenceLinks([image], putBlob))?.[0];
		}),
	);
}

/** Synchronous {@link materializeImageChipLinks} for transcript rebuilds. */
function imageLinksForMessage(
	images: readonly ImageContent[],
	sessionManager: ImageChipSessionManager,
): (string | undefined)[] | undefined {
	if (images.length === 0) return undefined;
	const putBlobSync = sessionManager.putBlobSync.bind(sessionManager);
	return images.map(image => {
		const source = imageChipSource(image, sessionManager);
		if (source?.kind === "file") return source.path;
		if (source) {
			try {
				const bytes = fs.readFileSync(source.path);
				return putBlobSync(bytes, { extension: normalizeBlobExtension(path.extname(source.path)) }).displayPath;
			} catch (error) {
				logger.warn("Failed to copy original image for its chip", {
					path: source.path,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return materializeImageReferenceLinksSync([image], putBlobSync)?.[0];
	});
}

/** How a release walk sends one queued item that becomes an agent message. */
type ReleasedItem = { kind: "skill"; built: BuiltSkillCommandPrompt } | { kind: "command" } | { kind: "text" };

/**
 * How the item that starts a walk's turn settled: admitted into a run or a queue, consumed by a command without a
 * model turn, or refused before admission.
 */
type TurnStart = "turn" | "local" | "refused";

/** A queued `/compact` or `/handoff` a release walk hands to a successor record, with its parsed arguments. */
type QueuedMaintenanceCommand =
	| { kind: "compact"; instructions?: string; mode?: CompactMode }
	| { kind: "handoff"; instructions?: string };

/** `promise`, or `undefined` as soon as `signal` aborts. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	if (signal.aborted) return Promise.resolve(undefined);
	const aborted = Promise.withResolvers<undefined>();
	const onAbort = (): void => aborted.resolve(undefined);
	signal.addEventListener("abort", onAbort, { once: true });
	return Promise.race([promise, aborted.promise]).finally(() => signal.removeEventListener("abort", onAbort));
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class UiHelpers {
	/**
	 * Tail of the transcript-replay chain. Replays swap `ctx.chatContainer` and the
	 * live component maps for their whole duration, so two overlapping replays would
	 * capture each other's staged state as "visible" and commit interleaved trees.
	 */
	#replayTail: Promise<void> = Promise.resolve();
	/** Bumped by every replay request; a queued or in-flight replay is stale once it moves on. */
	#replayGeneration = 0;
	/** First entry of the tail whose earlier prefix the replay factory reads. */
	#historicalTailId: string | undefined;
	/** The tail the configured history replay belongs to, to configure it again after a failed rebuild. */
	#historicalTail: SessionContext | undefined;
	/**
	 * Bumped whenever a synchronous rebuild replaces the live tail. A complete
	 * transcript export joins stored history to the live tail, so a rebuild in
	 * between (a compaction moves the boundary) invalidates it.
	 */
	#liveTailEpoch = 0;
	/** Requested replays that have not settled yet. */
	#replaysInFlight = 0;
	/** `initialChatRendered` to restore when the latest replay ends without committing. */
	#chatRenderedBeforeReplay = false;
	/** Terminal-owned maintenance records whose release walk ran; one that settles without it hands its input back. */
	readonly #walkedPasses = new WeakSet<ManualPass>();
	/**
	 * The `dropKey`s of the turn-starting prompts of walks still in flight: the walk hands such a prompt back itself
	 * when the session drops it.
	 */
	readonly #releaseDropKeys = new WeakSet<object>();
	/** A walk of the compaction queue with no record holding the session is running (see {@link onManualPassSettled}). */
	#drainingQueue = false;
	/**
	 * A request stopped a history replay that was still writing, and no replay
	 * has written the history since: the request that finally settles, the
	 * newest, restarts it if it fails.
	 */
	#historyInterrupted = false;
	/**
	 * The replay building a replacement transcript in a detached container, and
	 * the container the composer still displays meanwhile. A transcript clear
	 * cancels it and points the chat back at the displayed container.
	 */
	#staging: { displayed: TranscriptContainer; cancelled: boolean } | undefined;
	/** Per live tail: the stored prompt its first reply reacts to, and the reaction ({@link #noteStoredPromptReaction}). */
	#storedPromptReactions = new WeakMap<SessionContext, { entryId: string; emoji: string }>();
	/** Bumped by {@link restartTranscriptReplay}; a replay pass that saw it move rebuilds again. */
	#textRendererSetVersion = 0;
	/** The text renderer set changed while a replay was in flight; the commit retires stale scrollback. */
	#textRendererSetChangedDuringReplay = false;

	constructor(private ctx: InteractiveModeContext) {}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam. A repeat of the
	 * exact same text replaces the line with a fresh notice: an in-place update with identical props sends
	 * nothing to a native terminal, so its expired toast would never show again.
	 */
	showStatus(message: string, options?: ShowStatusOptions): void {
		const children = this.ctx.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const useDim = options?.dim ?? true;
		// Resolve the dim color lazily so a later theme change re-shapes the line
		// instead of leaving the palette that was active when it was presented.
		const styleFn = useDim ? (t: string) => theme.fg("dim", t) : undefined;
		const notice = { styleFn, toast: options?.toast, action: options?.action };

		if (last && last === this.ctx.lastStatus) {
			if (this.ctx.lastStatus.message !== message) {
				this.ctx.lastStatus.setMessage(message, notice);
				this.ctx.ui.requestRender();
				return;
			}
			this.ctx.chatContainer.removeChild(last);
		}

		const status = new StatusNotice(message, notice);
		this.ctx.present([status]);
		this.ctx.lastStatus = status;
	}

	addMessageToChat(message: AgentMessage, options?: AddMessageOptions): Component[] {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(message.command, this.ctx.ui, message.excludeFromContext);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(message.exitCode, message.cancelled, {
					truncation: message.meta?.truncation,
					artifactError: message.meta?.artifactError,
					minimized: message.meta?.minimized,
					images: message.images,
					showImages: cfgTerminalShowImages.get(settings),
					stopUnconfirmed: message.stopUnconfirmed,
				});
				const block = new PresentedBlock(component, messageBlock(message));
				block.setExpanded(this.ctx.toolOutputExpanded);
				this.ctx.chatContainer.addChild(block);
				break;
			}
			case "pythonExecution": {
				const component = new EvalExecutionComponent(message.code, this.ctx.ui, message.excludeFromContext);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(message.exitCode, message.cancelled, {
					truncation: message.meta?.truncation,
					artifactError: message.meta?.artifactError,
				});
				const block = new PresentedBlock(component, messageBlock(message));
				block.setExpanded(this.ctx.toolOutputExpanded);
				this.ctx.chatContainer.addChild(block);
				break;
			}
			case "hookMessage":
			case "custom": {
				if (message.display) {
					if (message.customType === "async-result") {
						const renderer = this.ctx.viewSession.extensionRunner?.getMessageRenderer(message.customType);
						const component = new PresentedBlock(
							buildAsyncResultComponent(message, renderer),
							messageBlock(message),
						);
						component.setExpanded(this.ctx.toolOutputExpanded);
						this.ctx.chatContainer.addChild(component);
						break;
					}
					if (message.customType === LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE) {
						const details = (
							message as CustomMessage<{
								files?: LateDiagnosticsFile[];
							}>
						).details;
						// Native: into the edit/write frames they belong to; the rest stand alone.
						const files = routeLateDiagnostics(this.ctx.chatContainer.children, details?.files ?? []);
						if (files.length === 0) break;
						const component = new PresentedBlock(
							new LateDiagnosticsMessageComponent(files),
							messageBlock(message),
						);
						component.setExpanded(this.ctx.toolOutputExpanded);
						this.ctx.chatContainer.addChild(component);
						break;
					}
					if (message.customType === LAUNCH_COMPLETION_MESSAGE_TYPE) {
						const component = new PresentedBlock(buildLaunchCompletionBlock(message), messageBlock(message));
						component.setExpanded(this.ctx.toolOutputExpanded);
						this.ctx.chatContainer.addChild(component);
						break;
					}
					if (message.customType === COLLAB_PROMPT_MESSAGE_TYPE) {
						const component = new CollabPromptMessageComponent(message as CustomMessage<CollabPromptDetails>);
						this.ctx.chatContainer.addChild(component);
						break;
					}
					if (message.customType === SKILL_PROMPT_MESSAGE_TYPE) {
						const component = new PresentedBlock(
							new SkillMessageComponent(message as CustomMessage<SkillPromptDetails>),
							messageBlock(message),
						);
						component.setExpanded(this.ctx.toolOutputExpanded);
						this.ctx.chatContainer.addChild(component);
						break;
					}
					if (
						message.customType === "irc:incoming" ||
						message.customType === "irc:autoreply" ||
						message.customType === "irc:relay" ||
						message.customType === "irc:workpool"
					) {
						const card = buildIrcMessageCard(message, () => this.ctx.toolOutputExpanded);
						this.ctx.chatContainer.addChild(card);
						return [card];
					}
					if (message.customType === "advisor") {
						const details = (message as CustomMessage<AdvisorMessageDetails>).details;
						const card = new PresentedBlock(
							createAdvisorMessageCard(details, () => this.ctx.toolOutputExpanded, theme),
							messageBlock(message),
						);
						card.setExpanded(this.ctx.toolOutputExpanded);
						this.ctx.chatContainer.addChild(card);
						break;
					}
					if (message.customType === BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE) {
						this.ctx.chatContainer.addChild(createBackgroundTanDispatchBlock(message as CustomMessage<unknown>));
						break;
					}
					const handoffComponent = createHandoffSummaryMessageComponent(
						message as CustomMessage<unknown>,
						this.ctx.toolOutputExpanded,
					);
					if (handoffComponent) {
						this.ctx.chatContainer.addChild(handoffComponent);
						break;
					}
					const renderer = this.ctx.viewSession.extensionRunner?.getMessageRenderer(message.customType);
					// Both HookMessage and CustomMessage have the same structure, cast for compatibility
					const component = new CustomMessageComponent(message as CustomMessage<unknown>, renderer);
					component.setExpanded(this.ctx.toolOutputExpanded);
					this.ctx.chatContainer.addChild(component);
				}
				break;
			}
			case "compactionSummary": {
				const component = new CompactionSummaryMessageComponent(message);
				component.setExpanded(this.ctx.toolOutputExpanded);
				this.ctx.chatContainer.addChild(component);
				break;
			}
			case "branchSummary": {
				const component = new BranchSummaryMessageComponent(message);
				component.setExpanded(this.ctx.toolOutputExpanded);
				this.ctx.chatContainer.addChild(component);
				break;
			}
			case "fileMention": {
				// Render compact file mention display
				const block = buildFileMentionBlock(message.files, 0);
				if (block.children.length > 0) this.ctx.chatContainer.addChild(block);
				break;
			}
			case "user":
			case "developer": {
				if (message.role === "user" && message.parentIrc) {
					const card = buildParentIrcMessageCard(
						message.parentIrc,
						message.timestamp,
						() => this.ctx.toolOutputExpanded,
					);
					this.ctx.chatContainer.addChild(card);
					break;
				}
				const userText = message.role === "user" ? textContent(message.content) : "";
				if (userText) {
					const isSynthetic = message.role === "developer" ? true : (message.synthetic ?? false);
					const cached = options?.reuseSettledComponent
						? this.ctx.transcriptMessageComponents.get(message)
						: undefined;
					let userComponent: UserMessageComponent;
					if (cached instanceof UserMessageComponent) {
						userComponent = cached;
					} else {
						const images = imageContent(message.content);
						const imageLinks =
							options?.imageLinks ?? imageLinksForMessage(images, this.ctx.viewSession.sessionManager);
						userComponent = new UserMessageComponent(userText, {
							synthetic: isSynthetic,
							imageLinks,
							images,
							liveSteered: message.role === "user" && message.liveSteered === true,
							timestamp: message.timestamp,
						});
						this.ctx.transcriptMessageComponents.set(message, userComponent);
					}
					this.ctx.chatContainer.addChild(userComponent);
				}
				break;
			}
			case "assistant": {
				const cached = options?.reuseSettledComponent
					? this.ctx.transcriptMessageComponents.get(message)
					: undefined;
				const assistantComponent =
					cached instanceof AssistantMessageComponent
						? cached
						: createAssistantMessageComponent(
								this.ctx,
								splitAssistantMessageToolTimeline(message).beforeTools,
								getAssistantMessageLinkTargets(this.ctx),
							);
				if (cached !== assistantComponent) {
					this.ctx.transcriptMessageComponents.set(message, assistantComponent);
				}
				assistantComponent.pickReactionTarget(this.ctx.chatContainer.children);
				this.ctx.chatContainer.addChild(assistantComponent);
				break;
			}
			case "toolResult": {
				// Tool results are rendered inline with tool calls, handled separately
				break;
			}
			default: {
				message satisfies never;
			}
		}
		return [];
	}

	/**
	 * Render session context to chat. Used for initial load and rebuild after compaction.
	 * @param sessionContext Session context to render
	 * @param options.updateFooter Update footer state
	 * @param options.populateHistory Add user messages to editor history
	 */
	renderSessionContext(sessionContext: SessionContext, options: RenderSessionContextOptions = {}): void {
		const steps = this.#renderSessionContextSteps(sessionContext, options);
		while (!steps.next().done) {}
	}

	/** Build a session context in bounded chunks so terminal input runs between event-loop turns. */
	async renderSessionContextIncrementally(
		sessionContext: SessionContext,
		options: RenderSessionContextOptions,
		renderChunk?: () => void,
	): Promise<void> {
		const steps = this.#renderSessionContextSteps(sessionContext, options);
		let messagesSinceYield = 0;
		let chunkStartedAt = performance.now();
		// A cancelled replay writes nothing more: the context it builds into may
		// already belong to whatever cancelled it.
		if (options.cancelled?.()) return;
		while (!steps.next().done) {
			messagesSinceYield++;
			if (
				messagesSinceYield < TRANSCRIPT_RENDER_CHUNK_MESSAGES &&
				performance.now() - chunkStartedAt < TRANSCRIPT_RENDER_CHUNK_MS
			) {
				continue;
			}
			renderChunk?.();
			await waitForImmediate();
			if (options.cancelled?.()) return;
			messagesSinceYield = 0;
			chunkStartedAt = performance.now();
		}
	}

	/**
	 * Reconstruct and retire the prefix independently of the live component tree. `limit` bounds the
	 * stored messages it reads back ({@link #historyReplayStart}); 0 replays the whole history.
	 */
	#createHistoricalReplay(
		tail: SessionContext,
		generation: number,
		onFailure?: (error: unknown) => void,
		limit: number = cfgDisplayHistoryReplayMessages.get(settings),
	): HistoricalReplay {
		const session = this.ctx.viewSession;
		const container = new TranscriptContainer();
		container.setToolActivityVisible(!this.ctx.hideToolActivity);
		let disposed = false;
		let steps: Generator<ReadonlySet<Component> | null, void, void> | undefined;
		let done = false;
		let sequence = 0;
		let pending: HistoryBatch | undefined;
		let pendingContainerId: number | undefined;
		// Blocks the replayed history may still change, from the latest step.
		let open: ReadonlySet<Component> | null = null;
		// The earliest open block: retirement stops there.
		let barrier: Component | undefined;
		// Block count at which the settled blocks behind an open one become rows.
		let freezeAt = HISTORICAL_OPEN_BLOCK_LIMIT;

		const sessionFields = new Map<PropertyKey, unknown>();
		const historicalSession = new Proxy(session, {
			get(target, key) {
				if (key === "isStreaming") return false;
				if (key === "toolExecutionUpdate") return () => undefined;
				if (key === "getAsyncJobSnapshot") return () => ({ running: [] });
				if (sessionFields.has(key)) return sessionFields.get(key);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
			set(_target, key, value) {
				sessionFields.set(key, value);
				return true;
			},
		});
		const fields = new Map<PropertyKey, unknown>([
			["viewSession", historicalSession],
			["chatContainer", container],
			["transcriptMessageComponents", new WeakMap<AgentMessage, Component>()],
			["pendingTools", new Map<string, ToolExecutionHandle>()],
			["pendingBashComponents", []],
			["pendingPythonComponents", []],
			["lastAssistantUsage", undefined],
			["servedModelTracker", new ServedModelTracker()],
			["eventController", undefined],
		]);
		const historyCtx = new Proxy(this.ctx, {
			get(target, key) {
				if (fields.has(key)) return fields.get(key);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
			set(target, key, value) {
				if (fields.has(key)) fields.set(key, value);
				else Reflect.set(target, key, value, target);
				return true;
			},
		});
		const helpers = new UiHelpers(historyCtx);
		// The prompt a reply in the live tail reacts to (a compaction split their turn), and the reaction.
		let badged: { message: AgentMessage; emoji: string } | undefined;
		fields.set("addMessageToChat", (message: AgentMessage, options?: AddMessageOptions) => {
			const added = helpers.addMessageToChat(message, options);
			if (message === badged?.message) {
				const prompt = historyCtx.transcriptMessageComponents.get(message);
				if (isReactionTarget(prompt)) prompt.setReaction(badged.emoji);
			}
			historyCtx.transcriptMessageComponents.delete(message);
			return added;
		});

		// Where the stored history ends: at the tail's first entry, or, when no
		// display message follows the latest reset yet, at that reset entry, so a
		// turn added after it stays in the live tail on every later replay.
		const firstTailId = tail.messageEntryIds?.[0];
		const resetId =
			firstTailId === undefined
				? session.sessionManager.getBranch?.().findLast(entry => entry.type === "reset_boundary")?.id
				: undefined;
		const prefixEnd = (full: SessionContext): number | undefined => {
			const ids = full.messageEntryIds;
			if (firstTailId !== undefined) return ids?.indexOf(firstTailId);
			if (resetId === undefined) return tail.messages.length === 0 ? ids?.length : undefined;
			const branch = session.sessionManager.getBranch?.() ?? [];
			const resetAt = branch.findIndex(entry => entry.id === resetId);
			if (!ids || resetAt < 0) return undefined;
			const order = new Map(branch.map((entry, index) => [entry.id, index]));
			const end = ids.findIndex(id => (order.get(id) ?? -1) > resetAt);
			return end < 0 ? ids.length : end;
		};
		let prefix: SessionContext | undefined;
		const historicalPrefix = (): SessionContext => {
			if (prefix) return prefix;
			const full = session.buildTranscriptSessionContext({
				collapseCompactedHistory: false,
				includeTranscriptEntryIds: true,
				keepInFlightToolCalls: session.isStreaming,
				transcriptFromEntryId: this.#historyReplayStart(tail, limit),
			});
			const end = prefixEnd(full);
			if (end === undefined || end < 0)
				throw new Error("Could not locate the transcript tail in the session history");
			prefix = {
				...full,
				messages: full.messages.slice(0, end),
				cacheMissExplainedAt: full.cacheMissExplainedAt?.slice(0, end),
				messageEntryIds: undefined,
			};
			const reaction = this.#storedPromptReactions.get(tail);
			const at = reaction ? (full.messageEntryIds?.indexOf(reaction.entryId) ?? -1) : -1;
			if (reaction && at >= 0 && at < end) badged = { message: full.messages[at]!, emoji: reaction.emoji };
			return prefix;
		};
		const startSteps = (): Generator<ReadonlySet<Component> | null, void, void> =>
			(steps ??= helpers.#renderSessionContextSteps(historicalPrefix(), { historical: true }));
		const fail = (error: unknown): void => {
			if (disposed) return;
			done = true;
			if (onFailure) onFailure(error);
			else this.ctx.showError(`Could not replay transcript history: ${String(error)}`);
			this.ctx.ui.requestRender();
		};

		void (async () => {
			await waitForImmediate();
			if (disposed || generation !== this.#replayGeneration || this.ctx.viewSession !== session) return;
			if (steps) return;
			await refreshAssistantMessageLinkTargets(
				historyCtx,
				historicalPrefix().messages.filter((message): message is AssistantMessage => message.role === "assistant"),
				{ cacheTextBlocks: false },
			);
			if (disposed || generation !== this.#replayGeneration || this.ctx.viewSession !== session) return;
			startSteps();
			this.ctx.ui.requestRender();
		})().catch(fail);

		return {
			peek: width => {
				if (disposed) return null;
				if (pending) {
					if (pendingContainerId !== undefined) {
						const batch = container.rerenderOfferedBatch(width);
						if (batch) pending = { ...pending, rows: batch.rows };
					}
					return pending;
				}
				const generator = steps;
				if (!generator) return done ? null : undefined;
				for (let stepped = false; ; stepped = true) {
					const batch = container.peekBoundedBatch(width, HISTORICAL_BATCH_ROWS, done ? undefined : barrier);
					if (batch) {
						pendingContainerId = batch.id;
						pending = { id: ++sequence, rows: batch.rows };
						return pending;
					}
					container.discardCommitted();
					if (done) return container.children.length > 0 ? undefined : null;
					// The oldest block is preparing its rows (a figure's raster, a chart's
					// pick) and requests a frame when they land; blocks built behind it
					// meanwhile would all stay live. When that block is the barrier, the
					// messages that close it come first.
					if (container.headIsPreparing(barrier)) return undefined;
					if (stepped) break;
					for (let count = 0; count < TRANSCRIPT_RENDER_CHUNK_MESSAGES; count++) {
						const step = generator.next();
						if (step.done === true) {
							done = true;
							open = null;
							break;
						}
						open = step.value;
					}
					const current = open;
					barrier = current ? container.children.find(child => current.has(child)) : undefined;
					// An open block keeps every block after it live until later history
					// closes it; past the limit, the settled ones behind it become rows.
					if (current && container.children.length >= freezeAt) {
						container.freezeSettledBehind(current, width);
						freezeAt = container.children.length + HISTORICAL_OPEN_BLOCK_LIMIT;
					} else if (container.children.length < HISTORICAL_OPEN_BLOCK_LIMIT) {
						freezeAt = HISTORICAL_OPEN_BLOCK_LIMIT;
					}
				}
				// Every block of this chunk waits behind an open one: hand the frame
				// loop an empty page so the next step runs on a later turn.
				pendingContainerId = undefined;
				pending = { id: ++sequence, rows: [] };
				return pending;
			},
			acknowledge: id => {
				if (!pending || pending.id !== id) return;
				if (pendingContainerId !== undefined) {
					container.acknowledgeFinalizedBatch(pendingContainerId);
					container.discardCommitted();
					pendingContainerId = undefined;
				}
				pending = undefined;
			},
			dispose: () => {
				if (disposed) return;
				disposed = true;
				steps?.return();
				steps = undefined;
				pending = undefined;
				container.disposeChildren();
				sessionFields.clear();
				fields.clear();
			},
		};
	}

	#hasHistoricalPrefix(tail: SessionContext): boolean {
		if (tail.messages.some(message => message.role === "compactionSummary")) return true;
		return this.ctx.viewSession.sessionManager.getBranch?.().some(entry => entry.type === "reset_boundary") ?? false;
	}

	/** Recreate pre-compaction history when a synchronous tail rebuild clears scrollback. */
	configureHistoricalReplay(tail: SessionContext): void {
		this.#liveTailEpoch++;
		if (isNativeRendering() || cfgDisplayCollapseCompacted.get(settings) || !this.#hasHistoricalPrefix(tail)) {
			this.ctx.composer.setHistoricalReplay(undefined);
			this.#historicalTailId = undefined;
			this.#historicalTail = undefined;
			this.#historyInterrupted = false;
			return;
		}
		this.#historicalTailId = tail.messageEntryIds?.[0];
		this.#historicalTail = tail;
		this.#historyInterrupted = false;
		const generation = this.#replayGeneration;
		const createReplay = () => this.#createHistoricalReplay(tail, generation);
		this.ctx.composer.setHistoricalReplay(createReplay(), createReplay);
		this.ctx.ui.requestRender(true, { clearScrollback: true });
	}

	/**
	 * A failed rebuild keeps the transcript it meant to replace: configure that
	 * transcript's history replay again (the requests stopped it), so the next
	 * redraw still writes the history before the tail. History a request
	 * interrupted, this one or one it superseded, starts over after one
	 * scrollback clear.
	 */
	#restoreHistoricalReplay(generation: number): void {
		const tail = this.#historicalTail;
		const restart = this.#historyInterrupted;
		this.#historyInterrupted = false;
		if (tail === undefined) return;
		const createReplay = () => this.#createHistoricalReplay(tail, generation);
		this.ctx.composer?.setHistoricalReplay?.(restart ? createReplay() : undefined, createReplay);
		if (restart) this.ctx.ui.requestRender(true, { clearScrollback: true });
	}

	/**
	 * Where the stored history before `tail` ends on `branch` (exclusive): the
	 * boundary `#createHistoricalReplay` cuts the prefix at, the tail's first
	 * entry, or the latest reset when the tail is empty.
	 */
	#storedHistoryEnd(tail: SessionContext, branch: readonly SessionEntry[]): number {
		const firstTailId = tail.messageEntryIds?.[0];
		if (firstTailId !== undefined) return branch.findIndex(entry => entry.id === firstTailId);
		const resetAt = branch.findLastIndex(entry => entry.type === "reset_boundary");
		return resetAt >= 0 ? resetAt : tail.messages.length === 0 ? branch.length : 0;
	}

	/**
	 * The entry the history replay before `tail` starts at when its stored history holds more than
	 * `limit` messages: the first entry of the newest turn that leaves at least `limit` messages before
	 * the tail, so the replay opens on a prompt. `undefined` replays the whole history (no limit, or no
	 * more history than it). The walk reads only fields an older entry keeps in memory ({@link opensUserTurn});
	 * a message body is read back from the store only for the entries the replay then writes.
	 */
	#historyReplayStart(tail: SessionContext, limit: number): string | undefined {
		if (!(limit > 0)) return undefined;
		const branch = this.ctx.viewSession.sessionManager.getBranch?.() ?? [];
		const end = this.#storedHistoryEnd(tail, branch);
		let messages = 0;
		for (let index = end - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type === "message" || entry.type === "custom_message") messages++;
			if (messages >= limit && opensUserTurn(entry)) {
				return entry.id;
			}
		}
		return undefined;
	}

	/** Whether an entry of the stored history the configured replay writes matches. */
	#storedHistoryHas(match: (entry: SessionEntry) => boolean): boolean {
		const tail = this.#historicalTail;
		if (tail === undefined) return false;
		const branch = this.ctx.viewSession.sessionManager.getBranch?.() ?? [];
		const end = this.#storedHistoryEnd(tail, branch);
		for (let index = 0; index < end; index++) if (match(branch[index]!)) return true;
		return false;
	}

	/**
	 * Whether the stored history the configured replay writes holds the assistant
	 * reply sent at `timestamp`. The walk reads only `role` and `timestamp`,
	 * which cold entries keep in memory.
	 */
	storedHistoryHoldsReply(timestamp: number): boolean {
		return this.#storedHistoryHas(
			entry =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.timestamp === timestamp,
		);
	}

	/**
	 * Whether the stored history the configured replay writes holds a block the
	 * transcript presenters draw and `ids` names (`TranscriptBlock.id`; any such
	 * block when `undefined`). The journal holds three kinds: a tool call, found
	 * by its result's `toolCallId`; a `!`/`$` run; and a custom message of a type
	 * {@link addMessageToChat} wraps in a presented block
	 * ({@link holdsPresentedCustomMessage}), recorded as a `message` entry or, when
	 * sent while idle, a `custom_message` entry. The last two are named by their
	 * decimal timestamp. The walk reads only fields cold entries keep in memory
	 * (`role`, `toolCallId`, the message and entry timestamps) and a custom
	 * message's kind from its mark, so it reads no record back; a custom message
	 * not displayed still counts.
	 */
	storedHistoryHoldsPresentedBlock(ids?: ReadonlySet<string>): boolean {
		const named = (timestamp: number) => ids === undefined || ids.has(String(timestamp));
		return this.#storedHistoryHas(entry => {
			if (entry.type === "custom_message") {
				return holdsPresentedCustomMessage(entry) && named(new Date(entry.timestamp).getTime());
			}
			if (entry.type !== "message") return false;
			const message = entry.message;
			switch (message.role) {
				case "toolResult":
					return ids === undefined || ids.has(message.toolCallId);
				case "custom":
				case "hookMessage":
					return holdsPresentedCustomMessage(entry) && named(message.timestamp);
				case "bashExecution":
				case "pythonExecution":
					return named(message.timestamp);
				default:
					return false;
			}
		});
	}

	/**
	 * The transcript the live chat renders. With `showHistory` it is the tail
	 * after the stored history the replay writes, from the latest compaction's
	 * kept region, whatever background jobs run: a running job whose call lies
	 * behind the cut keeps its card in the strip after the tail
	 * ({@link mountRunningJobCard}). Without, the collapsed or whole transcript
	 * as `collapseCompacted` says.
	 */
	buildLiveTranscriptContext(
		showHistory: boolean,
		options: { collapseCompacted: boolean; keepInFlightToolCalls?: boolean },
	): SessionContext {
		const tail = this.ctx.viewSession.buildTranscriptSessionContext({
			collapseCompactedHistory: options.collapseCompacted || showHistory,
			...(options.keepInFlightToolCalls !== undefined
				? { keepInFlightToolCalls: options.keepInFlightToolCalls }
				: {}),
			...(showHistory ? { includeTranscriptEntryIds: true, keptCompactionDividers: true } : {}),
		});
		if (showHistory) this.#noteStoredPromptReaction(tail);
		return tail;
	}

	/**
	 * A compaction that splits a turn can open the live tail with a reply whose
	 * prompt is in the stored history. The whole transcript draws that reply's
	 * reaction on the prompt: record the prompt's entry and the emoji, so the
	 * history replay badges the prompt and the tail's reply drops the emoji. The
	 * prompt is found walking back from the cut past blocks that take no
	 * reaction, as {@link AssistantMessageComponent.reactionTargetIn} walks
	 * components: a user bubble before any reply.
	 */
	#noteStoredPromptReaction(tail: SessionContext): void {
		let reply: AssistantMessage | undefined;
		for (const message of tail.messages) {
			if (message.role === "assistant") reply = message;
			else if (message.role === "user") {
				if (!message.parentIrc && textContent(message.content)) return;
				continue;
			} else if (message.role !== "toolResult" || toolResultReplies(message.details).length === 0) continue;
			break;
		}
		const opening = reply
			? splitAssistantMessageToolTimeline(reply).beforeTools.content.find(
					content => content.type === "text" && content.text.length > 0,
				)
			: undefined;
		const emoji = opening?.type === "text" ? splitReaction(opening.text).emoji : undefined;
		if (emoji === undefined) return;
		const branch = this.ctx.viewSession.sessionManager.getBranch?.() ?? [];
		for (let index = this.#storedHistoryEnd(tail, branch) - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "assistant") return;
			if (message.role === "user" && !message.parentIrc && textContent(message.content)) {
				this.#storedPromptReactions.set(tail, { entryId: entry.id, emoji });
				return;
			}
		}
	}

	/**
	 * Drop the stored-history replay with the transcript it belongs to: a new
	 * session or a context reset clears scrollback, and the redraw it requests
	 * must not stream history from before it. The next rebuild configures a
	 * replay again from the session as it then stands.
	 */
	clearHistoricalReplay(): void {
		this.#replayGeneration++;
		this.#liveTailEpoch++;
		this.#historicalTailId = undefined;
		this.#historicalTail = undefined;
		this.#historyInterrupted = false;
		this.ctx.composer.setHistoricalReplay(undefined);
		// A replay building a replacement transcript stops writing, and the chat
		// is the displayed container again, so the clear that follows empties
		// what is on screen; the replay rolls nothing back when it settles.
		const staging = this.#staging;
		if (staging) {
			this.#staging = undefined;
			staging.cancelled = true;
			this.ctx.chatContainer = staging.displayed;
		}
		// A replay still in flight belonged to the cleared transcript and no
		// longer commits: nothing it would deliver is pending, so display
		// messages reach the chat live again.
		if (this.#replaysInFlight > 0) {
			this.#chatRenderedBeforeReplay = true;
			this.ctx.initialChatRendered = true;
		}
	}

	*#renderSessionContextSteps(
		sessionContext: SessionContext,
		options: RenderSessionContextOptions = {},
	): Generator<ReadonlySet<Component> | null, void, void> {
		// Preserved: message_start handler owns this lifecycle (see #783)
		this.ctx.pendingTools.clear();
		const runningAsyncJobs = this.ctx.viewSession.getAsyncJobSnapshot?.()?.running ?? [];
		// Reseed the cache-invalidation baseline: this rebuild re-derives every
		// turn's marker from usage, and the last turn becomes the live baseline.
		this.ctx.lastAssistantUsage = undefined;
		// Same for the served-model tracker: replaying history re-flags the first
		// occurrence of each substitution and carries the memory forward live.
		this.ctx.servedModelTracker = new ServedModelTracker();

		if (options.updateFooter) {
			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorBorderColor();
		}

		let readGroup: ReadToolGroupComponent | null = null;
		const readToolCallArgs = new Map<string, Record<string, unknown>>();
		const readToolCallAssistantComponents = new Map<string, AssistantMessageComponent>();
		// Defer per-turn metrics until the turn's tool results have materialized.
		// Read-only invisible turns attach the metrics to their shared compact
		// group; every other turn keeps the standalone row below its tool blocks.
		let pendingUsage: Usage | undefined;
		let pendingUsageDuration: number | undefined;
		let pendingUsageTtft: number | undefined;
		let pendingUsageTimestamp: number | undefined;
		let pendingReadUsageCallIds: string[] | undefined;
		let pendingUsageTurnElapsed: number | undefined;
		let turnStartedAt: number | undefined;
		const flushPendingUsage = () => {
			if (!pendingUsage) return;
			const usageAttached =
				pendingReadUsageCallIds !== undefined &&
				(readGroup?.attachUsage(
					pendingReadUsageCallIds,
					pendingUsage,
					pendingUsageDuration,
					pendingUsageTtft,
					pendingUsageTimestamp,
					pendingUsageTurnElapsed,
				) ??
					false);
			if (!usageAttached) {
				readGroup?.seal();
				readGroup = null;
				this.ctx.chatContainer.addChild(
					createUsageRowBlock(
						pendingUsage,
						pendingUsageDuration,
						pendingUsageTtft,
						pendingUsageTimestamp,
						pendingUsageTurnElapsed,
					),
				);
			}
			pendingUsage = undefined;
			pendingUsageDuration = undefined;
			pendingUsageTtft = undefined;
			pendingUsageTimestamp = undefined;
			pendingReadUsageCallIds = undefined;
			pendingUsageTurnElapsed = undefined;
		};
		// Rebuild-time mirror of the event controller's displaceable-poll
		// bookkeeping: a `wait` that found every watched job still running is
		// superseded by the next `wait` call, so a rebuilt transcript collapses a
		// repeated-poll run to its final snapshot instead of replaying the spam.
		let waitingPoll: ToolExecutionComponent | null = null;
		const resolveWaitingPoll = (nextToolName?: string) => {
			const previous = waitingPoll;
			if (!previous) return;
			waitingPoll = null;
			if (
				nextToolName === "wait" &&
				previous.isDisplaceableBlock() &&
				this.ctx.chatContainer.canDisplaceBlock(previous)
			) {
				this.ctx.chatContainer.removeChild(previous);
			}
			// Sealing finalizes the block and stops the waiting-poll spinner that
			// updateResult armed.
			previous.seal();
		};
		let todoSnapshot: ToolExecutionComponent | null = null;
		const resolveTodoSnapshot = (nextToolName?: string) => {
			const previous = todoSnapshot;
			if (!previous) return;
			if (!previous.isDisplaceableBlock()) {
				todoSnapshot = null;
				return;
			}
			if (previous.canBeDisplacedBy(nextToolName)) {
				todoSnapshot = null;
				this.ctx.chatContainer.removeChild(previous);
				previous.seal();
				return;
			}
			if (nextToolName !== undefined) return;
			todoSnapshot = null;
			previous.seal();
		};
		// Background job calls persist their initial `async.state === "running"`
		// result, but the job keeps streaming progress afterwards. Parked here
		// (not finalized) so replayed and live frames still route to the card;
		// the ids are handed back to the controller after the loop (#10447).
		const backgroundCallIds = new Set<string>();
		// The stored results of the live tail's job calls still running by their own account: a running job one of
		// them names has its card in the tail, so the strip after it draws no row for that job.
		const tailJobDetails: unknown[] = [];
		// The blocks later messages can still change or remove; a historical
		// replay retires only the blocks above the earliest of them. A pending
		// usage row and a read result without a group append below every block,
		// so they hold nothing back. The prompt a next reply may react to stays
		// open until that reply joins, since its reaction badge lands on the prompt.
		// Its lookup reads only the blocks added since the previous one: a long run
		// of notices after a prompt would otherwise be walked once per message.
		let reactionScan: { last: Component | undefined; target: Component | undefined } = {
			last: undefined,
			target: undefined,
		};
		const historicalOpenBlocks = (): ReadonlySet<Component> | null => {
			const open = new Set<Component>(this.ctx.pendingTools.values());
			for (const component of readToolCallAssistantComponents.values()) open.add(component);
			if (readGroup) open.add(readGroup);
			if (waitingPoll) open.add(waitingPoll);
			if (todoSnapshot) open.add(todoSnapshot);
			const children = this.ctx.chatContainer.children;
			const seen = reactionScan.last === undefined ? -1 : children.lastIndexOf(reactionScan.last);
			const added = seen < 0 ? children : children.slice(seen + 1);
			const decided = added.some(child => child instanceof AssistantMessageComponent || isReactionTarget(child));
			const target = seen < 0 || decided ? AssistantMessageComponent.reactionTargetIn(added) : reactionScan.target;
			reactionScan = { last: children.at(-1), target };
			if (target) open.add(target);
			return open.size > 0 ? open : null;
		};
		const messages = sessionContext.messages;
		const count = messages.length;
		// A live tail a compaction split from its prompt: its first reply reacts to
		// that prompt in the stored history, which draws the badge.
		let storedPrompt = this.#storedPromptReactions.has(sessionContext) ? STORED_PROMPT : undefined;
		for (let i = 0; i < count; i++) {
			// Yield BEFORE each message (except the first) rather than after: the
			// per-message body has several early `continue` paths (preserved live
			// results, image-only and grouped `read` results), and a trailing yield
			// is skipped by all of them. A large parallel-read batch is entirely
			// such results, so an after-body yield never trips the chunk counter and
			// the whole batch replays in one event-loop turn. Yielding at the top of
			// the next iteration is reached no matter how the prior message exited.
			if (i > 0) {
				if (options.historical) delete messages[i - 1];
				yield options.historical ? historicalOpenBlocks() : null;
			}
			const message = messages[i]!;
			if (message.role !== "toolResult") flushPendingUsage();
			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				const timeline = splitAssistantMessageToolTimeline(message);
				this.ctx.addMessageToChat(message, { reuseSettledComponent: options.reuseSettledComponents });
				const lastChild = this.ctx.chatContainer.children[this.ctx.chatContainer.children.length - 1];
				const assistantComponent = lastChild instanceof AssistantMessageComponent ? lastChild : undefined;
				if (storedPrompt) {
					assistantComponent?.pickReactionTarget([storedPrompt]);
					storedPrompt = undefined;
				}
				if (assistantComponent) {
					const usage = message.usage;
					const explained = sessionContext.cacheMissExplainedAt?.[i] ?? false;
					if (cfgDisplayCacheMissMarker.get(this.ctx.settings) && !explained) {
						const invalidation = detectCacheInvalidation(this.ctx.lastAssistantUsage, usage);
						if (invalidation) assistantComponent.setCacheInvalidation(invalidation);
					}
					if (usage.cacheRead + usage.cacheWrite + usage.input > 0) {
						this.ctx.lastAssistantUsage = usage;
					}
					assistantComponent.setServedModelMismatch(this.ctx.servedModelTracker.check(message));
				}
				const hasVisibleAssistantContent = assistantHasVisibleContent(message);
				if (hasVisibleAssistantContent) {
					// Rebuild reconstructs immutable history; seal (not finalize) because
					// a pending entry otherwise keeps the group active indefinitely.
					readGroup?.seal();
					readGroup = null;
				}
				const errorPresentation = resolveAssistantErrorPresentation(message, this.ctx.viewSession.retryAttempt);
				const hasErrorStop = errorPresentation.kind === "full";
				const errorMessage = hasErrorStop ? errorPresentation.text : null;
				const appendAssistantSegment = (toolCallId: string) => {
					const segment = timeline.afterToolCalls.get(toolCallId);
					if (!segment || !assistantHasVisibleContent(segment)) return;
					const component = createAssistantMessageComponent(
						this.ctx,
						segment,
						getAssistantMessageLinkTargets(this.ctx),
						timeline.contentOffsets.get(toolCallId),
					);
					this.ctx.chatContainer.addChild(component);
				};

				// Render tool call components
				for (const content of message.content) {
					if (content.type !== "toolCall") {
						continue;
					}
					const afterToolSegment = timeline.afterToolCalls.get(content.id);
					if (options.preservedLiveToolCallIds?.has(content.id)) {
						appendAssistantSegment(content.id);
						continue;
					}
					const tool = this.ctx.viewSession.getToolByName(content.name);
					const renderToolName = toolRenderName(content.name, tool);
					resolveWaitingPoll(renderToolName);

					if (renderToolName === "read" && readArgsCollapseIntoGroup(content.arguments)) {
						if (hasErrorStop && errorMessage) {
							if (!readGroup) {
								readGroup = new ReadToolGroupComponent({
									showContentPreview: cfgReadToolResultPreview.get(this.ctx.settings),
								});
								readGroup.setExpanded(this.ctx.toolOutputExpanded);
								this.ctx.chatContainer.addChild(readGroup);
							}
							readGroup.updateArgs(content.arguments, content.id);
							readGroup.updateResult(
								{ content: [{ type: "text", text: errorMessage }], isError: true },
								false,
								content.id,
							);
						} else if (afterToolSegment) {
							if (!readGroup) {
								readGroup = new ReadToolGroupComponent({
									showContentPreview: cfgReadToolResultPreview.get(this.ctx.settings),
								});
								readGroup.setExpanded(this.ctx.toolOutputExpanded);
								this.ctx.chatContainer.addChild(readGroup);
							}
							readGroup.updateArgs(content.arguments, content.id);
							this.ctx.pendingTools.set(content.id, readGroup);
							if (assistantComponent) {
								readToolCallAssistantComponents.set(content.id, assistantComponent);
								if (this.ctx.viewSession.isStreaming) {
									this.ctx.eventController?.inheritReadToolAssistant(content.id, assistantComponent);
								}
							}
						} else {
							const normalizedArgs = normalizeToolArgs(content.arguments);
							readToolCallArgs.set(content.id, normalizedArgs);
							if (assistantComponent) {
								readToolCallAssistantComponents.set(content.id, assistantComponent);
							}
						}
						appendAssistantSegment(content.id);
						continue;
					}

					readGroup?.seal();
					readGroup = null;
					const partialJson = getStreamingPartialJson(content);
					// Mid-stream rebuild (theme change, settings, focus replay): decode
					// display args from the raw stream exactly like the live reveal path.
					// The provider-parsed `arguments` lag the stream by up to a throttled
					// parse window, so spreading them alone would freeze a long write/edit
					// preview at its last full parse.
					const rawInput = content.customWireName !== undefined;
					const renderArgs = partialJson
						? decodeStreamedToolArgs(partialJson, {
								rawInput,
								fullArgs: content.arguments,
								streamingStringKeys: streamingStringKeysForTool(renderToolName, rawInput),
							})
						: content.arguments;
					const component = createToolCallBlock(this.ctx, {
						name: renderToolName,
						args: renderArgs,
						tool,
						id: content.id,
						cwd: this.ctx.viewSession.sessionManager.getCwd(),
					});
					// Persisted args are final: settle a reply's text now. Cards keep their own args-complete timing.
					if (!partialJson && component instanceof ReplyWriteComponent) component.setArgsComplete();
					component.setExpanded(this.ctx.toolOutputExpanded);
					this.ctx.chatContainer.addChild(component);

					if (hasErrorStop && errorMessage) {
						component.updateResult(
							{ content: [{ type: "text", text: errorMessage }], isError: true },
							false,
							content.id,
						);
					} else {
						this.ctx.pendingTools.set(content.id, component);
					}
					appendAssistantSegment(content.id);
				}
				// Dangling toolCalls (no result on the resolved path — failed or
				// retried turns, results on sibling branches) were stripped by the
				// context build; surface a placeholder so the turn's activity is
				// visibly elided instead of silently vanishing (the "bare thinking
				// lines" transcript trap).
				const strippedToolCalls = (message as AgentMessage & StrippedToolCallsMarker).strippedToolCalls ?? 0;
				if (strippedToolCalls > 0) {
					this.ctx.chatContainer.addChild(
						new StrippedToolCallsPlaceholder(strippedToolCalls, !this.ctx.hideToolActivity),
					);
				}
				pendingUsage =
					cfgDisplayShowTokenUsage.get(this.ctx.settings) && assistantUsageIsBilled(message.usage)
						? message.usage
						: undefined;
				pendingUsageDuration = message.duration;
				pendingUsageTtft = message.ttft;
				pendingUsageTimestamp = message.timestamp;
				pendingReadUsageCallIds = pendingUsage ? groupedReadUsageCallIds(message) : undefined;
				pendingUsageTurnElapsed = cfgDisplayShowTurnTime.get(this.ctx.settings)
					? turnElapsedMs(turnStartedAt, message)
					: undefined;
			} else if (message.role === "toolResult") {
				if (!options.historical && parksAsBackground(message.toolName, message.details)) {
					tailJobDetails.push(message.details);
				}
				if (options.preservedLiveToolCallIds?.has(message.toolCallId)) continue;
				const pendingReadComponent = this.ctx.pendingTools.get(message.toolCallId);
				// Mirror the call side: resolve the wire toolName through the registry
				// so aliased results route under the canonical name their call used.
				const tool = this.ctx.viewSession.getToolByName(message.toolName);
				const renderToolName = toolRenderName(message.toolName, tool);
				const isReadGroupResult =
					renderToolName === "read" &&
					(!pendingReadComponent || pendingReadComponent instanceof ReadToolGroupComponent);
				if (isReadGroupResult) {
					const assistantComponent = readToolCallAssistantComponents.get(message.toolCallId);
					if (this.ctx.viewSession.isStreaming) {
						this.ctx.eventController?.inheritReadToolAssistant(message.toolCallId, undefined);
					}
					const images: ImageContent[] = message.content.filter(
						(content): content is ImageContent => content.type === "image",
					);
					const mediaPath = readMediaPath(message.details);
					if (mediaPath && images.length === 0)
						assistantComponent?.setToolResultImages(message.toolCallId, [], mediaPath);
					if (images.length > 0 && assistantComponent) {
						assistantComponent.setToolResultImages(message.toolCallId, images, mediaPath);
						const hasText = message.content.some(c => c.type === "text");
						if (!hasText && cfgTerminalShowImages.get(settings)) {
							if (pendingReadComponent) {
								pendingReadComponent.updateResult(message, false, message.toolCallId);
								this.ctx.pendingTools.delete(message.toolCallId);
							}
							readToolCallArgs.delete(message.toolCallId);
							readToolCallAssistantComponents.delete(message.toolCallId);
							continue;
						}
					}
					let component = this.ctx.pendingTools.get(message.toolCallId);
					if (!component) {
						if (!readGroup) {
							readGroup = new ReadToolGroupComponent({
								showContentPreview: cfgReadToolResultPreview.get(this.ctx.settings),
							});
							readGroup.setExpanded(this.ctx.toolOutputExpanded);
							this.ctx.chatContainer.addChild(readGroup);
						}
						const args = readToolCallArgs.get(message.toolCallId);
						if (args) {
							readGroup.updateArgs(args, message.toolCallId);
						}
						component = readGroup;
						this.ctx.pendingTools.set(message.toolCallId, readGroup);
					}
					component.updateResult(message, false, message.toolCallId);
					this.ctx.pendingTools.delete(message.toolCallId);
					readToolCallArgs.delete(message.toolCallId);
					readToolCallAssistantComponents.delete(message.toolCallId);
					continue;
				}

				// Match tool results to pending tool components
				const component = this.ctx.pendingTools.get(message.toolCallId);
				if (component) {
					const frame = this.ctx.viewSession.toolExecutionUpdate?.(message.toolCallId)?.partialResult;
					// Only the live tail parks a card: on its job's kept frame, or on its stored result while a job
					// it names runs. The history replay writes the call's stored state, settled by a final frame, and
					// the strip after the tail holds the live card of a running job whose call it does not draw
					// ({@link EventController.mountRunningJobs}).
					const isBackground =
						parksAsBackground(message.toolName, message.details) &&
						(frame !== undefined
							? options.historical !== true || isSettledJobFrame(frame.details)
							: options.historical !== true &&
								runningAsyncJobs.some(job => detailsNameJob(message.details, job)));
					const settled = isBackground && isSettledJobFrame(frame?.details);
					// A background job call's persisted result is only its "still running"
					// snapshot; the job's latest frame supersedes it. Until that frame
					// settles, keep the card partial, parked, and in `pendingTools` so
					// later live progress frames land on it instead of hitting the
					// no-pending-component early return (#10447).
					if (settled) {
						settleWithJobFrame(component, frame, message.toolCallId);
					} else if (frame && isBackground) {
						component.updateResult(frame, true, message.toolCallId);
					} else {
						component.updateResult(message, isBackground, message.toolCallId);
					}
					if (isBackground && !settled) {
						component.parkAsBackground();
						backgroundCallIds.add(message.toolCallId);
					} else {
						this.ctx.pendingTools.delete(message.toolCallId);
						if (
							renderToolName === "wait" &&
							component instanceof ToolExecutionComponent &&
							component.isDisplaceableBlock()
						) {
							waitingPoll = component;
						} else if (
							renderToolName === "todo" &&
							component instanceof ToolExecutionComponent &&
							component.canBeDisplacedBy("todo")
						) {
							// A successful todo result supersedes the prior live snapshot. Failed
							// follow-ups return false from canBeDisplacedBy("todo"), so the
							// last-good panel stays on screen.
							resolveTodoSnapshot("todo");
							todoSnapshot = component;
						}
					}
				}
				for (const reply of toolResultReplies(message.details)) {
					this.ctx.chatContainer.addChild(createAssistantMessageComponent(this.ctx, replyDisplayMessage(reply)));
				}
			} else {
				readGroup?.seal();
				readGroup = null;
				// A user prompt closes the displacement window, same as the live path.
				if (message.role === "user") resolveWaitingPoll();
				if (message.role === "user") resolveTodoSnapshot();
				// Only genuinely user-attributed prompts anchor the delta; a mid-run
				// agent-attributed `user` message (advisor tool-loop redirect) must not.
				if (message.role === "user" && message.attribution !== "agent") turnStartedAt = message.timestamp;
				// A synthetic developer message initiates a fresh run (auto-continue,
				// /goal, approved plan): replay must not inherit the preceding user
				// prompt's timestamp, mirroring the live agent_start clear. Same-turn
				// continuation reminders (todo, plan) are persisted developer messages
				// WITHOUT the synthetic marker, so their anchor survives the rebuild.
				if (message.role === "developer" && message.synthetic) {
					// A deliberate operator action (`.`, `c` continue shortcut) is the
					// turn's own prompt: anchor the delta to it instead of clearing.
					if (message.userInitiated) turnStartedAt = message.timestamp;
					else turnStartedAt = undefined;
				}
				if (message.role === "custom" && isUserTurnInitiator(message as CustomMessage)) {
					turnStartedAt = message.timestamp;
				}
				// All other messages use standard rendering
				this.ctx.addMessageToChat(message, { reuseSettledComponent: options.reuseSettledComponents });
			}
		}
		if (options.historical && count > 0) delete messages[count - 1];
		flushPendingUsage();

		// The trailing read run has no following break to close it; seal so the
		// rebuilt group can retire as history even with a never-persisted result.
		readGroup?.seal();
		// A trailing waiting poll is final history on rebuild; seal it and stop
		// its spinner timer.
		resolveWaitingPoll();
		// A trailing todo snapshot is live state, not history: when the rebuild
		// runs mid-turn (settings overlay close, focus attach during streaming),
		// hand it back to the controller so a follow-up `todo` update keeps
		// displacing instead of stacking. Idle rebuilds (resume / compaction)
		// fall through to the seal path so the snapshot retires as history.
		if (todoSnapshot && this.ctx.viewSession.isStreaming) {
			this.ctx.eventController?.inheritDisplaceableTodo(todoSnapshot);
			todoSnapshot = null;
		} else {
			resolveTodoSnapshot();
		}
		// Same mid-turn handoff for the prompt→yield delta: focus attach and
		// mid-turn rebuilds reset the controller's turn start before replaying,
		// so the in-flight assistant `message_end` would otherwise render the
		// usage row without the elapsed figure. Mirrors inheritDisplaceableTodo.
		if (this.ctx.viewSession.isStreaming) {
			this.ctx.eventController?.inheritTurnStart(turnStartedAt);
		}
		// Re-register parked background cards with the controller: focus
		// attach resets its `#backgroundCallIds` before replaying, and unlike
		// the todo/turn handoffs this must run whether or not the session streams
		// — a background job keeps running while the main session sits idle
		// (#10447). Membership is re-checked against `pendingTools`.
		if (backgroundCallIds.size > 0) {
			this.ctx.eventController?.markBackgroundCalls(backgroundCallIds);
		}
		if (!options.historical) {
			this.ctx.eventController?.mountRunningJobs({
				preserved: options.preservedLiveToolCallIds,
				jobDetails: tailJobDetails,
			});
		}
		// The idle recap is journaled only in history.db, never in the session file, so a replay
		// (resume, /restart, rebuild) would drop it. Re-show the newest one while the conversation
		// has not moved since it was recorded and the view still stands at that point.
		const sessionManager = this.ctx.viewSession.sessionManager;
		const tip =
			options.historical || this.ctx.viewSession.isStreaming ? undefined : sessionManager.getConversationTip();
		if (tip) {
			const [recap] = listSessionRecaps({ sessionIds: [sessionManager.getSessionId()], limit: 1 });
			// `createdAt` has second precision; a recap lands at least a second after the turn it follows.
			if (recap && recap.createdAt * 1000 > Date.parse(tip.timestamp)) {
				const text = previewLine(recap.recap, TRUNCATE_LENGTHS.RECAP);
				if (text) this.ctx.chatContainer.addChild(new RecapNotice(text));
			}
		}

		// Entries still in `pendingTools` are toolCalls whose result never landed
		// during the replay — with `keepInFlightToolCalls` these are exactly the
		// turn's in-flight calls (assistant turn persisted at message_end, tool
		// still executing). While the viewed session streams, keep them tracked so
		// the live event stream routes `tool_execution_update`/`_end` into the
		// rebuilt components instead of dropping the result; their args are final,
		// so mark them complete. Idle rebuilds have no result coming: seal so the
		// blocks can retire as history, then clear them so reconstructed historical
		// components never leak into active tracking.
		// (`rebuildChatFromMessages` builds its context WITHOUT dangling calls and
		// restores its own preserved live components afterwards — for that caller
		// the map is empty here either way.)
		if (this.ctx.viewSession.isStreaming) {
			for (const [toolCallId, component] of this.ctx.pendingTools) {
				component.setArgsComplete(toolCallId);
				if (this.ctx.eventController?.hasToolExecutionStarted(toolCallId)) {
					component.setExecutionStarted(toolCallId);
				}
			}
		} else {
			for (const [toolCallId, component] of this.ctx.pendingTools) {
				// A parked background job keeps running even while the main session
				// is idle, so leave its card pending — sealing and clearing it would
				// drop the replayed snapshot and every later job frame (#10447).
				if (backgroundCallIds.has(toolCallId)) {
					component.setArgsComplete(toolCallId);
					continue;
				}
				component.seal();
				this.ctx.pendingTools.delete(toolCallId);
			}
		}
		this.ctx.ui.requestRender();
	}

	/**
	 * Fast-path history rewind (esc-esc branch, /tree rewind to an ancestor):
	 * drop the rendered components at/after `message` in place instead of the
	 * destructive clear-scrollback replay. Rows already committed to native
	 * scrollback are immutable, so the drop is expressible only while every
	 * affected block is still wholly inside the visible window; returns false
	 * when the caller must fall back to
	 * `renderInitialMessages({ clearTerminalHistory: true })`.
	 *
	 * Callers must have already rewound the session so that `message` and
	 * everything after it are no longer part of the view session's transcript.
	 */
	truncateTranscriptFromMessage(message: AgentMessage): boolean {
		if (!this.ctx.initialChatRendered || this.ctx.focusedAgentId || this.ctx.viewSession.isStreaming) return false;
		if (this.ctx.composer?.hasPendingHistoricalReplay?.()) return false;
		// In-flight blocks route future events into their components; a rewind
		// with any of them live takes the full-replay path instead.
		if (
			this.ctx.pendingTools.size > 0 ||
			this.ctx.pendingBashComponents.length > 0 ||
			this.ctx.pendingPythonComponents.length > 0
		) {
			return false;
		}
		const chat = this.ctx.chatContainer;
		const cut = this.ctx.transcriptMessageComponents.get(message);
		if (!cut) return false;
		const index = chat.children.indexOf(cut);
		if (index < 0) return false;
		// Every dropped block must still be uncommitted: removing rows already on
		// the tape is an interior deletion of committed history the render engine
		// cannot express (see TranscriptContainer.isBlockUncommitted).
		for (let i = index; i < chat.children.length; i++) {
			if (!chat.canRemoveBlock(chat.children[i]!)) return false;
		}
		// Ground truth for the surviving prefix. The cut message still present
		// means the session was not actually rewound past it — bail before
		// mutating anything.
		const collapseCompacted = cfgDisplayCollapseCompacted.get(settings);
		const showHistory = !collapseCompacted && !isNativeRendering();
		const context = this.buildLiveTranscriptContext(showHistory, { collapseCompacted });
		if (
			showHistory &&
			this.#historicalTailId !== undefined &&
			context.messageEntryIds?.[0] !== this.#historicalTailId
		) {
			return false;
		}
		for (const remaining of context.messages) {
			if (remaining === message) return false;
		}
		const dropped = chat.children.slice(index);
		for (let i = dropped.length - 1; i >= 0; i--) {
			const child = dropped[i]!;
			chat.removeChild(child);
			child.dispose?.();
		}
		// Prune the settled-component cache to the surviving messages — dropped
		// entries stay strongly reachable through the session tree and would
		// otherwise pin their components' layout caches (same rationale as
		// rebuildChatFromMessages).
		const retained = new WeakMap<AgentMessage, Component>();
		for (const remaining of context.messages) {
			const component = this.ctx.transcriptMessageComponents.get(remaining);
			if (component) retained.set(remaining, component);
		}
		this.ctx.transcriptMessageComponents = retained;
		// Reseed the cache-invalidation baseline from the surviving transcript
		// (mirrors the replay path's billed-usage rule).
		let baseline: Usage | undefined;
		for (let i = context.messages.length - 1; i >= 0; i--) {
			const candidate = context.messages[i]!;
			if (candidate.role !== "assistant") continue;
			const usage = candidate.usage;
			if (usage.cacheRead + usage.cacheWrite + usage.input > 0) {
				baseline = usage;
				break;
			}
		}
		this.ctx.lastAssistantUsage = baseline;
		this.ctx.statusLine.invalidate();
		this.ctx.updateEditorBorderColor();
		this.ctx.ui.requestRender();
		return true;
	}

	/**
	 * Render the stored historical prefix on demand, followed by the live tail.
	 * The prefix ends where the mounted tail starts, the tail the chat was built
	 * from: a cut computed now could differ (a background job that has ended
	 * since keeps its turn in the mounted tail until the next rebuild).
	 */
	async renderCompleteTranscript(width: number): Promise<readonly string[]> {
		if (cfgDisplayCollapseCompacted.get(settings) || isNativeRendering()) return this.ctx.chatContainer.render(width);
		const session = this.ctx.viewSession;
		if (session.sessionManager.isHistoryLoaded?.() === false) await session.sessionManager.loadHistory?.();
		const tail = this.#historicalTail;
		if (tail === undefined || !this.#hasHistoricalPrefix(tail)) return this.ctx.chatContainer.render(width);
		const generation = this.#replayGeneration;
		const epoch = this.#liveTailEpoch;
		let failure: unknown;
		const replay = this.#createHistoricalReplay(
			tail,
			generation,
			error => {
				failure = error ?? new Error("History replay failed");
			},
			0,
		);
		const rows: string[] = [];
		try {
			for (;;) {
				if (this.ctx.viewSession !== session) {
					throw new Error("The session changed while rendering the transcript");
				}
				if (generation !== this.#replayGeneration || epoch !== this.#liveTailEpoch) {
					throw new Error("The transcript changed while rendering; run the command again");
				}
				const batch = replay.peek(width);
				if (batch === null) {
					if (failure !== undefined) throw failure;
					break;
				}
				if (batch === undefined) {
					await waitForImmediate();
					continue;
				}
				rows.push(...batch.rows);
				replay.acknowledge(batch.id);
			}
			return [...rows, ...this.ctx.chatContainer.render(width)];
		} finally {
			replay.dispose();
		}
	}

	/**
	 * Rebuild the transcript from the view session. Calls run one at a time; a call
	 * superseded by a newer one before or during its replay rolls back without
	 * committing or clearing terminal history, so only the latest request paints.
	 */
	renderInitialMessages(options: RenderInitialMessagesOptions = {}): Promise<void> {
		const generation = ++this.#replayGeneration;
		// A history replay still writing is interrupted; the newest request
		// inherits that, also from requests it supersedes.
		if (this.ctx.composer?.hasPendingHistoricalReplay?.() === true) this.#historyInterrupted = true;
		this.ctx.composer?.setHistoricalReplay?.(undefined);
		// Close the display gate at request time, not when the queued replay starts:
		// a display message persisted in between must reach the chat only through
		// the replay, never also live (issue #1955).
		if (this.#replaysInFlight++ === 0) this.#chatRenderedBeforeReplay = this.ctx.initialChatRendered;
		this.ctx.initialChatRendered = false;
		const run = this.#replayTail
			.then(() => this.#renderInitialMessages(options, generation))
			.catch((error: unknown) => {
				// A replay that throws before its rollback (building the transcript context)
				// must not leave live display closed until some later replay, nor the kept
				// transcript without its history.
				if (generation === this.#replayGeneration) {
					this.ctx.initialChatRendered = this.#chatRenderedBeforeReplay;
					this.#restoreHistoricalReplay(generation);
				}
				throw error;
			})
			.finally(() => {
				this.#replaysInFlight--;
			});
		this.#replayTail = run.catch(() => {});
		return run;
	}

	/**
	 * Make a transcript replay still in flight rebuild its components with the current extension
	 * text renderers and link schemes before it commits. Components take both when built, so a
	 * change while a replay yields would otherwise stay on the committed transcript. Returns
	 * whether a replay was in flight; the caller then leaves the redraw to it.
	 */
	restartTranscriptReplay(): boolean {
		if (this.#replaysInFlight === 0) return false;
		this.#textRendererSetVersion++;
		this.#textRendererSetChangedDuringReplay = true;
		return true;
	}

	async #renderInitialMessages(options: RenderInitialMessagesOptions, generation: number): Promise<void> {
		if (generation !== this.#replayGeneration) return;
		// The replay reads the session's branch and counts its compactions: a session read from its newest compaction
		// on reads the entries before the cut first, or both meet its fence.
		if (this.ctx.viewSession.sessionManager.isHistoryLoaded?.() === false) {
			await this.ctx.viewSession.sessionManager.loadHistory?.();
			if (generation !== this.#replayGeneration) return;
		}
		let showHistory = false;
		const buildReplayContext = () => {
			const collapseCompacted = cfgDisplayCollapseCompacted.get(settings);
			showHistory = !collapseCompacted && !isNativeRendering() && !options.forceFullHistory;
			return this.buildLiveTranscriptContext(showHistory, {
				collapseCompacted,
				keepInFlightToolCalls: this.ctx.viewSession.isStreaming,
			});
		};
		let contextRendererSetVersion = this.#textRendererSetVersion;
		let context = buildReplayContext();
		let replayEntryCount = this.ctx.viewSession.sessionManager.getEntries().length;

		// Build against a detached container. Incremental construction still yields
		// to terminal input, while paints keep using the complete visible transcript
		// until the replacement is ready to swap in.
		const visibleChatContainer = this.ctx.chatContainer;
		const stagedChatContainer = new TranscriptContainer();
		stagedChatContainer.setToolActivityVisible(!this.ctx.hideToolActivity);
		const preservedChatChildren = options.preserveExistingChat ? [...visibleChatContainer.children] : undefined;
		const previousTranscriptMessageComponents = this.ctx.transcriptMessageComponents;
		const previousPendingTools = this.ctx.pendingTools;
		const previousPendingBashComponents = this.ctx.pendingBashComponents;
		const previousPendingPythonComponents = this.ctx.pendingPythonComponents;
		const previousLastAssistantUsage = this.ctx.lastAssistantUsage;
		const previousServedModelTracker = this.ctx.servedModelTracker;
		const staging = { displayed: visibleChatContainer, cancelled: false };
		const renderOptions = {
			updateFooter: true,
			cancelled: () => staging.cancelled,
		};
		let swapped = false;
		let committed = false;
		let replayAttempts = 0;
		try {
			// Resolve before replacing live component maps: streaming events may arrive during filesystem I/O.
			await refreshAssistantMessageLinkTargets(
				this.ctx,
				context.messages.filter((message): message is AssistantMessage => message.role === "assistant"),
			);
			if (generation !== this.#replayGeneration) return;

			this.ctx.chatContainer = stagedChatContainer;
			this.#staging = staging;
			swapped = true;
			this.ctx.transcriptMessageComponents = new WeakMap<AgentMessage, Component>();
			this.ctx.pendingTools = new Map<string, ToolExecutionHandle>();
			// Drops deferred bash/python blocks with the old transcript, then repaints
			// the queued-message bar from the live session queue: a mid-turn rebuild
			// (rewind, /tree) keeps the queue, so it must stay visible and editable.
			this.ctx.pendingShellContainer.disposeChildren();
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.pendingBashComponents = [];
			this.ctx.pendingPythonComponents = [];
			while (true) {
				const passRendererSetVersion = contextRendererSetVersion;
				if (this.ctx.viewSession.isStreaming) {
					// Live events mutate the same component maps; keep their replay atomic so
					// a delta cannot land halfway through rebuilding its pending tool block.
					this.ctx.renderSessionContext(context, renderOptions);
				} else {
					await this.ctx.renderSessionContextIncrementally(context, renderOptions);
				}
				if (generation !== this.#replayGeneration) return;
				const entriesChanged = this.ctx.viewSession.sessionManager.getEntries().length !== replayEntryCount;
				if (!entriesChanged && passRendererSetVersion === this.#textRendererSetVersion) {
					break;
				}
				replayAttempts++;
				if (replayAttempts >= TRANSCRIPT_REPLAY_MAX_ATTEMPTS) {
					// A source keeps persisting entries faster than a full replay pass
					// completes. Accept the transcript just replayed instead of
					// restarting forever (see TRANSCRIPT_REPLAY_MAX_ATTEMPTS).
					logger.warn("renderInitialMessages: transcript replay did not converge; accepting current replay", {
						attempts: replayAttempts,
						replayEntryCount,
						currentEntryCount: this.ctx.viewSession.sessionManager.getEntries().length,
					});
					break;
				}
				// An extension persisted a display message, or the extension text renderer set
				// changed, while the transcript replay yielded. The display callback stayed gated by
				// initialChatRendered; discard the stale partial tree and replay the current session
				// once more instead of letting a reentrant synchronous rebuild interleave.
				contextRendererSetVersion = this.#textRendererSetVersion;
				context = buildReplayContext();
				replayEntryCount = this.ctx.viewSession.sessionManager.getEntries().length;
				await refreshAssistantMessageLinkTargets(
					this.ctx,
					context.messages.filter((message): message is AssistantMessage => message.role === "assistant"),
				);
				if (generation !== this.#replayGeneration) return;
				stagedChatContainer.disposeChildren();
				this.ctx.transcriptMessageComponents = new WeakMap<AgentMessage, Component>();
				this.ctx.pendingTools.clear();
				this.ctx.pendingBashComponents = [];
				this.ctx.pendingPythonComponents = [];
			}

			const replayedChatChildren = [...stagedChatContainer.children];
			stagedChatContainer.clear();
			this.ctx.chatContainer = visibleChatContainer;
			if (preservedChatChildren) {
				visibleChatContainer.clear();
			} else {
				visibleChatContainer.disposeChildren();
			}
			for (const child of replayedChatChildren) {
				visibleChatContainer.addChild(child);
			}
			if (preservedChatChildren) {
				for (const child of preservedChatChildren) {
					visibleChatContainer.addChild(child);
				}
			}
			committed = true;
			options.onCommit?.(context);

			// Show compaction info if session was compacted.
			const allEntries = this.ctx.viewSession.sessionManager.getEntries();
			let compactionCount = 0;
			for (const entry of allEntries) {
				if (entry.type === "compaction") {
					compactionCount++;
				}
			}
			if (compactionCount > 0) {
				const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
				this.ctx.showStatus(`Session compacted ${times}`);
			}
			// Rows of the previous transcript already in native scrollback were drawn with the old
			// text renderer set; retire them as the direct renderer-change rebuild does.
			const staleRendererRows = this.#textRendererSetChangedDuringReplay && this.#chatRenderedBeforeReplay;
			this.#textRendererSetChangedDuringReplay = false;
			const replayHistory = showHistory && this.#hasHistoricalPrefix(context);
			this.#historicalTailId = replayHistory ? context.messageEntryIds?.[0] : undefined;
			this.#historicalTail = replayHistory ? context : undefined;
			// The committed transcript replaces whatever history the requests interrupted.
			this.#historyInterrupted = false;
			if (replayHistory) {
				const createReplay = () => this.#createHistoricalReplay(context, generation);
				this.ctx.composer.setHistoricalReplay(createReplay(), createReplay);
			}
			if (options.clearTerminalHistory || staleRendererRows || replayHistory) {
				this.ctx.ui.requestRender(true, { clearScrollback: true });
			} else {
				this.ctx.ui.requestRender();
			}
		} finally {
			if (this.#staging === staging) this.#staging = undefined;
			if (!committed) {
				// Roll back what the staging replaced, unless a transcript clear
				// cancelled it: that clear owns the chat and its maps from then on.
				if (swapped && !staging.cancelled) {
					this.ctx.chatContainer = visibleChatContainer;
					this.ctx.transcriptMessageComponents = previousTranscriptMessageComponents;
					this.ctx.pendingTools = previousPendingTools;
					this.ctx.pendingBashComponents = previousPendingBashComponents;
					this.ctx.pendingPythonComponents = previousPendingPythonComponents;
					this.ctx.lastAssistantUsage = previousLastAssistantUsage;
					this.ctx.servedModelTracker = previousServedModelTracker;
				}
				stagedChatContainer.disposeChildren();
			}
			// Only the replay that still owns the current generation sets the gate:
			// one superseded by a newer request leaves it closed for that request,
			// and one cancelled with its transcript leaves it as the cancel set it.
			if (committed) this.#chatRenderedBeforeReplay = true;
			if (generation === this.#replayGeneration) this.ctx.initialChatRendered = this.#chatRenderedBeforeReplay;
		}
	}

	clearEditor(): void {
		if (cfgComposerRecallClearedDrafts.get(this.ctx.settings)) this.ctx.editor.clearDraftForRecall();
		else this.ctx.editor.clearDraft();
		this.ctx.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.ctx.present(TranscriptNotice.line("error", errorMessage));
	}

	showWarning(warningMessage: string, options?: { hideWithToolActivity?: boolean }): void {
		const notice = TranscriptNotice.line("warning", warningMessage);
		this.ctx.present(options?.hideWithToolActivity ? new ToolActivityContainer(notice) : notice);
	}

	showNewVersionNotification(newVersion: string): void {
		const title = "Update Available";
		const prefix = `New version ${newVersion} is available. Run: `;
		const command = "omp update";
		const native = noticeRow(
			"info",
			[
				span("Update available", "strong"),
				span(` · New version ${newVersion} is available. Run `),
				span(command, "code"),
			],
			{ icon: "download" },
		);
		this.ctx.present(
			new TranscriptNotice(native, [
				new DynamicBorder(text => theme.fg("warning", text)),
				new Text(`${title}\n${prefix}${command}`, 1, 0).setStyleFn(
					() =>
						`${theme.bold(theme.fg("warning", title))}\n${theme.fg("muted", prefix)}${theme.fg("accent", command)}`,
				),
				new DynamicBorder(text => theme.fg("warning", text)),
			]),
		);
	}

	updatePendingMessagesDisplay(): void {
		this.ctx.pendingMessagesContainer.disposeChildren();
		const queuedMessages = this.ctx.viewSession.getQueuedMessages() as QueuedMessages;

		const steeringMessages = [...queuedMessages.steering];
		const followUpMessages = [...queuedMessages.followUp];
		if (!this.ctx.focusedAgentId) {
			if (this.ctx.yieldCompaction) followUpMessages.push(this.ctx.yieldCompaction.text);
			for (const entry of this.ctx.compactionQueuedMessages as CompactionQueuedMessage[]) {
				if (entry.mode === "steer") steeringMessages.push(entry.text);
				else followUpMessages.push(entry.text);
			}
		}

		const groups = [
			{ label: "Steering", messages: steeringMessages },
			{ label: "After yield", messages: followUpMessages },
		].filter(group => group.messages.length > 0);
		if (groups.length > 0) {
			const dequeueKey = this.ctx.keybindings.getKeys("app.message.dequeue")[0] ?? "alt+up";
			this.ctx.pendingMessagesContainer.addChild(
				new QueuedMessagesBand(groups, dequeueKey, () => this.ctx.handleDequeue()),
			);
		}
		this.ctx.ui.requestComponentRender(this.ctx.pendingMessagesContainer);
	}

	queueCompactionMessage(
		text: string,
		mode: "steer" | "followUp",
		images?: ImageContent[],
		options?: { preserveDraft?: boolean },
	): void {
		const queuedImages = images && images.length > 0 ? images : undefined;
		this.ctx.compactionQueuedMessages.push({ text, mode, images: queuedImages } as CompactionQueuedMessage);
		if (options?.preserveDraft) this.ctx.editor.addToHistory(text);
		else this.ctx.editor.clearDraft(text);
		this.ctx.updatePendingMessagesDisplay();
		this.ctx.showStatus(
			queuedImages ? "Queued message with image for after compaction" : "Queued message for after compaction",
		);
	}

	/**
	 * Park the loop when drain dispatch consumes the armed body locally (void
	 * custom command) instead of starting a turn. The drain otherwise discards
	 * prompt()'s result, and the next idle tick would resubmit a local action.
	 */
	#parkLoopOnLocalConsume(text: string, forwarded: boolean): void {
		if (!forwarded && this.ctx.loopPrompt === text) this.ctx.pauseLoop();
	}

	/**
	 * Deliver one compaction-queued message; `onQueued` receives what it pushes onto the session queues.
	 * Only typed input is queued here, so each delivery is input from outside the session.
	 */
	async #deliverQueuedMessage(
		message: CompactionQueuedMessage,
		onQueued: (queued: readonly AgentMessage[]) => void,
	): Promise<void> {
		const builtin = await executeBuiltinSlashCommand(message.text, {
			ctx: this.ctx,
			input: message.images ? { images: message.images } : undefined,
		});
		if (builtin === true) {
			this.#parkLoopOnLocalConsume(message.text, false);
			return;
		}
		if (typeof builtin === "string") {
			const forwarded = await this.ctx.session.prompt(builtin, {
				streamingBehavior: message.mode,
				images: message.images,
				onPromptQueued: onQueued,
				origin: "outside",
			});
			this.#parkLoopOnLocalConsume(message.text, forwarded);
			return;
		}
		if (
			await invokeSkillCommandFromText(this.ctx, message.text, message.mode, {
				propagateErrors: true,
				queueOnly: true,
				images: message.images,
				onPromptQueued: onQueued,
				origin: "outside",
			})
		) {
			return;
		}
		if (this.ctx.isKnownSlashCommand(message.text)) {
			// No `streamingBehavior`: this prompt never queues (a busy session rejects it).
			const forwarded = await this.ctx.session.prompt(message.text, { origin: "outside" });
			this.#parkLoopOnLocalConsume(message.text, forwarded);
			return;
		}
		await this.ctx.withLocalSubmission(
			message.text,
			() =>
				message.mode === "followUp"
					? this.ctx.session.followUp(message.text, message.images, {
							onPromptQueued: onQueued,
							origin: "outside",
						})
					: this.ctx.session.steer(message.text, message.images, { onPromptQueued: onQueued, origin: "outside" }),
			{ imageCount: message.images?.length ?? 0 },
		);
	}

	isKnownSlashCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;
		const parsed = parseSlashCommand(text);
		const builtin = parsed && lookupBuiltinSlashCommand(parsed.name);
		if (builtin && (builtin.allowArgs || !parsed.args)) return true;
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		if (!commandName) return false;

		if (this.ctx.session.extensionRunner?.getCommand(commandName)) {
			return true;
		}

		for (const command of this.ctx.session.customCommands) {
			if (command.command.name === commandName) {
				return true;
			}
		}

		return this.ctx.fileSlashCommands.has(commandName);
	}

	async flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		// Follow-ups queued behind a yield compaction wait for it, not for a pass that lands first.
		if (this.ctx.yieldCompaction) return;
		const origin = this.ctx.compactionQueueOrigin;
		this.ctx.compactionQueueOrigin = undefined;
		if (this.ctx.compactionQueuedMessages.length === 0) return;
		// Held behind the queued compaction that just ran: a switch or tree move while it summarized
		// means they belong to a conversation that is no longer live, so they go back to the editor.
		if (origin && !continuesConversation(this.ctx.sessionManager, origin)) {
			this.ctx.restoreCompactionQueueToEditor();
			return;
		}

		const queuedMessages = [...(this.ctx.compactionQueuedMessages as CompactionQueuedMessage[])];
		this.ctx.compactionQueuedMessages = [] as CompactionQueuedMessage[];
		this.ctx.updatePendingMessagesDisplay();
		// On failure the batch goes back to the compaction queue, so the messages this flush pushed
		// onto the session queues must leave them. Only those: what other sources queue (an
		// extension's message, input sent through other paths), before, during or after the flush,
		// stays queued.
		const deliveredByFlush: AgentMessage[] = [];
		const onDelivered = (queued: readonly AgentMessage[]) => {
			deliveredByFlush.push(...queued);
		};
		let restored = false;
		// The fire-and-forget first prompt belongs to the session once admitted (queued, or its turn
		// started): a restore then leaves it out of the batch, and keeps its queued messages, instead
		// of sending it again on the next flush — unless the prompt itself fails.
		let firstPrompt: CompactionQueuedMessage | undefined;
		/** Set once the first prompt is admitted: the messages it queued, or none if its turn started. */
		let firstAdmitted: readonly AgentMessage[] | undefined;
		let firstQueued: readonly AgentMessage[] = [];
		let firstFailed = false;
		let firstLeftOut = false;

		const reportFailure = (count: number, error: unknown) => {
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showError(
				`Failed to send queued message${count > 1 ? "s" : ""}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		};

		const restoreQueue = (error: unknown) => {
			// A `rest` delivery and the fire-and-forget first prompt can both fail; restore once.
			if (restored) return;
			restored = true;
			firstLeftOut = firstAdmitted !== undefined && !firstFailed;
			this.ctx.session.dropQueuedMessages(firstLeftOut ? deliveredByFlush : [...deliveredByFlush, ...firstQueued]);
			const batch = firstLeftOut ? queuedMessages.filter(message => message !== firstPrompt) : queuedMessages;
			this.ctx.compactionQueuedMessages = batch;
			reportFailure(batch.length, error);
		};

		try {
			if (options?.willRetry) {
				for (const message of queuedMessages) {
					await this.#deliverQueuedMessage(message, onDelivered);
				}
				this.ctx.updatePendingMessagesDisplay();
				return;
			}

			let firstPromptIndex = -1;
			for (let i = 0; i < queuedMessages.length; i++) {
				if (!this.ctx.isKnownSlashCommand(queuedMessages[i].text)) {
					firstPromptIndex = i;
					break;
				}
			}
			if (firstPromptIndex === -1) {
				for (const message of queuedMessages) {
					await this.#deliverQueuedMessage(message, onDelivered);
				}
				return;
			}

			const preCommands = queuedMessages.slice(0, firstPromptIndex);
			const first = queuedMessages[firstPromptIndex];
			firstPrompt = first;
			const rest = queuedMessages.slice(firstPromptIndex + 1);

			for (const message of preCommands) {
				// preCommands are all slash commands; #deliverQueuedMessage handles
				// that branch (no local-submission marking needed since slash
				// commands don't generate a matching user message_start).
				await this.#deliverQueuedMessage(message, onDelivered);
			}

			const onFirstQueued = (queued: readonly AgentMessage[]) => {
				firstQueued = queued;
			};
			const onFirstAdmitted = () => {
				firstAdmitted = firstQueued;
				// Admitted after the batch was already restored with it: the session must not send
				// it as well. Take a queued prompt back out (the batch keeps it); a prompt whose turn
				// already started leaves the batch instead.
				if (!restored || firstLeftOut) return;
				if (firstAdmitted.length > 0) {
					this.ctx.session.dropQueuedMessages(firstAdmitted);
				} else {
					firstLeftOut = true;
					this.ctx.compactionQueuedMessages = this.ctx.compactionQueuedMessages.filter(m => m !== first);
					this.ctx.updatePendingMessagesDisplay();
				}
			};
			/** Put the first prompt back into the batch, after the slash commands that preceded it. */
			const putFirstBack = () => {
				firstLeftOut = false;
				const current = this.ctx.compactionQueuedMessages;
				let at = 0;
				for (let i = 0; i < current.length; i++) if (preCommands.includes(current[i])) at = i + 1;
				this.ctx.compactionQueuedMessages = [...current.slice(0, at), first, ...current.slice(at)];
			};
			const onFirstFailed = (error: unknown) => {
				firstFailed = true;
				if (!firstLeftOut) {
					restoreQueue(error);
					return;
				}
				// A restore left the admitted first prompt out of the batch, but it failed after all.
				putFirstBack();
				reportFailure(1, error);
			};
			// A skill prompt the session dropped before sending it (usage preflight, cost cap, an
			// interrupt) resolves `false` even after admission, and nothing hands a custom prompt
			// back to the editor: the session does not own it after all, so a restore keeps it in
			// the batch, or puts it back if one already left it out.
			const onFirstDropped = () => {
				firstAdmitted = undefined;
				if (!firstLeftOut) return;
				putFirstBack();
				this.ctx.updatePendingMessagesDisplay();
			};

			// First prompt is fire-and-forget — its rejection is funneled through
			// `onFirstFailed` rather than rethrown. Plain prompts use primitive
			// recordLocalSubmission and dispose manually in the catch. Skill prompts
			// are rebuilt as user-attributed custom messages so queued `/skill:` text
			// is not sent as a literal prompt after compaction.
			let promptPromise: Promise<unknown>;
			if (isKnownSkillCommand(this.ctx, first.text)) {
				const built = await buildSkillCommandPrompt(this.ctx, first.text, first.mode, first.images);
				promptPromise = built
					? this.ctx.session
							.promptCustomMessage(built.message, {
								...built.options,
								onPromptQueued: onFirstQueued,
								onPromptAdmitted: onFirstAdmitted,
								// Typed by a person while the session compacted: input from outside the session.
								origin: "outside",
							})
							.then(sent => {
								if (sent === false) onFirstDropped();
							}, onFirstFailed)
					: Promise.resolve();
			} else {
				const disposeFirstPrompt = this.ctx.recordLocalSubmission(first.text, first.images?.length ?? 0);
				promptPromise = this.ctx.session
					.prompt(first.text, {
						streamingBehavior: first.mode === "followUp" ? "followUp" : "steer",
						images: first.images,
						onPromptQueued: onFirstQueued,
						onPromptAdmitted: onFirstAdmitted,
						// Typed by a person while the session compacted: input from outside the session.
						origin: "outside",
					})
					.catch((error: unknown) => {
						disposeFirstPrompt();
						onFirstFailed(error);
					});
			}

			for (const message of rest) {
				await this.#deliverQueuedMessage(message, onDelivered);
				// The first prompt failed while the rest was still being delivered: the whole batch is
				// back in the compaction queue, so take back what was delivered since and stop.
				if (restored) {
					this.ctx.session.dropQueuedMessages(deliveredByFlush);
					return;
				}
			}
			this.ctx.updatePendingMessagesDisplay();
			// The dispatch above bypasses `getUserInput`, so nothing would schedule
			// the next loop iteration for a prompt queued during compaction.
			if (this.ctx.loopModeEnabled) this.ctx.armLoopAutoSubmit();
			void promptPromise;
		} catch (error) {
			restoreQueue(error);
		}
	}

	/**
	 * The release walk of a terminal-owned maintenance record (`pass.release`); see {@link #walkCompactionQueue}.
	 * `returnToEditor` hands the batch back instead (the pass's replay or pre-release hook failed).
	 */
	async releaseCompactionQueue(
		pass: ManualPass,
		context: ManualPassReleaseContext,
		options?: { returnToEditor?: boolean },
	): Promise<QueuedMaintenance | undefined> {
		this.#walkedPasses.add(pass);
		// Follow-ups queued behind a yield compaction wait for it, not for a pass that lands first.
		if (this.ctx.yieldCompaction) return undefined;
		if (options?.returnToEditor) {
			this.ctx.restoreCompactionQueueToEditor("Queued input returned to the editor");
			return undefined;
		}
		return this.#walkCompactionQueue({ pass, context });
	}

	/**
	 * Admit the input waiting in `compactionQueuedMessages` from its head, one item at a time, each dispatched before
	 * the next is taken; input typed meanwhile joins the tail. A builtin or extension command runs in its place. The
	 * first item that becomes an agent message starts the turn; each later one is queued behind it.
	 *
	 * With `release` (a terminal-owned record's release), the walk's prompts carry the record (`releasedBy`: they skip
	 * its barrier, and queued ones are staged on its hold, ahead of input other surfaces queued during the pass), a
	 * queued `/compact` or `/handoff` hands the rest of the batch to a successor record and ends the walk, and a
	 * revoked release (cancel, Esc, `/new`, dispose) stops it at once. Without it (no record holds the session), a
	 * queued `/compact` or `/handoff` runs in its place like any builtin.
	 *
	 * Before each item the conversation must still be the one the batch was typed in. A failure ends the walk, and
	 * the undelivered items go back to the editor in batch order, ahead of newer input; a revoke does the same.
	 */
	async #walkCompactionQueue(release?: {
		pass: ManualPass;
		context: ManualPassReleaseContext;
	}): Promise<QueuedMaintenance | undefined> {
		const session = this.ctx.session;
		const pass = release?.pass;
		const signal = release?.context.signal ?? new AbortController().signal;
		const origin = this.ctx.compactionQueueOrigin ?? conversationPosition(this.ctx.sessionManager);
		this.ctx.compactionQueueOrigin = undefined;
		/** Items queued behind the turn-starting one, with the messages each put on a session queue. */
		const staged: { entry: CompactionQueuedMessage; queued: readonly AgentMessage[] }[] = [];
		/** Items already handed back, so a late failure does not hand one back twice. */
		const handedBack = new WeakSet<CompactionQueuedMessage>();
		/** The item in dispatch: off the batch's head and not yet admitted. */
		let current: CompactionQueuedMessage | undefined;
		/** The walk admits nothing more: it reached the end, handed the batch back, or handed it to a successor. */
		let ended = false;
		/** An item of this walk has started a model turn (a locally consumed command does not). */
		let turnStarted = false;
		let delivered = false;

		const takeBatch = (): CompactionQueuedMessage[] => {
			const batch = this.ctx.compactionQueuedMessages as CompactionQueuedMessage[];
			this.ctx.compactionQueuedMessages = [] as CompactionQueuedMessage[];
			return batch;
		};
		/** Take back the queued items still queued (a run may have taken some already). */
		const unstage = (): CompactionQueuedMessage[] => {
			const queuedNow = new Set<AgentMessage>([
				...session.agent.peekSteeringQueue(),
				...session.agent.peekFollowUpQueue(),
			]);
			const pending = staged.filter(item => item.queued.some(message => queuedNow.has(message)));
			staged.length = 0;
			session.dropQueuedMessages(pending.flatMap(item => item.queued));
			return pending.map(item => item.entry);
		};
		/**
		 * End the walk and hand undelivered items back to the editor in batch order: `lead`, the queued items still
		 * queued (`withStaged`), then, while the walk still owns them, the item in dispatch and the rest of the batch.
		 */
		const handBack = (status: string, lead: CompactionQueuedMessage[], withStaged: boolean): void => {
			const owned = !ended;
			ended = true;
			const items = [
				...lead,
				...(withStaged ? unstage() : []),
				...(owned ? [...(current ? [current] : []), ...takeBatch()] : []),
			].filter(item => !handedBack.has(item));
			current = undefined;
			for (const item of items) handedBack.add(item);
			if (items.length > 0) this.ctx.returnQueuedInputToEditor(items, status);
			else this.ctx.updatePendingMessagesDisplay();
		};
		/** A failure after the release was revoked is the revoke's: nothing more is reported for it. */
		const reportFailure = (error: unknown): void => {
			if (!signal.aborted) this.ctx.showError(`Failed to send queued message: ${errorText(error)}`);
		};
		// A revoked release sends nothing more: what this walk staged and what it has not reached go back.
		const onRevoked = (): void => {
			if (!ended) handBack("Maintenance cancelled: queued input returned to the editor", [], true);
		};
		signal.addEventListener("abort", onRevoked, { once: true });

		/**
		 * Run a command in its place. During a release, input the command sends (an extension handler's
		 * `sendUserMessage`) is admitted by this release: the walk waits on the command, so input that waited on the
		 * record would never be admitted. A turn that input starts and that still runs when the command returns is
		 * this walk's turn.
		 */
		const runInPlace = async <T>(command: () => Promise<T>): Promise<T> => {
			const result = await (pass ? session.runReleasedBy(pass, command) : command());
			if (session.isStreaming) turnStarted = true;
			return result;
		};

		const prepare = async (item: CompactionQueuedMessage): Promise<ReleasedItem> => {
			if (isKnownSkillCommand(this.ctx, item.text)) {
				// Abortable: a hung skill read cannot hold the release once it is revoked.
				const built = await unlessAborted(
					buildSkillCommandPrompt(this.ctx, item.text, item.mode, item.images),
					signal,
				);
				if (built) return { kind: "skill", built };
			}
			return this.isKnownSlashCommand(item.text) ? { kind: "command" } : { kind: "text" };
		};

		/**
		 * Send the item that starts the turn and resolve once it is settled for the walk: "turn" when the session
		 * admitted it into a run (or a queue), "local" when a command consumed it without a model turn, "refused" when
		 * it was refused before admission. Refused after admission (a preflight refusal, the cost cap), it goes back to
		 * the editor with every queued and unwalked item, in batch order, and nothing of the batch is sent; refused once
		 * the walk has stopped (a revoke), it goes back alone.
		 */
		const startTurn = (item: CompactionQueuedMessage, released: ReleasedItem): Promise<TurnStart> => {
			const settledForWalk = Promise.withResolvers<TurnStart>();
			let admitted = false;
			// This prompt's identity in a drop the session reports: another prompt with the same text is not it.
			const dropKey = {};
			this.#releaseDropKeys.add(dropKey);
			const common = {
				releasedBy: pass,
				throwOnDrop: true,
				dropKey,
				onPromptAdmitted: () => {
					admitted = true;
					settledForWalk.resolve("turn");
				},
				// Typed by a person while the session was held: input from outside the session.
				origin: "outside" as const,
			};
			let sending: Promise<boolean>;
			let disposeLocal: () => void = () => {};
			if (released.kind === "skill") {
				sending = session.promptCustomMessage(released.built.message, { ...released.built.options, ...common });
			} else {
				if (released.kind === "text") {
					disposeLocal = this.ctx.recordLocalSubmission(item.text, item.images?.length ?? 0);
				}
				sending = session.prompt(item.text, { streamingBehavior: item.mode, images: item.images, ...common });
			}
			void sending
				.then(
					// Settled without an admission: `false` is a command consumed locally (a custom command that returned
					// no prompt), so no turn started.
					sent => settledForWalk.resolve(sent === false ? "local" : "turn"),
					(error: unknown) => {
						disposeLocal();
						// The drop's reason, if any, was shown as the session handed the prompt over.
						if (!(error instanceof PromptDroppedError)) reportFailure(error);
						if (!admitted && !ended) {
							settledForWalk.resolve("refused");
							return;
						}
						handBack("Queued input returned to the editor", [item], true);
					},
				)
				.finally(() => {
					this.#releaseDropKeys.delete(dropKey);
				});
			return settledForWalk.promise;
		};

		/**
		 * Queue an item behind the turn-starting one (staged on the record's hold during a release, ahead of input
		 * other surfaces queued during the pass). An item the walk handed back while it was being queued (a revoke, a
		 * failed first prompt) leaves the session's queues again.
		 */
		const stage = async (item: CompactionQueuedMessage, released: ReleasedItem): Promise<void> => {
			const queued: AgentMessage[] = [];
			const common = {
				releasedBy: pass,
				onPromptQueued: (messages: readonly AgentMessage[]) => {
					queued.push(...messages);
				},
				origin: "outside" as const,
			};
			if (released.kind === "skill") {
				await session.promptCustomMessage(released.built.message, {
					...released.built.options,
					queueOnly: true,
					...common,
				});
			} else if (released.kind === "command") {
				await session.prompt(item.text, { streamingBehavior: item.mode, images: item.images, ...common });
			} else {
				await this.ctx.withLocalSubmission(
					item.text,
					() =>
						item.mode === "followUp"
							? session.followUp(item.text, item.images, common)
							: session.steer(item.text, item.images, common),
					{ imageCount: item.images?.length ?? 0 },
				);
			}
			if (handedBack.has(item)) session.dropQueuedMessages(queued);
			else staged.push({ entry: item, queued });
		};

		try {
			while (!ended && !signal.aborted) {
				// A record taken meanwhile (another surface's pass) owns what is left: its release, or the settle after
				// it, admits it.
				if (!release && session.currentManualPass) break;
				const entry = (this.ctx.compactionQueuedMessages as CompactionQueuedMessage[])[0];
				if (!entry) break;
				if (!continuesConversation(this.ctx.sessionManager, origin)) {
					handBack("Conversation changed: queued input returned to the editor", [], false);
					break;
				}
				this.ctx.compactionQueuedMessages = this.ctx.compactionQueuedMessages.slice(1);
				this.ctx.updatePendingMessagesDisplay();
				current = entry;

				const maintenance = release ? this.#queuedMaintenanceCommand(entry, turnStarted) : undefined;
				if (maintenance === "refused") {
					current = undefined;
					continue;
				}
				if (maintenance && release) {
					current = undefined;
					ended = true;
					// The successor takes over the barrier and the rest of the batch, still at the queue's head.
					const successor = release.context.transferTo(maintenance.kind, "terminal");
					return { ...maintenance, pass: successor };
				}

				let item = entry;
				if (this.#builtinCommandName(entry.text)) {
					// A running command was dispatched: a revoke does not hand it back.
					current = undefined;
					const builtin = await runInPlace(() =>
						executeBuiltinSlashCommand(entry.text, {
							ctx: this.ctx,
							input: entry.images ? { images: entry.images } : undefined,
						}),
					);
					if (builtin === true) {
						this.#parkLoopOnLocalConsume(entry.text, false);
						continue;
					}
					if (ended || signal.aborted) break;
					if (typeof builtin === "string") item = { ...entry, text: builtin };
					current = item;
				} else if (this.#isExtensionCommand(entry.text)) {
					// An extension command runs in its place, also during a turn; the command itself starts no turn.
					current = undefined;
					await runInPlace(() =>
						session.prompt(entry.text, { images: entry.images, releasedBy: pass, origin: "outside" }),
					);
					this.#parkLoopOnLocalConsume(entry.text, false);
					continue;
				}

				const released: ReleasedItem = item === entry ? await prepare(item) : { kind: "text" };
				// Stop at a revoke before each admission.
				if (ended || signal.aborted) break;
				if (!turnStarted) {
					// The prompt's outcome decides this item's fate: a revoke meanwhile does not hand it back.
					current = undefined;
					const started = await unlessAborted(startTurn(item, released), signal);
					if (started === undefined || ended) break;
					if (started === "refused") {
						// Refused before admission: it and every item after it go back to the editor.
						handBack("Queued input returned to the editor", [item], false);
						break;
					}
					if (started === "local") {
						this.#parkLoopOnLocalConsume(item.text, false);
						continue;
					}
					turnStarted = true;
				} else {
					const staging = stage(item, released);
					// A revoke stops the walk at once: the admission still in flight drops what it queued, and its
					// failure is the revoke's, not reported.
					staging.catch(() => {});
					try {
						await unlessAborted(staging, signal);
					} catch (error) {
						reportFailure(error);
						if (!signal.aborted) handBack("Queued input returned to the editor", [], false);
						break;
					}
				}
				if (ended) break;
				current = undefined;
				delivered = true;
			}
			if (!ended) {
				ended = true;
				this.ctx.updatePendingMessagesDisplay();
				// The walk bypasses `getUserInput`, so nothing would schedule the next loop iteration.
				if (delivered && this.ctx.loopModeEnabled) this.ctx.armLoopAutoSubmit();
			}
			return undefined;
		} catch (error) {
			if (!ended) {
				reportFailure(error);
				handBack("Queued input returned to the editor", [], false);
			}
			return undefined;
		} finally {
			signal.removeEventListener("abort", onRevoked);
		}
	}

	/**
	 * A maintenance record settled. A terminal-owned record whose release walk never ran (cancelled during its replay,
	 * or settled unclaimed) hands the input queued during its pass back to the editor. Input still queued otherwise
	 * has no release left: typed during a pass another surface started, or after a release walk's last look at its
	 * empty queue and before its record settled. It is admitted in order once no record holds the session.
	 */
	onManualPassSettled(pass: ManualPass): void {
		if (this.ctx.yieldCompaction) return;
		if (pass.releaseOwner === "terminal" && !this.#walkedPasses.has(pass)) {
			const verb = pass.kind === "compact" ? "Compaction" : "Handoff";
			this.ctx.restoreCompactionQueueToEditor(
				`${verb} ${pass.outcome === "cancelled" ? "cancelled" : "ended"}: queued input returned to the editor`,
			);
			return;
		}
		// Let the settling session finish its span before the queued input reaches it. A drain already walking takes
		// the new tail itself.
		queueMicrotask(() => {
			if (this.#drainingQueue || this.ctx.session.currentManualPass || this.ctx.yieldCompaction) return;
			if (this.ctx.compactionQueuedMessages.length === 0) return;
			this.#drainingQueue = true;
			void this.#walkCompactionQueue().finally(() => {
				this.#drainingQueue = false;
			});
		});
	}

	/**
	 * Input a release staged that its run and its one continuation both left queued (R8.4), out of the session's
	 * queues already: back to the editor with its text and attachments, in staging order, ahead of newer drafts.
	 */
	onManualPassReturnedInput(messages: readonly AgentMessage[]): void {
		const entries = messages.filter(isRestorableQueuedMessage).map(toRestoredQueuedMessage);
		this.ctx.returnQueuedInputToEditor(entries, "Queued input returned to the editor");
	}

	/**
	 * Whether a prompt the session dropped is the turn-starting prompt of a release walk. The walk hands that prompt
	 * back to the editor itself, ahead of the batch items that followed it, so the batch comes back once, in order.
	 */
	claimsDroppedReleasePrompt(prompt: DroppedPrompt): boolean {
		return prompt.dropKey !== undefined && this.#releaseDropKeys.has(prompt.dropKey);
	}

	/** Whether `text` runs an extension's slash command (the session runs it locally, as `prompt` routes it). */
	#isExtensionCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		return commandName.length > 0 && this.ctx.session.extensionRunner?.getCommand(commandName) !== undefined;
	}

	/** The builtin slash command `text` runs in the TUI, if any (as `executeBuiltinSlashCommand` matches it). */
	#builtinCommandName(text: string): string | undefined {
		const parsed = parseSlashCommand(text);
		if (!parsed) return undefined;
		const command = lookupBuiltinSlashCommand(parsed.name);
		if (!command || (parsed.args.length > 0 && !command.allowArgs)) return undefined;
		return command.name;
	}

	/**
	 * A queued `/compact` or `/handoff` the release walk hands to a successor record, with its parsed arguments. One
	 * that fails a check that needs no record is not handed over: a bad `/compact` argument or a `/handoff` with
	 * images runs in its place (the command says why), and a `/handoff` behind a running turn is refused here.
	 */
	#queuedMaintenanceCommand(
		entry: CompactionQueuedMessage,
		turnStarted: boolean,
	): QueuedMaintenanceCommand | "refused" | undefined {
		const name = this.#builtinCommandName(entry.text);
		const parsed = name ? parseSlashCommand(entry.text) : null;
		if (!parsed) return undefined;
		if (name === "compact") {
			const args = parseCompactArgs(parsed.args);
			if ("error" in args) return undefined;
			return { kind: "compact", instructions: args.instructions, mode: args.mode };
		}
		if (name !== "handoff" || (entry.images?.length ?? 0) > 0) return undefined;
		if (turnStarted || this.ctx.session.isStreaming) {
			this.ctx.showWarning("Wait for the current response to finish or abort it before handing off.");
			return "refused";
		}
		return { kind: "handoff", instructions: parsed.args || undefined };
	}

	/** Move pending bash components from pending area to chat */
	flushPendingBashComponents(): void {
		for (const component of this.ctx.pendingBashComponents) {
			this.ctx.pendingShellContainer.removeChild(component);
			this.ctx.chatContainer.addChild(component);
		}
		this.ctx.pendingBashComponents = [];
		for (const component of this.ctx.pendingPythonComponents) {
			this.ctx.pendingShellContainer.removeChild(component);
			this.ctx.chatContainer.addChild(component);
		}
		this.ctx.pendingPythonComponents = [];
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		for (let i = this.ctx.viewSession.messages.length - 1; i >= 0; i--) {
			const message = this.ctx.viewSession.messages[i];
			if (message?.role === "assistant") {
				return message as AssistantMessage;
			}
		}
		return undefined;
	}

	extractAssistantText(message: AssistantMessage): string {
		return extractVisibleAssistantText(message);
	}
}
