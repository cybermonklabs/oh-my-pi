/**
 * State of the Agent Hub transcript viewer: a parked subagent's, an
 * advisor's or a collab guest's transcript (no live in-view session).
 *
 * Local transcripts are read through the host's session storage. Matching
 * head and tail windows mean only new JSONL is parsed and appended; a rewrite,
 * truncation or rotation reloads the transcript. Remote (collab guest)
 * transcripts read the host's byte-capped increments. The message
 * draft revives a parked agent (or steers a live one) on send; advisors are
 * read-only.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getPreservedArchive } from "@oh-my-pi/snapcompact";
import type { CustomMessageContent } from "../../../session/messages";
import {
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	type IdleCompactionMarkerInfo,
	isIdleCompactionMarkerInfo,
} from "../../../session/compaction/labels";
import { pairedIdleCompaction } from "../../../session/transcript/idle-compaction-marker";
import type { CompactionSummary } from "../../transcript/messages/summaries";
import { type Accessor, signal, untrack } from "@oh-my-pi/pi-tui";
import { formatDuration, logger } from "@oh-my-pi/pi-utils";
import { EntryPatchReplay, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import type { TranscriptFileIdentity } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, richTextToPlainCopy } from "../../../atoms";
import type { Settings } from "../../../config/settings";
import { formatModelString } from "../../../config/model-resolver";
import type { AgentHubRemote } from "../../../modes/view-model/overlays/agent-hub";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import type { SentPrompt } from "../../transcript/messages/user-message";
import type {
	AgentTranscriptEntry,
	AgentTranscriptSource,
	AgentTranscriptStat,
} from "../../../modes/view-model/overlays/agent-transcript-viewer";
import { type TurnUsageSummary, TurnUsageTally } from "../../../modes/view-model/overlays/usage-row";
import { imageContent, textContent } from "../../../session/transcript/transcript-entry";
import { resolveEditToolMode } from "../../../utils/edit-mode";
import { fileChangeCalls } from "../../../session/transcript/file-change-calls";
import { jobFrameResult, type JobResultData, jobResultOf } from "../../../session/transcript/tool-execution";
import { fileChangeToolCall, ToolCall, type ToolCallOptions, type ToolCallResult } from "../../transcript/tool-block";
import type { LineValue } from "./common";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { sendOperatorMessage } from "../../../registry/agent-chat";

export type ViewerAgentStatus = "running" | "idle" | "parked" | "aborted";

/** An entry the viewer replays: a message, a compaction, or a backgrounded call's final job frame ({@link jobResultOf}). */
type ViewerEntry =
	| Extract<AgentTranscriptEntry, { type: "message" | "compaction" }>
	| { readonly type: "jobResult"; readonly at: number; readonly data: JobResultData };

/** The registry entry the viewer reads. */
export interface ViewerAgentRef {
	readonly kind: string;
	readonly status: ViewerAgentStatus;
	readonly parentId?: string;
	readonly sessionFile?: string | null;
}

/**
 * The session's handlers of transcript controls (a prompt's copy and edit,
 * a reply's copy, a turn's hold menu). The viewer's blocks run the same ones
 * as the session's own transcript.
 */
export interface ViewerTranscriptActions {
	/** A prompt bubble's control or hold-menu entry (`copy-message`, `edit-turn`, `rewind-turn`, …). */
	prompt(act: string, prompt: SentPrompt): void;
	/** A reply's control or hold-menu entry (`copy-answer`, `retry-turn`, …). */
	reply(act: string, message: AssistantMessage, copyText?: string): void;
}

/** The progress snapshot behind the stats row. */
export interface ViewerProgress {
	readonly contextTokens?: number;
	readonly contextWindow?: number;
	readonly durationMs: number;
	readonly toolCount: number;
	readonly cost: number;
}

