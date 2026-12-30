import { isEnoent } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry } from "../../registry/agent-registry";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { invalidSummaryIds } from "../../session/compaction-provenance";
import { parseSessionEntries, readSessionReaderProjection } from "../../session/session-loader";
import {
	applyRecordsForReader,
	readerJournalLineage,
	readerProjectionRevision,
	transcriptMessageForReader,
} from "../../session/withheld";
import {
	defaultSessionStorage,
	readSessionLinesFrom,
	retryRacedRead,
	type SessionStorage,
} from "../../session/session-storage";
import { type AgentProgress } from "@oh-my-pi/pi-tui/tools/task";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../task";
import type { SubagentLifecycleEvent } from "../../task/types";
import type { EventBus } from "../../utils/event-bus";
import type {
	RpcSubagentEventFrame,
	RpcSubagentFrame,
	RpcSubagentMessagesResult,
	RpcSubagentSnapshot,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";

export interface RpcSubagentTranscriptSelector {
	subagentId?: string;
	sessionFile?: string;
	fromByte?: number;
}

type RpcSubagentOutput = (frame: RpcSubagentFrame) => void;

const MAX_RETAINED_TRANSCRIPT_REFERENCES = 256;

function statusFromLifecycle(status: SubagentLifecyclePayload["status"]): AgentProgress["status"] {
	return status === "started" ? "running" : status;
}

function isTerminalLifecycleStatus(status: SubagentLifecyclePayload["status"]): boolean {
	return status !== "started";
}

function hasSameOwner(
	payload: Pick<SubagentLifecyclePayload | SubagentProgressPayload, "parentToolCallId" | "sessionFile">,
	snapshot: RpcSubagentSnapshot,
): boolean {
	if (payload.parentToolCallId !== undefined && snapshot.parentToolCallId !== undefined) {
		return payload.parentToolCallId === snapshot.parentToolCallId;
	}
	if (payload.sessionFile !== undefined && snapshot.sessionFile !== undefined) {
		return payload.sessionFile === snapshot.sessionFile;
	}
	return true;
}

function addPruned(set: Set<string>, value: string, maxSize: number): void {
	set.delete(value);
	set.add(value);
	while (set.size > maxSize) {
		const oldest = set.keys().next();
		if (oldest.done) break;
		set.delete(oldest.value);
	}
}

/**
 * The complete entries of `sessionFile` from byte `fromByte`, read in a window
 * of at most 8 MiB (more only for a line longer than 4 MiB), so a long
 * transcript is never held whole; a caller reads on from `nextByte`. A cursor
 * past the end, or one no record ends right before (the transcript was
 * rewritten since the caller's last read), reads the transcript again from its
 * start and reports `reset`, so the caller drops what it read before. A
 * rewrite that still ends a record right before the cursor goes unseen: the
 * read then goes on from the cursor in the new body. The window's
 * `entry_patch` and `tool_result_prune` records are applied to its entries in
 * journal order and stay among them, so a caller that holds entries from
 * earlier windows applies them there, in the same order.
 */
export async function readRpcSubagentTranscript(
	sessionFile: string,
	fromByte = 0,
	storage: SessionStorage = defaultSessionStorage(),
	expectedProjectionRevision?: string,
): Promise<RpcSubagentMessagesResult> {
	return retryRacedRead(() =>
		readRpcSubagentTranscriptAttempt(sessionFile, fromByte, storage, expectedProjectionRevision),
	);
}

async function readRpcSubagentTranscriptAttempt(
	sessionFile: string,
	fromByte: number,
	storage: SessionStorage,
	expectedProjectionRevision?: string,
): Promise<RpcSubagentMessagesResult> {
	let startByte = Number.isFinite(fromByte) ? Math.max(0, Math.trunc(fromByte)) : 0;
	let size: number;
	let text: string;
	try {
		// From the byte before the cursor: the newline of the record the caller read last.
		({ text, size } = await readSessionLinesFrom(storage, sessionFile, Math.max(0, startByte - 1)));
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return {
			sessionFile,
			fromByte: startByte,
			nextByte: startByte,
			reset: false,
			entries: [],
			messages: [],
		};
	}
	let reset = false;
	if (startByte > 0 && text.startsWith("\n")) {
		text = text.slice(1);
	} else if (startByte > 0) {
		// The transcript was rewritten shorter, or with no record ending at the cursor: read it again from the start.
		startByte = 0;
		reset = true;
		({ text, size } = await readSessionLinesFrom(storage, sessionFile, 0));
	}

	const lastNewline = text.lastIndexOf("\n");
	const completeText = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
	const parsed = completeText.length > 0 ? parseSessionEntries(completeText) : [];
	const projection =
		startByte === 0 && Buffer.byteLength(completeText, "utf8") >= size
			? undefined
			: await readSessionReaderProjection(sessionFile, storage, parsed, { fromByte: startByte, text: completeText });
	const lineage = readerJournalLineage(parsed.find(entry => entry.type === "session"));
	const invalid = projection?.invalid ?? invalidSummaryIds(parsed, { journalLineage: lineage });
	const projectionRevision = readerProjectionRevision(projection?.decisions ?? parsed, invalid);
	if (startByte > 0 && expectedProjectionRevision !== undefined && expectedProjectionRevision !== projectionRevision) {
		return { ...(await readRpcSubagentTranscriptAttempt(sessionFile, 0, storage)), reset: true };
	}
	const entries = applyRecordsForReader(parsed, { ...projection, window: true, invalid });
	const nextByte = startByte + Buffer.byteLength(completeText, "utf8");

	return {
		sessionFile,
		fromByte: startByte,
		nextByte,
		reset,
		entries,
		messages: entries.flatMap(entry => {
			const projected = transcriptMessageForReader(entry);
			return projected ? [projected.message] : [];
		}),
		projectionRevision,
	};
}

export class RpcSubagentRegistry {
	#subagents = new Map<string, RpcSubagentSnapshot>();
	#transcriptSessionFilesBySubagentId = new Map<string, string>();
	#staleSubagentIds = new Set<string>();
	#unsubscribers: Array<() => void> = [];
	#eventUnsubscribe: (() => void) | undefined;
	#observabilityBus: EventBus | undefined;
	#output: RpcSubagentOutput;
	#subscriptionLevel: RpcSubagentSubscriptionLevel = "off";
	#changeListeners = new Set<() => void>();

	constructor(observabilityBus: EventBus, output: RpcSubagentOutput) {
		this.#observabilityBus = observabilityBus;
		this.#output = output;
		this.#unsubscribers.push(
			observabilityBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				this.handleLifecycle(data as SubagentLifecycleEvent);
			}),
			observabilityBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
				this.handleProgress(data as SubagentProgressPayload);
			}),
		);
	}

	dispose(): void {
		this.#eventUnsubscribe?.();
		this.#eventUnsubscribe = undefined;
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers = [];
		this.#observabilityBus = undefined;
		this.#subagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
		this.#staleSubagentIds.clear();
		this.#notifyChange();
		this.#changeListeners.clear();
	}

	/** Clears the roster and, if provided, reports each listener failure before notifying the next listener. */
	clear(onListenerError?: (error: unknown) => void): void {
		for (const subagentId of this.#subagents.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		for (const subagentId of this.#transcriptSessionFilesBySubagentId.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		this.#subagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
		this.#notifyChange(onListenerError);
	}

	/**
	 * Call `listener` after every change to the roster `getSubagents` returns: a
	 * subagent starts, reports progress or finishes, or the roster is cleared or
	 * disposed. Returns the unsubscribe function.
	 */
	onChange(listener: () => void): () => void {
		this.#changeListeners.add(listener);
		return () => this.#changeListeners.delete(listener);
	}

	#notifyChange(onListenerError?: (error: unknown) => void): void {
		for (const listener of this.#changeListeners) {
			try {
				listener();
			} catch (error) {
				if (!onListenerError) throw error;
				onListenerError(error);
			}
		}
	}

	setSubscriptionLevel(level: RpcSubagentSubscriptionLevel): void {
		const observabilityBus = this.#observabilityBus;
		if (level === "events" && !this.#eventUnsubscribe && observabilityBus) {
			this.#eventUnsubscribe = observabilityBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				this.handleEvent(data as SubagentEventPayload);
			});
		} else if (level !== "events" && this.#eventUnsubscribe) {
			this.#eventUnsubscribe();
			this.#eventUnsubscribe = undefined;
		}
		this.#subscriptionLevel = level;
	}

	getSubscriptionLevel(): RpcSubagentSubscriptionLevel {
		return this.#subscriptionLevel;
	}

	getSubagents(): RpcSubagentSnapshot[] {
		return [...this.#subagents.values()].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
	}

	#rememberTranscriptSession(subagentId: string, sessionFile: string | undefined): void {
		if (!sessionFile) return;
		this.#transcriptSessionFilesBySubagentId.delete(subagentId);
		this.#transcriptSessionFilesBySubagentId.set(subagentId, sessionFile);
		while (this.#transcriptSessionFilesBySubagentId.size > MAX_RETAINED_TRANSCRIPT_REFERENCES) {
			const oldest = this.#transcriptSessionFilesBySubagentId.keys().next();
			if (oldest.done) break;
			this.#transcriptSessionFilesBySubagentId.delete(oldest.value);
		}
	}

	#hasTranscriptSessionFile(sessionFile: string): boolean {
		for (const snapshot of this.#subagents.values()) {
			if (snapshot.sessionFile === sessionFile) return true;
		}
		for (const transcriptSessionFile of this.#transcriptSessionFilesBySubagentId.values()) {
			if (transcriptSessionFile === sessionFile) return true;
		}
		return false;
	}

	handleLifecycle({ initialSessionFile, ...payload }: SubagentLifecycleEvent): void {
		const existing = this.#subagents.get(payload.id);
		if (existing && !hasSameOwner({ ...payload, sessionFile: initialSessionFile ?? payload.sessionFile }, existing)) {
			return;
		}
		if (!existing && payload.status !== "started") return;
		if (payload.status === "started") {
			this.#staleSubagentIds.delete(payload.id);
		}
		const sessionFile =
			initialSessionFile === undefined ? (payload.sessionFile ?? existing?.sessionFile) : payload.sessionFile;
		if (initialSessionFile !== undefined && sessionFile === undefined) {
			this.#transcriptSessionFilesBySubagentId.delete(payload.id);
		}
		const snapshot: RpcSubagentSnapshot = {
			id: payload.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: payload.description ?? existing?.description,
			status: statusFromLifecycle(payload.status),
			task: existing?.task,
			assignment: existing?.assignment,
			sessionFile,
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			lastUpdate: Date.now(),
			progress: existing?.progress,
		};
		this.#rememberTranscriptSession(payload.id, sessionFile);
		if (isTerminalLifecycleStatus(payload.status)) {
			this.#subagents.delete(payload.id);
		} else {
			this.#subagents.set(payload.id, snapshot);
		}
		if (this.#subscriptionLevel !== "off") {
			this.#output({ type: "subagent_lifecycle", payload });
		}
		this.#notifyChange();
	}

	handleProgress(payload: SubagentProgressPayload): void {
		const progress = payload.progress;
		if (this.#staleSubagentIds.has(progress.id)) return;
		const existing = this.#subagents.get(progress.id);
		if (!existing) return;
		if (!hasSameOwner(payload, existing)) return;
		const sessionFile = payload.sessionFile ?? existing?.sessionFile;
		this.#rememberTranscriptSession(progress.id, sessionFile);
		this.#subagents.set(progress.id, {
			id: progress.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: progress.description ?? existing?.description,
			status: progress.status,
			task: payload.task,
			assignment: payload.assignment,
			sessionFile,
			lastUpdate: Date.now(),
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			progress,
		});
		if (this.#subscriptionLevel !== "off") {
			this.#output({ type: "subagent_progress", payload });
		}
		this.#notifyChange();
	}

	handleEvent(payload: SubagentEventPayload): void {
		if (this.#staleSubagentIds.has(payload.id)) return;
		if (this.#subscriptionLevel !== "events") return;
		this.#output({ type: "subagent_event", payload } satisfies RpcSubagentEventFrame);
	}

	resolveSessionFile(selector: RpcSubagentTranscriptSelector): string {
		if (selector.subagentId) {
			const snapshot = this.#subagents.get(selector.subagentId);
			const sessionFile = snapshot?.sessionFile ?? this.#transcriptSessionFilesBySubagentId.get(selector.subagentId);
			if (!sessionFile) {
				throw new Error(`Unknown subagent or session file unavailable: ${selector.subagentId}`);
			}
			return sessionFile;
		}

		if (selector.sessionFile) {
			if (this.#hasTranscriptSessionFile(selector.sessionFile)) return selector.sessionFile;
			throw new Error("Unknown subagent session file");
		}

		throw new Error("get_subagent_messages requires subagentId or sessionFile");
	}
}

/** A subagent from this session's roster, bound to its live registry ref. */
export interface RpcOwnedSubagent {
	ref: AgentRef;
	session: AgentSessionHandle;
}

/**
 * Resolve a `get_subagents` id to its live registry ref, or `undefined` when
 * the host must not reach it (unknown, finished, accepted, parked, aborted, or
 * another session's agent).
 *
 * Agent ids are unique only within one parent session's artifacts scope, and
 * the process-global registry keeps the latest ref per id, so the ref must
 * carry the transcript file this session's roster recorded
 * (`<artifactsDir>/<id>.jsonl`) and still hold its live session. The ref must
 * be `running`, or `idle` between two turns of a run still being driven: its
 * run neither ended nor accepted. A synchronous subagent waiting for its own
 * async jobs (an eval `agent()` handle) is idle there while `get_subagents`
 * still lists it running. The executor stamps `lifecycle.endedAt` once a run's
 * drive ends (a first run, a follow-up turn or an IRC wake turn), whatever the
 * outcome, a thrown drive included, and once a first run fails in its setup
 * before its drive; acceptance also stamps
 * `lifecycle.acceptedAt`; both happen before the cleanup and the terminal
 * lifecycle frame that prunes the roster, so an accepted idle ref, and one
 * whose run failed or stopped and is only being cleaned up, stay out of reach.
 * A ref still `running` is reachable either way.
 */
export function resolveOwnedLiveSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
): RpcOwnedSubagent | undefined {
	const snapshot = subagentRegistry.getSubagents().find(candidate => candidate.id === subagentId);
	// Progress can briefly report a terminal status before the terminal
	// lifecycle frame prunes the snapshot; treat that as not running.
	if ((snapshot?.status !== "running" && snapshot?.status !== "pending") || !snapshot.sessionFile) return undefined;
	const ref = AgentRegistry.global().get(subagentId);
	if (ref?.kind !== "sub" || !ref.session || ref.sessionFile !== snapshot.sessionFile) return undefined;
	const reachable =
		ref.status === "running" ||
		(ref.status === "idle" && ref.lifecycle?.endedAt === undefined && ref.lifecycle?.acceptedAt === undefined);
	return reachable ? { ref, session: ref.session } : undefined;
}
