import * as path from "node:path";
import { applyEntryPatches, isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import type { AgentHubDeps, AgentHubRemote } from "@oh-my-pi/pi-tui/overlays/agent-hub";
import type { AgentRecordLike } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import { type AgentCostSnapshot, aggregateCost } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import type { AgentTranscriptEntry, AgentTranscriptSource } from "@oh-my-pi/pi-tui/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { registerPersistedSubagents, sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { WINDOW_ENTRY_PATCH_HOOKS } from "../session/entry-patches";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import { defaultSessionStorage, readSessionLinesFrom, type SessionStorage } from "../session/session-storage";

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

/**
 * Journals proven to be the source of a fork copy into a root, by root: the scan compares the source
 * transcript's header id with the copy's under the root ({@link registerPersistedSubagents}'s `onCopiedRef`),
 * and the proof belongs to the journal it compared, which the scan reports, not to the registry ref that held
 * it and not to whatever that ref holds now. A ref is a handle: `AgentRegistry.attachSession` points the same
 * ref at another transcript, during the scan's header reads as well as after them, and a proof taken from the
 * ref would then speak for a journal nobody compared, so a hub opened afterwards would show an unrelated
 * transcript as this session's. Held per root rather than in one hub's closure, because the HUD's count reads
 * the same rule between hub opens.
 */
const copiedIntoRoot = new Map<string, Set<string>>();

function markCopiedIntoRoot(comparedSessionFile: string, rootSessionFile: string): void {
	const root = path.resolve(rootSessionFile);
	const journals = copiedIntoRoot.get(root);
	if (journals) journals.add(path.resolve(comparedSessionFile));
	else copiedIntoRoot.set(root, new Set([path.resolve(comparedSessionFile)]));
}

/** `options`' root transcript, or `undefined` when there is none to scope by, or the roster is a guest's mirror. */
function scopedRoot(options: { sessionFile?: string | null; remote?: AgentHubRemote }): string | undefined {
	if (options.remote) return undefined;
	return options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
}

/**
 * The rule this session's agents are listed by: the Agent Hub's roster and the HUD's inspectable count both
 * read it. A ref belongs when it has no transcript of its own, when its transcript lives in `sessionFile`'s
 * artifacts tree, or when a fork copied that transcript into the tree, which makes its history inspectable
 * here. `undefined` (every ref belongs) for a session with no transcript, and for a collab guest, whose
 * registry mirrors the host's agents, whose transcripts never sit under the guest's replica session.
 */
export function agentHubSessionFilter(options: {
	sessionFile?: string | null;
	remote?: AgentHubRemote;
}): ((ref: AgentRecordLike) => boolean) | undefined {
	const rootSessionFile = scopedRoot(options);
	if (!rootSessionFile) return undefined;
	const root = path.resolve(rootSessionFile);
	// Asked per call, never once here: the hub builds its filter before its scan runs, and the scan is what
	// proves the copies.
	return ref =>
		!ref.sessionFile ||
		sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile) ||
		(copiedIntoRoot.get(root)?.has(path.resolve(ref.sessionFile)) ?? false);
}

/**
 * Whether this session runs an agent's work, for the HUD's running count and list. A fork copy makes a
 * worker's history inspectable here ({@link agentHubSessionFilter}), but its live run belongs to the session
 * holding the journal it writes: the source can start that worker again on its own transcript, and this
 * session must not then report it as running here. So this rule is the roster's without the copy: no
 * transcript of its own, or a transcript in this session's tree.
 */
export function agentRunsInSessionFilter(options: {
	sessionFile?: string | null;
	remote?: AgentHubRemote;
}): ((ref: AgentRecordLike) => boolean) | undefined {
	const rootSessionFile = scopedRoot(options);
	if (!rootSessionFile) return undefined;
	return ref => !ref.sessionFile || sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile);
}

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
	const proofRoot = scopedRoot(options);
	return {
		registry,
		inSession: agentHubSessionFilter(options),
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote, storage }),
		manageActivityLive: !options.activity,
		transcript: storage ? transcriptSource(() => storage) : agentTranscriptSource,
		loadPersisted: async shouldContinue => {
			await registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				storage,
				// The root the proof is recorded under is the one the rule reads back (`scopedRoot`), not the
				// transcript this hub was opened on: a collab guest's hub has a replica session file, and its
				// roster is unscoped, so a proof filed under it would be read by nobody.
				onCopiedRef: proofRoot
					? comparedSessionFile => markCopiedIntoRoot(comparedSessionFile, proofRoot)
					: undefined,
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
 */
export function sumSubagentTreeCost(args: {
	refs: readonly AgentRef[];
	observers: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	/** Id of the main session whose tree is summed. */
	rootSessionId?: string;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}): number {
	const { observers, rootSessionFile, rootSessionId, sessionCosts } = args;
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
					? rootSessionFile !== undefined && sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)
					: observed !== undefined;
		if (!inTree) continue;
		rows.push(ref);
		if (observed) observedById.set(ref.id, observed);
	}
	return aggregateCost({ rows, observedById, sessionCosts });
}