export interface AgentTranscriptViewerDeps {
	readonly agentId: string;
	readonly transcript: AgentTranscriptSource;
	readonly registry: { get(id: string): ViewerAgentRef | undefined };
	/** Collab guest: the host serves the transcript. */
	readonly remote?: AgentHubRemote;
	/** Progress snapshot source for the stats row. */
	readonly observers?: {
		getSession(id: string):
			| {
					/** `"active"` while the agent runs; its elapsed time then advances from {@link progressAt}. */
					readonly status?: string;
					readonly progress?: ViewerProgress;
					/** `Date.now()` when {@link progress} arrived; its `durationMs` was current then. */
					readonly progressAt?: number;
			  }
			| undefined;
	};
	/** Revive+prompt path of messageable local agents (lazy). */
	readonly lifecycle?: () => {
		ensureLive(
			id: string,
		): Promise<{ prompt(text: string, options: { streamingBehavior: "steer" }): Promise<unknown> }>;
	};
	/** Terminal rows (the viewer fills the screen). */
	readonly terminalRows: () => number;
	/** Keys that toggle tool and thinking expansion (`ctrl+o`). */
	readonly expandKeys: readonly string[];
	/** Keys that close the whole hub. */
	readonly hubKeys: readonly string[];
	/** Close this viewer (back to the hub). */
	readonly onClose: () => void;
	/** Close the viewer and the hub. */
	readonly onHubClose: () => void;
	/** Re-read interval (ms); default 250. */
	readonly pollMs?: number;
	/** Entry to start the terminal view at (opened from an activity row). */
	readonly initialEntryId?: string;
	/** Transcript controls; blocks only show them with a handler. */
	readonly actions?: ViewerTranscriptActions;
	/** Local view secret identities, when the registry can supply them. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** The terminal's clock (`hour12`) prompt times follow; the locale default when undefined. */
	readonly hour12?: Accessor<boolean | undefined>;
	/** Opens the inspector of a bash card's command. */
	readonly inspectShell?: ToolCallOptions["inspectShell"];
	/**
	 * Settings the agent ran under (a subagent reads `edit.*` through to its parent's). Each
	 * reply's `edit` calls parse in the mode they select for the model that wrote it; without
	 * them a hashline, sloppy or magic call shows no target path.
	 */
	readonly settings?: Settings;
}

/** One block of the transcript. */
export type ViewerBlock =
	| (SentPrompt & {
			readonly kind: "user";
			readonly id: string;
			readonly synthetic: boolean;
			readonly liveSteered: boolean;
	  })
	| {
			readonly kind: "parentIrc";
			readonly id: string;
			readonly parentIrc: { readonly from: string; readonly body: string };
			readonly timestamp: number;
	  }
	| {
			readonly kind: "assistant";
			readonly id: string;
			readonly message: AssistantMessage;
			readonly usage: TurnUsageSummary | undefined;
	  }
	| { readonly kind: "tool"; readonly id: string; readonly call: ToolCall }
	| (CompactionSummary & { readonly kind: "compaction"; readonly id: string; readonly frameCount: number })
	| { readonly kind: "handoff"; readonly id: string; readonly content: CustomMessageContent }
	| { readonly kind: "compactionMarker"; readonly id: string; readonly info: IdleCompactionMarkerInfo }
	| { readonly kind: "branch"; readonly id: string; readonly summary: string };

/** Keep the divider metadata, not the archive frames and provider payloads of each pass. */
function compactionBlock(id: string, message: CompactionSummary, frameCount: number): ViewerBlock {
	const { summary, method, idle, tokensBefore, tokensAfter, warning } = message;
	return { kind: "compaction", id, summary, method, idle, tokensBefore, tokensAfter, warning, frameCount };
}

const POLL_MS = 250;
/** Every Nth idle poll re-reads the sentinels (rewrites that keep size and mtime). */
const SENTINEL_CHECK_EVERY = 5;
const ANCHOR_CHARS = 4096;

interface Sentinel {
	readonly offset: number;
	readonly text: string;
}

interface LocalState {
	readonly path: string;
	readonly seen: AgentTranscriptStat;
	/** Byte offset after the last complete line rendered. */
	readonly offset: number;
	readonly head: Sentinel;
	readonly tail: Sentinel;
}

