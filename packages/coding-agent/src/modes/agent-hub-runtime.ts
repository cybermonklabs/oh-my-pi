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
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	refTranscriptStorage,
} from "../registry/agent-registry";
import { registerPersistedSubagents, sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { WINDOW_ENTRY_PATCH_HOOKS } from "../session/entry-patches";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import {
	defaultSessionStorage,
	readSessionLinesFrom,
	type SessionStorage,
	transcriptStorageFor,
} from "../session/session-storage";

/**
 * Transcript reads and parser used by local and host-backed transcript viewers.
 * Reads go through `storage()`, the session storage holding the transcripts:
 * under `session.storage: sql` a transcript is a row with no file behind it.
 * A transcript in a temporary subagent lease is read in the store its agent's
 * ref names, the lease's file store ({@link refTranscriptStorage}).
 * Each read is a window of at most 8 MiB, which the viewer reads on from. The
 * parser applies a window's `entry_patch` records to its entries and returns
 * the records too, for the viewer to apply to entries of earlier windows.
 */
function transcriptSource(
	storage: () => SessionStorage,
	registry: () => AgentRegistryApi = () => AgentRegistry.global(),
): AgentTranscriptSource {
	const storageOf = (file: string): SessionStorage => {
		const ref = registry()
			.list()
			.find(candidate => candidate.sessionFile === file);
		return ref ? refTranscriptStorage(ref, storage()) : transcriptStorageFor(file, storage());
	};
	return {
		stat: file => {
			const current = storageOf(file);
			// The viewer polls, and a stat that throws reads as no transcript yet: a key-indexed store that has not
			// loaded `file` reads it by its key now, so the next poll's stat answers.
			if (current.isLoaded?.(file) === false) void current.load?.({ paths: [file] }).catch(() => undefined);
			return current.statSync(file);
		},
		readFrom: async (file, offset) => (await readSessionLinesFrom(storageOf(file), file, offset)).text,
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
		transcript: storage
			? transcriptSource(
					() => storage,
					() => registry,
				)
			: agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				storage,
				onCopiedRef: ref => copied.add(ref),
			}),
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
