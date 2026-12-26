import * as path from "node:path";
import { applyEntryPatches, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import type { AgentHubDeps, AgentHubRemote } from "@oh-my-pi/pi-tui/overlays/agent-hub";
import type { AgentRecordLike } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import {
	type AgentCostSnapshot,
	aggregateCost,
	hubFallbackStatsSession,
	readLiveSessionCost,
} from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import type { AgentTranscriptEntry, AgentTranscriptSource } from "@oh-my-pi/pi-tui/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	sessionFileBelongsToRoot,
} from "../registry/agent-registry";
import { registerPersistedSubagents } from "../registry/persisted-agents";
import { WINDOW_ENTRY_PATCH_HOOKS } from "../session/entry-patches";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import {
	defaultSessionStorage,
	journalIdentity,
	readSessionLinesFrom,
	type SessionStorage,
} from "../session/session-storage";

/**
 * Transcript reads and parser used by local and host-backed transcript viewers.
 * Reads go through `storage()`, the session storage holding the transcripts:
 * under `session.storage: sql` a transcript is a row with no file behind it.
 * Each read is a window of at most 8 MiB, which the viewer reads on from. The
 * parser applies a window's `entry_patch` records to its entries and returns
 * the records too, for the viewer to apply to entries of earlier windows.
 */
function transcriptSource(storage: () => SessionStorage): AgentTranscriptSource {
	return {
		stat: file => {
			const current = storage();
			// The viewer polls, and a stat that throws reads as no transcript yet: a key-indexed store that has not
			// loaded `file` reads it by its key now, so the next poll's stat answers.
			if (current.isLoaded?.(file) === false) void current.load?.({ paths: [file] }).catch(() => undefined);
			return current.statSync(file);
		},
		readFrom: async (file, offset) => (await readSessionLinesFrom(storage(), file, offset)).text,
		parseEntries: text => {
			const parsed = parseSessionEntries(text);
			applyEntryPatches(parsed, WINDOW_ENTRY_PATCH_HOOKS);
			const entries: AgentTranscriptEntry[] = [];
			for (const entry of parsed) {
				if (entry.type === "message") {
					if (entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
					entries.push(entry);
				} else if (entry.type === "model_change" || isEntryPatchRecord(entry)) {
					entries.push(entry);
				}
			}
			return entries;
		},
	};
}

/** {@link transcriptSource} over the default session storage, for viewers without a session at hand. */
export const agentTranscriptSource: AgentTranscriptSource = transcriptSource(defaultSessionStorage);

/** Host services used by the roster, without exposing runtime implementation to tui. */
export function createAgentHubRuntime(
	options: {
		registry?: AgentRegistryApi;
		lifecycle?: AgentLifecycleApi;
		irc?: IrcBusApi;
		activity?: AgentActivityIndex;
		remote?: AgentHubRemote;
		settings?: Settings;
		sessionFile?: string | null;
		/** Storage the session's subagent tree lives in (its session manager's); default: the default session storage. */
		storage?: SessionStorage;
		/**
		 * Called with the session file once a load of its persisted agents ran to its end with the hub open: the hub
		 * has read the tree. It says nothing about their spend: the status line's `partial` label does not use it.
		 */
		onPersistedLoaded?: (sessionFile: string) => void;
	} = {},
): Pick<
	AgentHubDeps<AgentRef>,
	| "registry"
	| "inSession"
	| "lifecycle"
	| "irc"
	| "activity"
	| "manageActivityLive"
	| "transcript"
	| "loadPersisted"
	| "getRoleInfo"
> {
	const registry = options.registry ?? AgentRegistry.global();
	const { storage } = options;
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	const copied = new Set<AgentRecordLike>();
	return {
		registry,
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session.
		inSession:
			rootSessionFile && !options.remote
				? ref => !ref.sessionFile || sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile) || copied.has(ref)
				: undefined,
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote, storage }),
		manageActivityLive: !options.activity,
		transcript: storage ? transcriptSource(() => storage) : agentTranscriptSource,
		loadPersisted: async shouldContinue => {
			await registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				storage,
				onCopiedRef: ref => copied.add(ref),
			});
			if (rootSessionFile && shouldContinue()) options.onPersistedLoaded?.(rootSessionFile);
		},
		getRoleInfo: options.settings ? role => getRoleInfo(role, options.settings!) : undefined,
	};
}

/**
 * Agent Hub cost total for the main session's subagent tree (descendants
 * included). Excludes the main session's own advisors, which the status line
 * bills separately. A ref whose record names its main session
 * (`history.rootSessionId`, written at spawn and restore) counts when that is
 * `rootSessionId`, with or without a transcript (a run with no session keeps
 * its subagents' transcripts outside any session tree). A record that names
 * none (written before records named it) counts by its transcript, only
 * inside `rootSessionFile`'s artifacts tree (the process-global registry keeps
 * earlier sessions' agents), and a file-less one only while this session's
 * observer tracks it.
 *
 * Each ref counts under its journal in the tree ({@link treeJournalOf}): a journal a `/move` of the root carried
 * counts at its new path, so a ref still on the old path and the journal's published spend are one journal. A journal
 * a live session writes counts that session's spend alone: refs of it with no live session (an older ref of a revived
 * worker) add nothing. With `spendFor`, the spend a journal's writer published (`SubagentSpendTracker.spendFor`)
 * replaces what the refs of that journal with no live session count (their `history.directCost` or retained
 * snapshot), once per journal: the writer's own total, so no history wins over it.
 */