/** Character-aligned head and tail windows of complete rendered text. */
function sentinelsOf(text: string, offset: number): { head: Sentinel; tail: Sentinel } {
	let headEnd = Math.min(text.length, ANCHOR_CHARS);
	const lastHeadUnit = text.charCodeAt(headEnd - 1);
	if (lastHeadUnit >= 0xd800 && lastHeadUnit <= 0xdbff) headEnd--;
	let tailStart = Math.max(0, text.length - ANCHOR_CHARS);
	const firstTailUnit = text.charCodeAt(tailStart);
	if (firstTailUnit >= 0xdc00 && firstTailUnit <= 0xdfff) tailStart++;
	const tail = text.slice(tailStart);
	return {
		head: { offset: 0, text: text.slice(0, headEnd) },
		tail: { offset: offset - Buffer.byteLength(tail, "utf8"), text: tail },
	};
}

/** Complete JSONL lines of `text` and the partial line after them. */
function splitComplete(text: string): { complete: string; pending: string } {
	const at = text.lastIndexOf("\n");
	return at < 0 ? { complete: "", pending: text } : { complete: text.slice(0, at + 1), pending: text.slice(at + 1) };
}

export class AgentTranscriptViewerModel {
	/** Bumped on every change either face shows. */
	readonly rev = signal(0);
	readonly blocks = signal<readonly ViewerBlock[]>([]);
	/** Tools and thinking expanded (Ctrl+O). */
	readonly expanded = signal(false);
	/** Model of the transcript (first assistant reply, else the last model change). */
	model: string | undefined;
	/** Send failure shown above the draft. */
	notice: string | undefined;
	draft: LineValue = { text: "", cursor: 0 };
	/** Terminal body scroll (logical rows) and whether it sticks to the end. */
	scroll = 0;
	followTail = true;
	/** Entry the next terminal paint scrolls to, once. */
	revealEntry: string | undefined;
	/** Body geometry of the last terminal paint. */
	bodyRows = 0;
	bodyHeight = 1;

	remoteError = "";
	remoteUnavailable = false;
	hasRemoteData = false;
	#remoteBytes = 0;
	#remoteInFlight = false;
	#remoteToken = 0;
	/** The host file of the last remote read, sent back with the next one. */
	#remoteFile: TranscriptFileIdentity | undefined;

	#local: LocalState | undefined;
	#localUnavailable = "";
	#loading = false;
	#idlePolls = 0;
	#tools = new Map<string, ToolCall>();
	#tally = new TurnUsageTally();
	#poll: NodeJS.Timeout | undefined;
	#disposed = false;
	/** The registry entry and progress last shown. */
	#meta: string;
	readonly #patches = new EntryPatchReplay<AgentTranscriptEntry>();
	#rendered: ViewerEntry[] = [];

	constructor(readonly deps: AgentTranscriptViewerDeps) {
		this.revealEntry = deps.initialEntryId;
		this.#meta = this.#metaSignature();
		this.#refresh();
		this.#poll = setInterval(() => this.poll(), deps.pollMs ?? POLL_MS);
		this.#poll.unref?.();
	}

	/** Re-read the transcript, and show registry or progress changes. */
	poll(): void {
		this.#refresh();
		const meta = this.#metaSignature();
		if (meta === this.#meta) return;
		this.#meta = meta;
		this.touch();
	}

	#metaSignature(): string {
		const ref = this.ref();
		const progress = this.progress();
		// A running agent's time advances every poll: compare it as the stats row shows it, so the row redraws only when that text changes.
		const shown = progress && { ...progress, durationMs: formatDuration(progress.durationMs) };
		return JSON.stringify([ref?.status, ref?.kind, ref?.parentId, ref?.sessionFile, shown]);
	}

	touch(): void {
		this.rev.set(untrack(this.rev) + 1);
	}

	ref(): ViewerAgentRef | undefined {
		return this.deps.registry.get(this.deps.agentId);
	}

	/** Advisors are read-only; every other agent revives on send. */
	get sendable(): boolean {
		const ref = this.ref();
		if (!ref || ref.kind === "advisor") return false;
		return Boolean(this.deps.remote || this.deps.lifecycle);
	}

	/** The latest progress; a running agent's elapsed time advances from the snapshot's arrival, as snapshots that would only advance the clock are not sent. */
	progress(): ViewerProgress | undefined {
		const session = this.deps.observers?.getSession(this.deps.agentId);
		const progress = session?.progress;
		if (!progress || session.status !== "active" || session.progressAt === undefined) return progress;
		return { ...progress, durationMs: progress.durationMs + Math.max(0, Date.now() - session.progressAt) };
	}

	/** What the body says while there are no messages. */
	placeholder(): string {
		if (this.deps.remote) {
			if (this.remoteError) return this.remoteError;
			if (this.remoteUnavailable) return "Transcript lives on the host — not available.";
			return this.hasRemoteData ? "No messages yet." : "Loading transcript from host…";
		}
		if (!this.ref()?.sessionFile) return "No session file available yet.";
		return !this.#local && !this.#localUnavailable ? "Loading transcript…" : "No messages yet.";
	}

	/** The error shown above the draft: a send failure, else a remote read error under shown messages. */
	shownNotice(): string | undefined {
		return this.notice ?? (this.remoteError && untrack(this.blocks).length > 0 ? this.remoteError : undefined);
	}

	dispose(): void {
		this.#disposed = true;
		this.#stopPolling();
		this.#remoteToken++;
		this.#retireCalls();
	}

	/** Unlist the shown rows, then dispose their calls: they own what their presenters built, and nothing else retires them. */
	#retireCalls(): void {
		const calls = [...this.#tools.values()];
		this.#tools.clear();
		this.blocks.set([]);
		for (const call of calls) call.dispose();
	}

	#stopPolling(): void {
		clearInterval(this.#poll);
		this.#poll = undefined;
	}

	// ─── Loading ──────────────────────────────────────────────────────────

	#refresh(): void {
		if (this.#disposed) return;
		if (this.deps.remote) {
			this.#fetchRemote();
			return;
		}
		if (this.#loading) return;
		const file = this.ref()?.sessionFile;
		if (!file) {
			this.#clearLocal("none");
			return;
		}
		let stat: AgentTranscriptStat;
		try {
			stat = this.deps.transcript.stat(file);
		} catch {
			this.#clearLocal("missing");
			return;
		}
		const state = this.#local;
		if (!state || state.path !== file || stat.size < state.offset) {
			this.#readLocal(file, stat);
			return;
		}
		if (
			stat.size === state.seen.size &&
			stat.mtimeMs === state.seen.mtimeMs &&
			++this.#idlePolls < SENTINEL_CHECK_EVERY
		)
			return;
		this.#idlePolls = 0;
		this.#readLocal(file, stat, state);
	}

	#clearLocal(reason: string): void {
		if (!this.#local && this.#localUnavailable === reason) return;
		this.#local = undefined;
		this.#localUnavailable = reason;
		this.model = undefined;
		this.#patches.clear();
		this.#rebuild([]);
	}

	#readLocal(file: string, stat: AgentTranscriptStat, state?: LocalState): void {
		this.#loading = true;
		void this.#loadLocal(file, stat, state)
			.catch((error: unknown) => {
				// The state stays: the next poll retries.
				logger.debug("transcript viewer: read failed", { error: String(error) });
			})
			.finally(() => {
				this.#loading = false;
			});
	}