export function sumSubagentTreeCost(args: {
	refs: readonly AgentRef[];
	observers: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	/** Id of the main session whose tree is summed. */
	rootSessionId?: string;
	/** The root's earlier session files (`previousSessionFiles` of its header: a `/move` left them). */
	previousRootSessionFiles?: readonly string[];
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
	/**
	 * The storage the tree's journals live in, which decides what names one of them ({@link journalIdentity}): a
	 * caller gives the store, never the rule, so none can supply one that merges two journals or splits one.
	 */
	storage?: SessionStorage;
	/**
	 * When supplied, the journal of every agent of the tree the registry holds is added here, whether the sum counts
	 * its spend or not: the journals a complete account of the tree must cover.
	 */
	members?: Set<string>;
	/**
	 * When supplied, the journal of every agent whose spend the sum takes from a live session of this process (one
	 * whose spend it can read) or from its writer's published summary is added here: those it holds exactly, not
	 * from a history read at some earlier time.
	 */
	exact?: Set<string>;
	/**
	 * The published spend of `sessionFile` in place of `ownCost`, the most the refs of it with no live session count
	 * (undefined: they count none); undefined keeps the refs' own.
	 */
	spendFor?: (sessionFile: string, ownCost: number | undefined) => number | undefined;
}): number {
	const { observers, rootSessionFile, rootSessionId, sessionCosts } = args;
	const previous = args.previousRootSessionFiles ?? [];
	const rows: AgentRef[] = [];
	const observedById = new Map<string, ObservableSession>();
	for (const ref of args.refs) {
		if (ref.id === MAIN_AGENT_ID) continue;
		if (ref.kind === "advisor" && (ref.parentId ?? MAIN_AGENT_ID) === MAIN_AGENT_ID) continue;
		const observed = observers.getSession(ref.id);
		const refRootSessionId = ref.history?.rootSessionId;
		const inTree =
			refRootSessionId !== undefined
				? refRootSessionId === rootSessionId
				: ref.sessionFile
					? rootSessionFile !== undefined &&
						treeJournalOf(ref.sessionFile, rootSessionFile, previous) !== undefined
					: observed !== undefined;
		if (!inTree) continue;
		rows.push(ref);
		if (observed) observedById.set(ref.id, observed);
	}
	const fileOf = (ref: AgentRef): string | undefined => {
		if (!ref.sessionFile) return undefined;
		return (rootSessionFile && treeJournalOf(ref.sessionFile, rootSessionFile, previous)) || ref.sessionFile;
	};
	// Two refs can name one journal by two spellings. One journal is one entry everywhere: the grouping, what the
	// caller is told (`members`, `exact`) and what `spendFor` is asked all go through the storage's own identity.
	const keyOf = journalIdentity(args.storage);
	const liveSessionOf = (ref: AgentRef) => hubFallbackStatsSession(ref, observedById.get(ref.id));
	const liveFiles = new Set<string>();
	for (const ref of rows) {
		const file = fileOf(ref);
		if (!file) continue;
		args.members?.add(keyOf(file));
		const session = liveSessionOf(ref);
		if (!session) continue;
		liveFiles.add(keyOf(file));
		// A live session of this process whose spend can be read holds its journal exactly.
		if (readLiveSessionCost(session) !== undefined) args.exact?.add(keyOf(file));
	}
	// A journal a live session writes: its refs with no live session add nothing.
	let kept = rows.filter(ref => {
		const file = fileOf(ref);
		return !file || liveSessionOf(ref) !== undefined || !liveFiles.has(keyOf(file));
	});
	let total = 0;
	if (args.spendFor) {
		// The refs of each journal no live session writes, and the most any of them counts.
		const parked = new Map<string, { refs: AgentRef[]; own: number | undefined }>();
		for (const ref of kept) {
			const file = fileOf(ref);
			if (!file || liveFiles.has(keyOf(file))) continue;
			const cost = aggregateCost({ rows: [ref], observedById, sessionCosts });
			const group = parked.get(keyOf(file)) ?? { refs: [], own: undefined };
			group.refs.push(ref);
			if (cost > 0) group.own = Math.max(group.own ?? 0, cost);
			parked.set(keyOf(file), group);
		}
		const replaced = new Set<AgentRef>();
		for (const [key, group] of parked) {
			const spend = args.spendFor(key, group.own);
			if (spend === undefined) continue;
			total += spend;
			args.exact?.add(key);
			for (const ref of group.refs) replaced.add(ref);
		}
		kept = kept.filter(ref => !replaced.has(ref));
	}
	return total + aggregateCost({ rows: kept, observedById, sessionCosts });
}

/**
 * The path `sessionFile` has in `root`'s subagent tree: itself when it lies in `root`'s artifacts tree; the same
 * place under `root`'s artifacts directory when it lies in the artifacts tree of one of `previousRoots` (the root's
 * earlier files, which a `/move` carried, tree and all, to `root`); otherwise undefined.
 */
export function treeJournalOf(
	sessionFile: string,
	root: string,
	previousRoots: readonly string[] = [],
): string | undefined {
	if (sessionFileBelongsToRoot(sessionFile, root)) return sessionFile;
	const stem = root.endsWith(".jsonl") ? root.slice(0, -".jsonl".length) : root;
	for (const previous of previousRoots) {
		if (!previous.endsWith(".jsonl") || path.resolve(previous) === path.resolve(sessionFile)) continue;
		if (!sessionFileBelongsToRoot(sessionFile, previous)) continue;
		const rest = path.relative(previous.slice(0, -".jsonl".length), path.resolve(sessionFile));
		if (rest.startsWith("..") || path.isAbsolute(rest)) continue;
		return path.join(stem, rest);
	}
	return undefined;
}