	async #loadLocal(file: string, stat: AgentTranscriptStat, state?: LocalState): Promise<void> {
		const source = this.deps.transcript;
		if (state) {
			const [head, tail] = await Promise.all([
				state.head.text
					? source.readFrom(file, 0, Buffer.byteLength(state.head.text, "utf8"))
					: Promise.resolve(""),
				source.readFrom(file, state.tail.offset),
			]);
			if (this.#disposed || this.ref()?.sessionFile !== file) return;
			if (head === state.head.text && tail.startsWith(state.tail.text)) {
				// A window answers only for the bytes it read; the next poll must read on.
				const answered = {
					...stat,
					size: Math.min(stat.size, state.tail.offset + Buffer.byteLength(tail, "utf8")),
				};
				this.#appendLocal(answered, state, tail.slice(state.tail.text.length));
				return;
			}
		}
		const text = await source.readFrom(file, 0);
		if (this.#disposed || this.ref()?.sessionFile !== file) return;
		const { complete } = splitComplete(text);
		const offset = Buffer.byteLength(complete, "utf8");
		this.#localUnavailable = "";
		const answered = { ...stat, size: Math.min(stat.size, Buffer.byteLength(text, "utf8")) };
		this.#local = { path: file, seen: answered, offset, ...sentinelsOf(complete, offset) };
		this.model = undefined;
		this.#patches.clear();
		const entries = source.parseEntries(complete);
		this.#patches.add(entries, 0);
		this.#rebuild(this.#messages(entries));
	}

	#appendLocal(stat: AgentTranscriptStat, state: LocalState, rest: string): void {
		const { complete } = splitComplete(rest);
		const offset = state.offset + Buffer.byteLength(complete, "utf8");
		const windows = sentinelsOf(state.tail.text + complete, offset);
		this.#local = {
			path: state.path,
			seen: stat,
			offset,
			head: state.offset === 0 ? windows.head : state.head,
			tail: windows.tail,
		};
		const previousModel = this.model;
		const entries = complete ? this.deps.transcript.parseEntries(complete) : [];
		if (!this.#renderWindow(entries, state.offset) && this.model !== previousModel) this.touch();
	}

	#fetchRemote(): void {
		const remote = this.deps.remote;
		if (!remote || this.#remoteInFlight) return;
		const from = this.#remoteBytes;
		const token = ++this.#remoteToken;
		this.#remoteInFlight = true;
		// `from` is 0 or the end of a whole record parsed: the host starts the viewer over when a rewrite moved it,
		// or replaced the file `#remoteFile` names.
		remote
			.readTranscript(this.deps.agentId, from, { atRecordStart: true, file: this.#remoteFile })
			.then(result => {
				if (token !== this.#remoteToken || this.#disposed) return;
				this.#remoteInFlight = false;
				if (!result) {
					if (!this.hasRemoteData && !this.remoteUnavailable) {
						this.remoteUnavailable = true;
						this.touch();
					}
					return;
				}
				if (result.error) {
					this.remoteError = result.error;
					this.hasRemoteData = true;
					this.remoteUnavailable = false;
					this.#stopPolling();
					this.touch();
					return;
				}
				if (result.newSize < from) {
					// The host's transcript rotated or was rewritten: start over.
					this.#remoteBytes = 0;
					this.#remoteFile = undefined;
					this.remoteError = "";
					this.hasRemoteData = false;
					this.model = undefined;
					this.#patches.clear();
					this.#rebuild([]);
					this.#fetchRemote();
					return;
				}
				this.remoteUnavailable = false;
				this.remoteError = "";
				this.hasRemoteData = true;
				const { complete } = splitComplete(result.text);
				this.#remoteBytes = from + Buffer.byteLength(complete, "utf-8");
				this.#remoteFile = result.file;
				const entries = complete ? this.deps.transcript.parseEntries(complete) : [];
				if (!this.#renderWindow(entries, from)) this.touch();
			})
			.catch((error: unknown) => {
				if (token === this.#remoteToken) this.#remoteInFlight = false;
				logger.warn("transcript viewer: remote fetch failed", { id: this.deps.agentId, error: String(error) });
			});
	}

<<<<<<< HEAD
	/** Messages, compactions and recorded job frames, noting the model (the first reply's, a model change's). */
||||||| 571236a1085b
	/** Message entries and recorded job frames, noting the model (the first reply's, a model change's). */
=======
	/** A later record may change a message from a previous window; rebuild the cards in that case. */
	#renderWindow(entries: AgentTranscriptEntry[], start: number): boolean {
		const patchedEarlier = this.#patches.add(entries, start).length > 0;
		const messages = this.#messages(entries);
		if (patchedEarlier) {
			this.#rebuild([...this.#rendered, ...messages]);
			return true;
		}
		if (messages.length === 0) return false;
		this.#append(messages);
		return true;
	}

	/** Message entries and recorded job frames, noting the model (the first reply's, a model change's). */
>>>>>>> 899836acd5f0
	#messages(entries: readonly AgentTranscriptEntry[]): ViewerEntry[] {
		const messages: ViewerEntry[] = [];
		for (const entry of entries) {
			if (isEntryPatchRecord(entry)) continue;
			if (entry.type === "message") {
				messages.push(entry);
				if (!this.model && entry.message.role === "assistant") this.model = entry.message.model;
			} else if (entry.type === "compaction") messages.push(entry);
			else if (entry.type === "model_change") this.model = entry.model;
			else {
				const data = jobResultOf(entry);
				if (data) messages.push({ type: "jobResult", at: Date.parse(entry.timestamp), data });
			}
		}
		return messages;
	}

	/** The cards of the files call `toolCallId` changed, listed in `details.changes`, onto `added`. */
	#addFileChanges(added: ViewerBlock[], toolCallId: string, toolName: string, details: unknown, at: number): void {
		for (const change of fileChangeCalls(toolCallId, toolName, details)) {
			const card = fileChangeToolCall(change, at, this.deps.obfuscator);
			card.setExpanded(untrack(this.expanded));
			this.#tools.set(change.id, card);
			added.push({ kind: "tool", id: change.id, call: card });
		}
	}

	#rebuild(entries: readonly ViewerEntry[]): void {
		this.#rendered = [];
		this.#retireCalls();
		this.#tally.reset();
		this.#append(entries);
	}

	#append(entries: readonly ViewerEntry[]): void {
		const added: ViewerBlock[] = [];
		for (const entry of entries) {
			this.#rendered.push(entry);
			if (entry.type === "jobResult") {
				// The job's last frame supersedes the call's "running" result; its files follow from when it settled.
				const { toolCallId, toolName, result: frame } = entry.data;
				const call = this.#tools.get(toolCallId);
				if (!call) continue;
				const { result, partial } = jobFrameResult(frame);
				call.updateResult(result, partial, entry.at);
				this.#addFileChanges(added, toolCallId, toolName, frame.details, entry.at);
				continue;
			}
			if (entry.type === "compaction") {
				added.push(compactionBlock(entry.id, entry, getPreservedArchive(entry.preserveData)?.frames.length ?? 0));
				continue;
			}
			const message = entry.message;
			// A turn's prompt starts its clock, as in the main transcript (`/skill:` and collab prompts included).
			this.#tally.observe(message);
			switch (message.role) {
				case "user":
				case "developer": {
					if (message.role !== "user") break;
					if (message.parentIrc) {
						added.push({
							kind: "parentIrc",
							id: entry.id,
							parentIrc: message.parentIrc,
							timestamp: message.timestamp,
						});
						break;
					}
					const richText =
						message.richText ?? legacyTextToRichText(textContent(message.content), { keepMath: true });
					const images = imageContent(message.content);
					if (richText.length === 0 && images.length === 0) break;
					added.push({
						kind: "user",
						id: entry.id,
						text: richTextToPlainCopy(richText),
						richText,
						synthetic: message.synthetic ?? false,
						timestamp: message.timestamp,
						liveSteered: message.liveSteered === true,
						images,
					});
					break;
				}
				case "assistant": {
					const usage = this.#tally.add(message);
					added.push({ kind: "assistant", id: entry.id, message, usage });
					for (const part of message.content) {
						if (part.type !== "toolCall") continue;
						const call = new ToolCall({
							obfuscator: this.deps.obfuscator,
							id: part.id,
							name: part.name,
							args: part.arguments,
							...(this.deps.inspectShell ? { inspectShell: this.deps.inspectShell } : {}),
						});
						const settings = this.deps.settings;
						if (settings && part.name === "edit") {
							const model = formatModelString({ provider: message.provider, id: message.model });
							call.setRenderContext({
								editMode: resolveEditToolMode({ settings, getActiveModelString: () => model }),
							});
						}
						call.setArgsComplete();
						call.setExpanded(untrack(this.expanded));
						this.#tools.set(part.id, call);
						added.push({ kind: "tool", id: part.id, call });
					}
					break;
				}
				case "toolResult": {
					const call = this.#tools.get(message.toolCallId);
					if (!call) break;
					call.updateResult(
						{ content: message.content, details: message.details, isError: message.isError } as ToolCallResult,
						false,
					);
					call.seal();
					this.#addFileChanges(added, message.toolCallId, message.toolName, message.details, message.timestamp);
					break;
				}
				case "compactionSummary":
					added.push(compactionBlock(entry.id, message, message.images?.length ?? 0));
					break;
				case "custom":
					if (message.display === false) break;
					if (message.customType === "handoff") {
						added.push({ kind: "handoff", id: entry.id, content: message.content });
					} else if (
						message.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE &&
						isIdleCompactionMarkerInfo(message.details)
					) {
						const previous = added.at(-1) ?? untrack(this.blocks).at(-1);
						const idle = previous?.kind === "compaction" && pairedIdleCompaction(previous, message.details);
						if (idle) {
							const merged = { ...previous, idle };
							if (added.length) added[added.length - 1] = merged;
							else this.blocks.set(untrack(this.blocks).with(-1, merged));
						} else {
							added.push({ kind: "compactionMarker", id: entry.id, info: message.details });
						}
					}
					break;
				case "branchSummary":
					added.push({ kind: "branch", id: entry.id, summary: message.summary });
					break;
			}
		}
		if (added.length > 0) this.blocks.set([...untrack(this.blocks), ...added]);
		this.touch();
	}

	// ─── Input ────────────────────────────────────────────────────────────

	toggleExpanded(): void {
		const expanded = !untrack(this.expanded);
		this.expanded.set(expanded);
		for (const call of this.#tools.values()) call.setExpanded(expanded);
		this.touch();
	}

	/** Esc: clear a non-empty draft, else close. */
	escape(): void {
		if (this.draft.text.trim() !== "") {
			this.draft = { text: "", cursor: 0 };
			this.touch();
			return;
		}
		this.deps.onClose();
	}

	submit(): void {
		const text = this.draft.text.trim();
		this.draft = { text: "", cursor: 0 };
		this.touch();
		if (!text) return;
		this.notice = undefined;
		const id = this.deps.agentId;
		if (this.deps.remote) {
			this.deps.remote.chat(id, text);
			return;
		}
		const lifecycle = this.deps.lifecycle;
		if (!lifecycle) return;
		void (async () => {
			try {
				// Revives a parked agent; steers a live one mid-turn; an extension's agent gets it through its receiver.
				await sendOperatorMessage(id, text, { lifecycle: lifecycle() });
			} catch (error) {
				this.notice = error instanceof Error ? error.message : String(error);
			}
			this.touch();
		})();
	}

	/** Scroll the terminal body by `delta` rows (against the last paint's geometry). */
	scrollBy(delta: number): void {
		const max = Math.max(0, this.bodyRows - this.bodyHeight);
		this.scroll = Math.max(0, Math.min(max, this.scroll + delta));
		this.followTail = this.scroll >= max;
		this.touch();
	}

	scrollToTop(): void {
		this.scrollBy(Number.NEGATIVE_INFINITY);
	}

	scrollToBottom(): void {
		this.scrollBy(Number.POSITIVE_INFINITY);
	}

	/** Terminal keys before the draft gets them; true when handled. */
	key(id: string, text: string | undefined): boolean {
		if (this.deps.hubKeys.includes(id)) {
			this.deps.onHubClose();
			return true;
		}
		if (id === "escape") {
			this.escape();
			return true;
		}
		if (this.deps.expandKeys.includes(id)) {
			this.toggleExpanded();
			return true;
		}
		// Typing a message takes every key; an empty draft leaves them to scrolling.
		if (!this.sendable || this.draft.text.trim() === "") {
			const page = Math.max(1, this.bodyHeight);
			const delta: Record<string, number> = {
				up: -1,
				down: 1,
				k: -1,
				j: 1,
				"shift+up": -5,
				"shift+down": 5,
				pageUp: -page,
				pageDown: page,
			};
			if (delta[id] !== undefined) {
				this.scrollBy(delta[id]);
				return true;
			}
			if (id === "home" || text === "g") {
				this.scrollToTop();
				return true;
			}
			if (id === "end" || text === "G") {
				this.scrollToBottom();
				return true;
			}
		}
		if (this.sendable && getKeybindings().matchesId(id, "tui.input.submit")) {
			this.submit();
			return true;
		}
		return false;
	}
}
