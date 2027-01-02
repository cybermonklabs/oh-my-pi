/**
 * Protocol handler for agent:// URLs.
 *
 * Resolves agent output IDs against the artifacts directories of every active
 * session. Parents and subagents share outputs via this registry: a subagent
 * can read its parent's output IDs because both sessions are registered in
 * the shared context.
 *
 * An id with no `<id>.md` yet (a running agent, including one that has only
 * submitted non-terminal `yield` sections) resolves through the same agent
 * registry `write agent://<id>` messages: the read returns the agent's status
 * and its progress so far instead of `Not found`.
 *
 * URL forms:
 * - agent://<id> - Full output content. Nested subagent outputs are
 *   dot-qualified ids (`agent://Parent.Child` resolves `Parent.Child.md`).
 * - agent://<id>/<path> - JSON extraction: each segment is an object key, or
 *   an array index when the current value is an array
 *   (`agent://Parent.Child/reports/0/data`)
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resolveAgentModelPatterns } from "../config/model-resolver";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../config/model-selector";
import { fuzzyFilter } from "../utils/fuzzy";
import { formatDuration, isEnoent, prompt } from "@oh-my-pi/pi-utils";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	agentTranscriptStorage,
	MAIN_AGENT_ID,
} from "../registry/agent-registry";
import {
	ensurePersistedRoster,
	hasTreeTranscript,
	registerRootChildTranscript,
	requirePersistedRoster,
	sessionFileBelongsToRoot,
} from "../registry/persisted-agents";
import { IrcBus } from "../irc/bus";
import { executeSend, isSessionIrcEnabled, isSubagentToolSession } from "../irc/messaging";
import { agentMesh } from "../irc/mesh";
import { formatPeerAddress, type MeshPeer, type PeerAddress } from "../irc/mesh-protocol";
import type { AgentKindModelChange, AgentModelChange, AgentSessionHandle } from "../session/agent-session-handle";
import { discoverAgents, getAgent } from "../task/discovery";
import {
	cfgTaskAgentModelOverrides,
	cfgTaskCrossInstance,
	cfgTaskDisabledAgents,
	cfgTaskPeerMessaging,
} from "../task/settings";
import { spawnDenial } from "../task/spawn-policy";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { parseCliThinkingLevel } from "../thinking/levels";
import type { ToolSession } from "../tools";
import { ToolAbortError } from "../tools/tool-errors";
import { persistedVibeChildIds } from "../vibe/lifecycle";
import agentPromptDoc from "../prompts/internal-urls/agent.md" with { type: "text" };
import agentProgressTemplate from "../prompts/tools/agent-url-progress.md" with { type: "text" };
import agentSupersededTemplate from "../prompts/tools/agent-url-superseded.md" with { type: "text" };
import { loadSessionMessagesReadOnly } from "../session/session-loader";
import type { SessionStorage } from "../session/session-storage";
import {
	artifactsDirsFromRegistry,
	callerTranscriptStorage,
	isTranscriptRefInScope,
	transcriptFiles,
} from "./registry-helpers";
import type {
	InternalResource,
	InternalWriteResult,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeHost,
	SchemeSpec,
	UrlCompletion,
	WriteContext,
} from "./types";

/**
 * A `agent://<pid>[/<id>[/<json-path>]]` URL: an agent of the omp instance
 * with that pid. This process's own pid reads as a local address.
 */
interface PidTarget {
	address: PeerAddress;
	/** JSON-path segments after the agent id. */
	segments: string[];
	local: boolean;
}

function pidTarget(url: InternalUrl): PidTarget | undefined {
	const host = url.rawHost || url.hostname;
	if (!/^\d+$/.test(host)) return undefined;
	const [id, ...segments] = url.pathname.split("/").filter(Boolean).map(decodeSegment);
	if (id && /[/\\\0]/.test(id)) throw new Error("Invalid agent ID in PID-qualified URL.");
	const pid = Number(host);
	return { address: { pid, ...(id ? { id } : {}) }, segments, local: pid === process.pid };
}

/**
 * One roster entry per instance: `- agent://<pid> (<status>): <title>`, then
 * what that instance advertises of its cwd, session and last activity.
 */
function peerLines(peers: MeshPeer[], now: number): string {
	return peers
		.map(peer => {
			const head = `- agent://${peer.pid} (${peer.status})${peer.title ? `: ${peer.title}` : ""}`;
			const details: string[] = [];
			if (peer.cwd) details.push(`cwd ${peer.cwd}`);
			if (peer.sessionFile) details.push(`session ${peer.sessionFile}`);
			else if (peer.sessionId) details.push(`session ${peer.sessionId} (not persisted)`);
			if (peer.lastActivity !== undefined) {
				details.push(`last activity ${formatDuration(Math.max(0, now - peer.lastActivity))} ago`);
			}
			return details.length > 0 ? `${head}\n  ${details.join(" · ")}` : head;
		})
		.join("\n");
}

/** {@link MeshPeer} as `agent://peers?json` lists it: a stable shape for external tools. */
function peerJson(peer: MeshPeer) {
	return {
		pid: peer.pid,
		project: peer.project,
		cwd: peer.cwd ?? null,
		sessionId: peer.sessionId ?? null,
		sessionFile: peer.sessionFile,
		status: peer.status,
		lastActivity: peer.lastActivity ?? null,
		title: peer.title ?? null,
		agents: peer.agents,
	};
}

/** {@link peerLines} under one heading per project, `own` first. */
function peersByProject(peers: MeshPeer[], own: string | undefined, now: number): string {
	const groups = [...Map.groupBy(peers, peer => peer.project)];
	groups.sort(([a], [b]) => Number(b === own) - Number(a === own) || a.localeCompare(b));
	return groups
		.map(([project, group]) => `## ${project}${project === own ? " (this project)" : ""}\n${peerLines(group, now)}`)
		.join("\n\n");
}

function crossInstanceEnabled(context?: ResolveContext): boolean {
	const session = context?.session;
	const settings = session?.settings ?? context?.settings;
	if (settings === undefined || !cfgTaskCrossInstance.get(settings)) return false;
	// A subagent with `task.peerMessaging` off gets no peer roster either: it coordinates only through its result.
	return session === undefined || !isSubagentToolSession(session) || cfgTaskPeerMessaging.get(settings);
}

function decodeSegment(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/** What a progress view reads: a live session, else a transcript file. */
interface ProgressSource {
	id: string;
	status: string;
	session: AgentSessionHandle | null;
	sessionFile: string | null;
	/** Another omp instance's agent, which `history://` cannot address. */
	remote?: true;
}

/** How a progress view is framed. */
interface ProgressOptions {
	/** The URL asks for a JSON path, which only a published output has. */
	extraction?: boolean;
	/** The agent published an empty `<id>.md`. */
	publishedEmpty?: boolean;
	/** A main agent: it never publishes an output, so none is still to come. */
	main?: boolean;
	storage?: SessionStorage;
}

/** Where {@link AgentProtocolHandler.resolve} looks up one output id. */
interface OutputTarget {
	outputId: string;
	segments: string[];
	dirs: string[];
	registry?: AgentRegistryApi;
	root?: string;
	storage?: SessionStorage;
	/** Last status published by the peer that owns this subagent. */
	remoteStatus?: string;
	/** Transcript-backed progress source for a peer, including retained agents. */
	remoteProgress?: () => Promise<ProgressSource | undefined>;
}

/** Upper bound on the ids a `Not found` error suggests. */
const MAX_ID_SUGGESTIONS = 5;

/** Result of scanning the caller's artifact dirs for `<id>.md`. */
interface OutputScan {
	foundPath?: string;
	jsonPath?: string;
	anyDirExists: boolean;
	availableIds: Set<string>;
}

/** True when the URL extracts a `/<json-path>` value instead of naming the whole output. */
function hasPathExtraction(url: InternalUrl): boolean {
	return url.pathname !== "" && url.pathname !== "/";
}

/**
 * Walk `segments` into a JSON value: object segments index by key, array
 * segments by numeric index. Returns `undefined` once a segment misses.
 */
function extractJsonPath(data: unknown, segments: string[]): unknown {
	let current: unknown = data;
	for (const segment of segments) {
		if (current === null || typeof current !== "object") return undefined;
		if (Array.isArray(current)) {
			current = /^\d+$/.test(segment) ? current[Number(segment)] : undefined;
			continue;
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

/**
 * Ids a `Not found: <id>` error offers instead. Every `.md` in every
 * registered artifacts dir plus every registered agent is a candidate, which
 * in a long or resumed process is thousands of ids; only the closest few are
 * worth naming.
 */
function notFoundError(outputId: string, candidates: Iterable<string>): Error {
	const unique = [...new Set(candidates)].filter(id => id !== outputId);
	const suggestions = fuzzyFilter(unique, outputId, id => id).slice(0, MAX_ID_SUGGESTIONS);
	const hint = suggestions.length > 0 ? `Did you mean: ${suggestions.join(", ")}` : "List agents with history://";
	return new Error(`Not found: ${outputId}\n${hint}`);
}

/** One accepted `yield` call recovered from an agent's transcript. */
interface YieldSection {
	labels?: string;
	data: string;
}

/** Accepted `yield` results in transcript order; error results and aborts are skipped. */
function yieldSections(messages: readonly AgentMessage[]): YieldSection[] {
	const sections: YieldSection[] = [];
	for (const message of messages) {
		if (message.role !== "toolResult" || message.toolName !== "yield" || message.isError) continue;
		const details = message.details as { data?: unknown; status?: unknown; type?: unknown } | undefined;
		if (details?.status !== "success" || details.data === undefined) continue;
		const labels = Array.isArray(details.type) ? details.type.join(", ") : details.type;
		let data: string;
		try {
			data = JSON.stringify(details.data, null, 2) ?? "null";
		} catch {
			data = String(details.data);
		}
		sections.push({ labels: typeof labels === "string" && labels ? labels : undefined, data });
	}
	return sections;
}

/** Text of the newest assistant message that has any. */
function lastAssistantText(messages: readonly AgentMessage[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant") continue;
		const text = message.content
			.flatMap(block => (block.type === "text" ? [block.text] : []))
			.join("\n")
			.trim();
		if (text) return text;
	}
	return undefined;
}

/**
 * The registered agent a message to `named` means: the id itself when
 * registered (or `all`), the sender's parent for `parent`, else the one agent
 * whose id matches ignoring case. A miss keeps the name as typed so a
 * caller can discover parked refs and try again.
 */
function resolveRecipient(registry: AgentRegistryApi, senderId: string, named: string): string {
	if (named === "all" || registry.get(named)) return named;
	if (named.toLowerCase() === "parent") {
		const parentId = registry.get(senderId)?.parentId;
		if (parentId) return parentId;
	}
	const lower = named.toLowerCase();
	const [match, ...others] = registry.list().filter(ref => ref.kind !== "advisor" && ref.id.toLowerCase() === lower);
	return match && others.length === 0 ? match.id : named;
}

/**
 * Whether the scan of the caller's tree that a subagent no longer runs at startup leaves `ref` as it is. That scan
 * registers the tree's parked transcripts. Of the refs a message or a model control can target, it replaces only a
 * cold parked subagent ref (no live session) that another tree registered; it never replaces a live ref or the main
 * session. It may re-register an advisor ref on a newer transcript, but no message or model control can target an
 * advisor before or after the scan. So a cold parked ref stays only when its transcript lies in the caller's tree
 * and store.
 */
function scanKeeps(session: ToolSession, registry: AgentRegistryApi, senderId: string, ref: AgentRef): boolean {
	if (ref.kind !== "sub" || ref.status !== "parked" || ref.session !== null) return true;
	const sender = registry.get(senderId);
	const callerFile = session.getSessionFile?.() ?? sender?.sessionFile ?? undefined;
	return callerTreeScope(registry, ref, callerFile, sender && agentTranscriptStorage(sender)) !== undefined;
}

/**
 * Whether `named` means the same agent before and after the scan, judged from the registry alone: `all`, a
 * registered id whose ref the scan keeps ({@link scanKeeps}), and a spawn of that id that has not started yet (an id
 * the scan must not claim before the spawn does). A match that ignores case and `parent` can need one look at the
 * store ({@link resolvesByCaseWithoutDiscovery}). Anything else can mean a parked agent only the scan registers or
 * restores to this tree: a miss, and a cold parked ref another tree may have registered.
 */
function resolvesWithoutDiscovery(
	session: ToolSession,
	registry: AgentRegistryApi,
	senderId: string,
	named: string,
): boolean {
	if (named === "all") return true;
	const ref = registry.get(named);
	if (ref) return scanKeeps(session, registry, senderId, ref);
	const job = session.asyncJobManager?.getJob(named);
	return job?.agentId === named && job.status === "running";
}

/**
 * Whether `named`, which no registered ref holds exactly, means the same agent before and after the scan: the
 * sender's parent for `parent`, or else the one agent whose id matches it ignoring case, when the scan keeps that
 * ref ({@link scanKeeps}) and the caller's tree holds no transcript of exactly that name. That transcript is the only
 * one the scan would register under the name, and its exact id would then win. So the main session, a live agent,
 * or the live parent takes a message or a model control after one look at one folder or key, where the scan reads
 * the first records of every transcript of the tree. A stored transcript of another letter case that the registry
 * does not hold would make the name mean two agents after the scan; the output manager never names an agent so beside
 * another, so this does not look for one.
 */
async function resolvesByCaseWithoutDiscovery(
	session: ToolSession,
	registry: AgentRegistryApi,
	senderId: string,
	named: string,
): Promise<boolean> {
	const to = resolveRecipient(registry, senderId, named);
	const ref = to === named ? undefined : registry.get(to);
	if (!ref || !scanKeeps(session, registry, senderId, ref)) return false;
	const sender = registry.get(senderId);
	const callerFile = session.getSessionFile?.() ?? sender?.sessionFile;
	return (await hasTreeTranscript(registry, callerFile, named, sender && agentTranscriptStorage(sender))) === false;
}

/**
 * Scans the caller's tree for parked transcripts, once per root (later calls reuse the scan). A sender without
 * its own transcript scans the tree its startup used: the main session's, when its storage matches the sender's.
 */
async function discoverParkedPeers(session: ToolSession, registry: AgentRegistryApi, senderId: string): Promise<void> {
	const sender = registry.get(senderId);
	await ensurePersistedRoster(
		registry,
		session.getSessionFile?.() ?? sender?.sessionFile,
		sender && agentTranscriptStorage(sender),
	);
}

/**
 * Finds the parked agent a message names without the scan of the whole tree ({@link discoverParkedPeers}): the
 * root's direct child of exactly that name, registered from its own first records. The scan leaves out the Vibe
 * children the root's spawn records name: the root session gives them from its own records, and a helper takes them
 * from the root's live session on this thread, as the scan does (`registerRootChildTranscript`). Whether `named` is
 * now registered as that agent; false for any other caller, or to leave the name to the scan.
 */
async function findParkedRootChild(
	session: ToolSession,
	registry: AgentRegistryApi,
	senderId: string,
	named: string,
): Promise<boolean> {
	const callerFile = session.getSessionFile?.();
	const helper = isSubagentToolSession(session);
	const sessionManager = helper ? undefined : session.sessionManager;
	if (!callerFile || (!helper && !sessionManager)) return false;
	const sender = registry.get(senderId);
	const id = await registerRootChildTranscript(
		registry,
		callerFile,
		named,
		sender && agentTranscriptStorage(sender),
		root =>
			root === callerFile && sessionManager
				? persistedVibeChildIds(sessionManager.getEntriesView?.() ?? sessionManager.getEntries())
				: undefined,
	);
	return id === named;
}

/** Find the live caller or one of its own direct children; a reused id never grants ownership. */
function controlTarget(
	session: ToolSession,
	registry: AgentRegistryApi,
	senderId: string,
	targetId: string,
): AgentSessionHandle {
	const caller = session.getAgentSession?.();
	const sender = registry.get(senderId);
	if (!caller || sender?.session !== caller || session.isDisposed?.()) {
		throw new Error("Agent model controls require a live, registered tool session.");
	}
	const ref = targetId === senderId ? sender : registry.get(targetId);
	if (!ref || ref.kind === "advisor" || !ref.session) {
		throw new Error(`Agent ${targetId} does not have a live session.`);
	}
	if (ref.session === caller) return caller;
	const callerFile = session.getSessionFile();
	const targetFile = ref.sessionFile;
	// Restored refs have no runtime spawner identity; their transcript must belong to this parent.
	const inParentTranscript = callerFile && targetFile && sessionFileBelongsToRoot(targetFile, callerFile);
	const owned =
		ref.parentId === senderId &&
		(ref.parentSessionKey === undefined
			? inParentTranscript
			: ref.parentSessionKey === caller.instanceKey && (!callerFile || !targetFile || inParentTranscript));
	if (!owned) throw new Error("Agent model controls can change only yourself or a direct child you spawned.");
	return ref.session;
}

async function resolveModelChange(session: ToolSession, selector: string): Promise<AgentKindModelChange> {
	const { base: kind, level } = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
	await session.settings.reloadFromDisk();
	const denial = spawnDenial(session, kind);
	if (denial) throw new Error(denial);
	if (cfgTaskDisabledAgents.get(session.settings).includes(kind)) {
		throw new Error(`Agent kind "${kind}" is disabled in settings.`);
	}
	const { agents } = await discoverAgents(session.cwd, undefined, session.effectiveExtensionRoots?.());
	const agent = getAgent(agents, kind) ?? session.getSessionAgents?.().find(candidate => candidate.name === kind);
	if (!agent) {
		throw new Error(`Unknown agent kind "${kind}". Use a permitted task agent kind, optionally with :effort.`);
	}
	const overrides = cfgTaskAgentModelOverrides.get(session.settings);
	const patterns = resolveAgentModelPatterns({
		settings: session.settings,
		settingsOverride: Object.hasOwn(overrides, kind) ? overrides[kind] : undefined,
		agentModel: agent.model,
		activeModelPattern: session.getActiveModelString?.(),
		fallbackModelPattern: session.getModelString?.(),
	});
	return { patterns, kind, thinkingLevel: level, defaultThinkingLevel: agent.thinkingLevel };
}

/** Largest output still read whole to tell a whitespace-only one from content. */
const BLANK_PROBE_BYTES = 4096;

/** Whether the published output at `file` has no content (empty or whitespace only). */
async function isBlankFile(file: string): Promise<boolean> {
	const blob = Bun.file(file);
	if (blob.size > BLANK_PROBE_BYTES) return false;
	return !(await blob.text()).trim();
}

/** Whether `<id>`'s published output predates the run the agent has open now. */
function isSuperseded(registry: AgentRegistryApi, outputId: string): boolean {
	const ref = registry.get(outputId);
	return ref !== undefined && ref.kind !== "advisor" && registry.isRunning(ref);
}

/**
 * Longest an `agent://<id>` locate, resolve or message waits for its recipient to resolve before it
 * reports that it did not; `read` runs one locate and one resolve. A lookup waits on the session
 * store for the climb to the caller's root transcript (one look per level) and for the roster scan
 * of that root, which a first lookup of a tree starts and later ones join. A store that answers does
 * both in far less. A lookup past it waits on a store that does not answer, or on a cold roster scan
 * of a large tree.
 */
const AGENT_READ_DEADLINE_MS = 60_000;

/** What a bounded `agent://<id>` lookup reports when the call aborts or the deadline passes, for each caller. */
const AGENT_LOOKUP_FAILURES = {
	read: {
		aborted: (id: string) => `Read of agent://${id} aborted before it resolved.`,
		unresolved: (reason: string) => `${reason} Read it again later.`,
	},
	message: {
		aborted: (id: string) => `Message to agent://${id} not sent: the call was aborted before the recipient resolved.`,
		unresolved: (reason: string, id: string) =>
			`Message to agent://${id} not sent: ${reason} Nothing was delivered; send it again later.`,
	},
	control: {
		aborted: (id: string) => `Change to agent://${id} not applied: the call was aborted before the agent resolved.`,
		unresolved: (reason: string, id: string) =>
			`Change to agent://${id} not applied: ${reason} Nothing was changed; try again later.`,
	},
} as const;

/**
 * Runs one `agent://<id>` lookup, `work`, until it settles, the caller's `signal` aborts, or
 * {@link AGENT_READ_DEADLINE_MS} passes. `work` gets a signal that aborts once the caller stops
 * waiting, so a lookup the store releases later stops at its next step instead of listing
 * directories and asking the store again for a read nobody waits for. A message's or a model
 * control's error says that nothing was sent or changed.
 */
async function boundedAgentRead<T>(
	id: string,
	signal: AbortSignal | undefined,
	work: (stop: AbortSignal) => Promise<T>,
	kind: keyof typeof AGENT_LOOKUP_FAILURES = "read",
): Promise<T> {
	const failures = AGENT_LOOKUP_FAILURES[kind];
	const aborted = () => new ToolAbortError(failures.aborted(id), { cause: signal?.reason });
	if (signal?.aborted) throw aborted();
	const { promise: stopped, reject } = Promise.withResolvers<never>();
	const onAbort = () => reject(aborted());
	signal?.addEventListener("abort", onAbort, { once: true });
	const reason = `agent://${id} did not resolve within ${formatDuration(AGENT_READ_DEADLINE_MS)}: the session store or the agent roster did not answer in time.`;
	const timer = setTimeout(() => reject(new Error(failures.unresolved(reason, id))), AGENT_READ_DEADLINE_MS);
	const stop = new AbortController();
	try {
		return await Promise.race([work(stop.signal), stopped]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		stop.abort();
	}
}

/**
 * Where to look for `ref`'s output when it is a subagent in the caller's own session tree: the
 * dir of its transcript, where its `<id>.md` is written beside `<id>.jsonl`, and the transcript
 * of the tree it was judged in. The tree is judged from session files this process holds, never
 * from the store: the ref's lies below the caller's, or both lie in the main agent's tree. The ref,
 * and the main agent where the second test asks it, keep their transcripts in the caller's backend
 * `storage`. Such a ref is the agent the caller names, so this dir alone says whether it published.
 * Undefined for any other ref: an advisor or main ref, one without a transcript, one in another
 * backend, or one of another tree, which the roster lookup resolves.
 */
function callerTreeScope(
	registry: AgentRegistryApi,
	ref: AgentRef | undefined,
	callerSessionFile: string | undefined,
	storage: SessionStorage | undefined,
): { dir: string; tree: string } | undefined {
	if (ref?.kind !== "sub" || !ref.sessionFile || !callerSessionFile?.endsWith(".jsonl")) return undefined;
	if (agentTranscriptStorage(ref) !== storage) return undefined;
	const refFile = ref.sessionFile;
	// A store that keeps keys as given can spell a transcript's key with `./` or `..`; `<id>.md` is
	// written at the normalized path.
	const dir = path.dirname(path.resolve(refFile));
	if (sessionFileBelongsToRoot(refFile, callerSessionFile)) return { dir, tree: callerSessionFile };
	// Asked only now: on a worker thread, a registry lookup blocks until the main thread answers.
	const main = registry.get(MAIN_AGENT_ID);
	const mainFile = main && agentTranscriptStorage(main) === storage ? main.sessionFile : undefined;
	if (!mainFile?.endsWith(".jsonl")) return undefined;
	const inMainTree =
		sessionFileBelongsToRoot(callerSessionFile, mainFile) && sessionFileBelongsToRoot(refFile, mainFile);
	return inMainTree ? { dir, tree: mainFile } : undefined;
}

/**
 * Handler for agent:// URLs.
 *
 * Resolves output IDs like "reviewer_0" to their artifact files,
 * with optional JSON extraction.
 */
export class AgentProtocolHandler implements ProtocolHandler {
	readonly scheme = "agent";
	readonly spec: SchemeSpec = {
		backing: "file",
		selectors: "lines",
		immutable: true,
		linkable: true,
		write: { via: "handler", payload: "verbatim", scope: "coordination", tier: () => "read" },
	};

	promptDoc(host: SchemeHost): string {
		return prompt
			.render(agentPromptDoc, {
				subagent: host.subagent,
				crossInstanceAgents: host.crossInstanceAgents,
				messaging: host.agentMessaging !== false,
			})
			.trim();
	}

	/**
	 * The `<id>.md` output file. JSON-path URLs (`/<json-path>`) render a value
	 * rather than the file, so they locate to null, as do missing ids. So does an
	 * output superseded by a running turn, or an empty one: a located file is
	 * read directly by `read`, which would skip what {@link resolve} adds (the
	 * previous-run banner, the status of a run that published nothing).
	 */
	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		const outputId = url.rawHost || url.hostname;
		if (!outputId) throw new Error("agent:// URL requires an output ID: agent://<id>");
		if (outputId === "all" || hasPathExtraction(url)) return null;
		if (crossInstanceEnabled(context) && (outputId === "peers" || /^\d+$/.test(outputId))) return null;
		return boundedAgentRead(outputId, context?.signal, async stop => {
			const registry = context?.agentRegistry ?? AgentRegistry.global();
			const { dirs, root, storage } = await this.#outputScope(context, outputId, registry, stop);
			const ref = registry.get(outputId);
			if (ref && isTranscriptRefInScope(ref, root, storage) && isSuperseded(registry, outputId)) return null;
			if (dirs.length === 0) return null;
			const foundPath = (await this.#findOutput(dirs, outputId)).foundPath;
			return foundPath && !(await isBlankFile(foundPath)) ? foundPath : null;
		});
	}

	async write(url: InternalUrl, content: string, context?: WriteContext): Promise<InternalWriteResult> {
		const session = context?.session;
		if (!session) throw new Error("agent:// messaging requires a tool session");
		const registry = session.agentRegistry;
		const senderId = session.getAgentId?.();
		if (!registry || !senderId || session.enableIrc === false) {
			throw new Error("Peer messaging is unavailable in this session.");
		}
		const pid = cfgTaskCrossInstance.get(session.settings) ? pidTarget(url) : undefined;
		const named = pid
			? pid.local
				? (pid.address.id ?? MAIN_AGENT_ID)
				: formatPeerAddress(pid.address)
			: url.rawHost || url.hostname;
		if (!named) throw new Error("agent:// URL requires a recipient: agent://<id>");
		const segments = pid?.segments ?? url.pathname.split("/").filter(Boolean).map(decodeSegment);
		const [field] = segments;
		const remote = pid !== undefined && !pid.local;
		if (segments.length === 1 && (field === "model" || field === "effort")) {
			if (remote || named === "all" || named === "peers" || url.search) {
				throw new Error("Agent model controls require a local agent id and no query parameters.");
			}
			if (session.getPlanModeState?.()?.enabled) {
				throw new Error("Agent model controls are unavailable in plan mode.");
			}
			if (!resolvesWithoutDiscovery(session, registry, senderId, named)) {
				await boundedAgentRead(
					named,
					context?.signal,
					async () => {
						if (await resolvesByCaseWithoutDiscovery(session, registry, senderId, named)) return;
						await discoverParkedPeers(session, registry, senderId);
					},
					"control",
				);
			}
			const to = resolveRecipient(registry, senderId, named);
			const target = controlTarget(session, registry, senderId, to);
			const value = content.trim();
			if (!value) throw new Error(`agent:// writes to /${field} require a non-empty value.`);
			let change: AgentModelChange;
			if (field === "model") {
				change = await resolveModelChange(session, value);
				if (controlTarget(session, registry, senderId, to) !== target) {
					throw new Error(`Agent ${to} changed sessions before the write could be applied.`);
				}
			} else {
				const effort = parseCliThinkingLevel(value);
				if (!effort) throw new Error(`Unknown effort "${value}". Use ${CLI_THINKING_LEVELS.join(", ")}.`);
				change = { effort };
			}
			context?.signal?.throwIfAborted();
			const { model, effort } = await target.applyAgentModelChange(change);
			return { content: [{ type: "text", text: `${to}: ${model} (effort: ${effort ?? "default"}).` }] };
		}
		if (!isSessionIrcEnabled(session)) {
			throw new Error("Peer messaging is unavailable in this session.");
		}
		if (pid ? segments.length > 0 : hasPathExtraction(url)) {
			throw new Error("agent:// message target cannot have a JSON-path suffix.");
		}
		let to = remote ? named : resolveRecipient(registry, senderId, named);
		const progress = url.searchParams.has("progress");
		const progressBroadcast = "agent://all broadcasts cannot be ?progress updates.";
		// Literal `all` is a broadcast whatever the scan finds.
		if (progress && named === "all") throw new Error(progressBroadcast);
		if (!content.trim()) throw new Error("agent:// messages require non-empty content.");
		if (!remote && !resolvesWithoutDiscovery(session, registry, senderId, named)) {
			// A subagent starts without scanning its tree's persisted transcripts: find the name here, before a name
			// the scan could resolve differently counts. The live agent a name means ignoring case, and the root's own
			// child of that name, need one look or that one transcript; the scan of the whole tree reads every
			// transcript's first records, which in a large tree takes minutes. A message waits for any of them as long
			// as a read does.
			await boundedAgentRead(
				named,
				context?.signal,
				async () => {
					if (await resolvesByCaseWithoutDiscovery(session, registry, senderId, named)) return;
					if (await findParkedRootChild(session, registry, senderId, named)) return;
					await discoverParkedPeers(session, registry, senderId);
				},
				"message",
			);
			to = resolveRecipient(registry, senderId, named);
		}
		// Any other name is a broadcast only if it means `all` once the scan has run: before it, another tree's
		// parked `all` can match a name the scan resolves to an exact recipient of this tree.
		if (progress && to === "all") throw new Error(progressBroadcast);
		// A spawn waiting for a slot (or still opening its session) has a job but
		// no live session yet: hold the message for its run to take on start. An
		// agent run elsewhere never gets one; its bus receiver takes the message.
		const recipient = registry.get(to);
		const startingJob =
			recipient?.session || (recipient && recipient.status !== "running") || IrcBus.global().hasReceiver(to)
				? undefined
				: session.asyncJobManager?.getJob(to);
		if (startingJob?.agentId === to && startingJob.status === "running") {
			IrcBus.global().park({ from: senderId, to, body: content, ...(progress ? { progress: true } : {}) });
			return {
				content: [{ type: "text", text: `Queued for ${to} (not started yet; delivered when it starts).` }],
				details: { message: { op: "send", from: senderId, to } },
			};
		}
		// The recipient is found: a registered ref delivers, and a parked one revives from its ref.
		const result = await executeSend({ registry, senderId }, { to, message: content, progress, remote });
		const toLabel = remote ? agentMesh()?.label(pid.address) : undefined;
		const message = result.details;
		return {
			content: [
				{
					type: "text",
					text: result.content.find(item => item.type === "text")?.text ?? "Message delivery failed.",
				},
			],
			details: { message: message && toLabel ? { ...message, toLabel } : message },
			isError: result.isError,
		};
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const outputId = url.rawHost || url.hostname;
		if (outputId === "all") throw new Error("agent://all is write-only; use it to broadcast a message.");
		if (!outputId) {
			throw new Error("agent:// URL requires an output ID: agent://<id>");
		}
		const crossInstance = crossInstanceEnabled(context);
		if (crossInstance && outputId === "peers") return this.#resolvePeers(url);
		const registry = context?.agentRegistry ?? AgentRegistry.global();
		const pid = crossInstance ? pidTarget(url) : undefined;
		if (pid && !pid.local) return this.#resolvePeer(url, pid);
		const id = pid ? (pid.address.id ?? MAIN_AGENT_ID) : outputId;
		return boundedAgentRead(outputId, context?.signal, async stop =>
			this.#resolveOutput(url, {
				outputId: id,
				segments: pid ? pid.segments : url.pathname.split("/").filter(Boolean).map(decodeSegment),
				...(await this.#outputScope(context, id, registry, stop)),
				registry,
			}),
		);
	}

	/**
	 * Roster of the other omp instances: this project's, or every project's with
	 * `?all`. `?json` lists them as a JSON array of {@link peerJson} instead.
	 */
	#resolvePeers(url: InternalUrl): InternalResource {
		const mesh = agentMesh();
		const all = url.searchParams.has("all");
		const peers = mesh?.peers({ allProjects: all }) ?? [];
		if (url.searchParams.has("json")) {
			const content = `${JSON.stringify(peers.map(peerJson), null, 2)}\n`;
			return {
				url: url.href,
				content,
				contentType: "application/json",
				size: Buffer.byteLength(content, "utf-8"),
				notes: [`This instance: ${process.pid}`],
				shape: "value",
			};
		}
		const allHint = "agent://peers?all lists every project's.";
		let content: string;
		if (peers.length === 0) {
			content = all ? "No other omp instances.\n" : `No other omp instances in this project; ${allHint}\n`;
		} else {
			const now = Date.now();
			const list = all ? peersByProject(peers, mesh?.project, now) : peerLines(peers, now);
			content = `${list}\n\nRead agent://<pid>/<id> for a subagent's output; write agent://<pid> to message its main agent; agent://peers?json lists the same as JSON.${all ? "" : ` ${allHint}`}\n`;
		}
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [`This instance: ${process.pid}`],
			shape: "document",
		};
	}

	/** An agent of another omp instance, read from that instance's session files. */
	async #resolvePeer(url: InternalUrl, target: PidTarget): Promise<InternalResource> {
		const { pid, id } = target.address;
		const peer = agentMesh()?.peer(pid);
		if (!peer) throw new Error(`No live omp instance with pid ${pid}. List them with agent://peers?all`);
		const sessionFile = peer.sessionFile;
		if (!sessionFile) throw new Error(`Instance ${pid} has no session file; its agents cannot be read.`);
		if (!id) {
			if (target.segments.length > 0) throw new Error(`agent://${pid} is a main agent; it has no JSON output.`);
			return this.#resolveProgress(
				url,
				{ id: String(pid), status: peer.status, session: null, sessionFile, remote: true },
				{ main: true },
			);
		}
		const dir = sessionFile.slice(0, -".jsonl".length);
		const agent = peer.agents.find(agent => agent.id === id);
		const transcript =
			agent && sessionFileBelongsToRoot(agent.sessionFile, sessionFile)
				? agent.sessionFile
				: path.join(dir, `${id}.jsonl`);
		return this.#resolveOutput(url, {
			outputId: id,
			segments: target.segments,
			dirs: [dir],
			remoteStatus: agent?.status,
			remoteProgress: async () => {
				const exists = await Bun.file(transcript).exists();
				if (!exists && !agent) return undefined;
				return {
					id: formatPeerAddress(target.address),
					status: agent?.status ?? "not registered",
					session: null,
					sessionFile: exists ? transcript : null,
					remote: true,
				};
			},
		});
	}

	async #resolveOutput(url: InternalUrl, target: OutputTarget): Promise<InternalResource> {
		const { outputId, dirs, registry } = target;
		const extraction = target.segments.length > 0;
		const scan = dirs.length > 0 ? await this.#findOutput(dirs, outputId) : undefined;
		const { root, storage } = target;
		const candidate = registry?.get(outputId);
		const ref =
			candidate && candidate.kind !== "advisor" && isTranscriptRefInScope(candidate, root, storage)
				? candidate
				: undefined;
		const progressSource = async (): Promise<ProgressSource | undefined> => {
			if (ref) return ref;
			if (!storage) return target.remoteProgress?.();
			const sessionFile = (await transcriptFiles(root, storage)).get(outputId);
			return sessionFile ? { id: outputId, status: "not registered", session: null, sessionFile } : undefined;
		};
		if (!scan?.foundPath) {
			// No published output yet. A registered agent (running, idle after a
			// non-terminal yield, or parked before publishing) is the same
			// registry `write agent://<id>` delivers to: answer with its progress.
			const progress = await progressSource();
			if (progress) return this.#resolveProgress(url, progress, { extraction, main: ref?.kind === "main", storage });
			if (!scan) throw new Error("No session - agent outputs unavailable");
			if (!scan.anyDirExists) throw new Error("No artifacts directory found");
			const registered =
				registry
					?.list()
					.filter(candidate => candidate.kind !== "advisor" && isTranscriptRefInScope(candidate, root, storage))
					.map(candidate => candidate.id) ?? [];
			throw notFoundError(outputId, [...scan.availableIds, ...registered]);
		}

		const decodedSegments = target.segments;

		const rawContent = await Bun.file(scan.foundPath).text();
		// A run that failed or was cancelled can publish an empty output; a blank
		// read would pass for success, so show what the agent did instead.
		if (!extraction && !rawContent.trim()) {
			const progress = await progressSource();
			if (progress) return this.#resolveProgress(url, progress, { publishedEmpty: true, storage });
		}
		const notes: string[] = target.remoteStatus === undefined ? [] : [`Status: ${target.remoteStatus}`];
		// `history://` reads this instance's agents only; a peer's id there names another agent or none.
		const transcript = !target.remoteProgress;
		let content = rawContent.trim()
			? rawContent
			: `${outputId} published an empty output.${transcript ? ` Transcript: history://${outputId}` : ""}\n`;
		// A published file belongs to a finished run. If the agent is streaming
		// again (follow-up or IRC wake), the file is the previous run's result;
		// unmarked, a reader takes it as the current state.
		if (!extraction && (registry ? ref && isSuperseded(registry, outputId) : target.remoteStatus === "running")) {
			const publishedAt = (await fs.stat(scan.foundPath)).mtimeMs;
			content = `${prompt.render(agentSupersededTemplate, {
				id: outputId,
				age: formatDuration(Math.max(0, Date.now() - publishedAt)),
				transcript,
			})}${rawContent}`;
			notes.push(`Superseded: ${outputId} is running a newer turn`);
		}
		let contentType: InternalResource["contentType"] = "text/markdown";

		let extractedFrom = scan.foundPath;
		const shape: InternalResource["shape"] = extraction ? "value" : "document";
		let absent: true | undefined;
		if (extraction) {
			let jsonValue: unknown;
			let parsed = false;
			if (scan.jsonPath) {
				try {
					jsonValue = JSON.parse(await Bun.file(scan.jsonPath).text());
					extractedFrom = scan.jsonPath;
					parsed = true;
				} catch {
					// Corrupt or partially written sidecar: fall back to <id>.md.
				}
			}
			if (!parsed) {
				try {
					jsonValue = JSON.parse(rawContent);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					throw new Error(`Output ${outputId} is not valid JSON: ${message}`);
				}
			}

			const extracted = extractJsonPath(jsonValue, decodedSegments);
			if (extracted === undefined) absent = true;
			if (typeof extracted === "string") {
				// A string field (e.g. a scout's markdown `report`) reads as prose,
				// not as a JSON-escaped single line.
				content = extracted;
			} else {
				try {
					content = JSON.stringify(extracted, null, 2) ?? "null";
				} catch {
					content = String(extracted);
				}
				contentType = "application/json";
			}
			notes.push(`Extracted: /${decodedSegments.join("/")}`);
			if (parsed) notes.push(`Source: ${path.basename(extractedFrom!)}`);
			if (absent) notes.push("JSON path not found");
		}

		return {
			url: url.href,
			content,
			contentType,
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: extractedFrom,
			notes,
			shape,
			...(absent ? { absent } : {}),
		};
	}

	/**
	 * Progress view of a registered agent that has not published `<id>.md`:
	 * its status, every accepted `yield` (non-terminal sections included), and
	 * its latest assistant text. Reads the live session's messages, else the
	 * retained session file. JSON-path extraction needs the published output.
	 */
	async #resolveProgress(
		url: InternalUrl,
		ref: ProgressSource,
		options: ProgressOptions = {},
	): Promise<InternalResource> {
		const { extraction, publishedEmpty = false, main = false } = options;
		if (extraction) {
			throw new Error(
				main
					? `${ref.id} is a main agent; it publishes no output. Read agent://${ref.id} for its progress.`
					: `Output ${ref.id} is not published yet (status: ${ref.status}); read agent://${ref.id} for its progress.`,
			);
		}
		let messages: readonly AgentMessage[] = [];
		let source = "no transcript";
		if (ref.session) {
			messages = ref.session.messages;
			source = "live session";
		} else if (ref.sessionFile) {
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, options.storage);
			source = "session file (read-only)";
		}
		const sections = yieldSections(messages);
		const lastText = lastAssistantText(messages);
		const content = `${prompt.render(agentProgressTemplate, {
			id: ref.id,
			status: ref.status,
			sections,
			lastText,
			empty: sections.length === 0 && !lastText,
			main,
			publishedEmpty,
			transcript: !ref.remote,
		})}\n`;
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [`${publishedEmpty ? "Empty" : "No"} published output; progress from ${source} (${ref.status})`],
			shape: "document",
		};
	}

	/**
	 * Artifact dirs to scan for the caller's outputs, in priority order.
	 *
	 * The caller root's canonical artifact directory (its session file minus
	 * the `.jsonl` suffix) is scanned FIRST, ahead of every process-global
	 * registry dir. The roster ref the refresh installs for the caller's
	 * parked id contributes only its nested child dir, not the root dir that
	 * actually holds `<id>.md` — and with two coexisting roots the global
	 * `Main` ref can belong to the other root, whose dir would otherwise win
	 * the first-hit id map for a shared id. No caller session file: keep the
	 * pre-existing global scan untouched.
	 *
	 * A subagent `id` that `refs` holds in the caller's own tree is looked for in
	 * its own output dir alone ({@link callerTreeScope}), with nothing asked of
	 * the store. Once `stop` aborts, a roster lookup the store answers late lists
	 * nothing: the read that asked for it stopped waiting.
	 */
	async #outputScope(
		context: ResolveContext | undefined,
		id: string,
		refs: AgentRegistryApi,
		stop: AbortSignal,
	): Promise<Pick<OutputTarget, "dirs" | "root" | "storage">> {
		const storage = callerTranscriptStorage(context);
		const callerTree = callerTreeScope(refs, refs.get(id), context?.sessionFile, storage);
		if (callerTree) return { dirs: [callerTree.dir], root: callerTree.tree, storage };
		const registry = (storage && context?.agentRegistry) || AgentRegistry.global();
		const root = context?.sessionFile
			? await requirePersistedRoster(registry, context.sessionFile, storage)
			: undefined;
		stop.throwIfAborted();
		const preferredDir = root?.slice(0, -6);
		if (!storage || !preferredDir) return { dirs: artifactsDirsFromRegistry({ preferredDir }), root, storage };
		const dirs = new Set([preferredDir]);
		for (const ref of registry.list()) {
			if (ref.kind === "sub" && ref.sessionFile && isTranscriptRefInScope(ref, root, storage)) {
				dirs.add(path.dirname(ref.sessionFile));
			}
		}
		return { dirs: [...dirs], root, storage };
	}

	/**
	 * Scan every registered artifacts dir (in priority order) for `<id>.md`.
	 * Returns the resolved path and its same-dir `.json` sidecar, plus the set
	 * of available ids gathered from the scanned dirs for the not-found message.
	 *
	 * There is a dir for each registered agent, thousands in a large session
	 * tree, and most do not exist. {@link listOutputDirs} lists them, and the
	 * scan stops at the first dir with `<id>.md`: no later dir takes
	 * precedence over it, and `availableIds` is read only when no dir has it.
	 */
	async #findOutput(dirs: string[], id: string): Promise<OutputScan> {
		const byId = new Map<string, string>();
		const jsonById = new Map<string, string>();
		const anyDirExists = await listOutputDirs(dirs, (dir, files) => {
			for (const f of files) {
				if (f.endsWith(".json")) {
					const jsonId = f.slice(0, -5);
					if (!jsonById.has(jsonId)) jsonById.set(jsonId, path.join(dir, f));
					continue;
				}
				if (!f.endsWith(".md")) continue;
				const fileId = f.slice(0, -3);
				if (!byId.has(fileId)) byId.set(fileId, path.join(dir, f));
			}
			return byId.has(id);
		});
		const availableIds = new Set(byId.keys());
		const foundPath = byId.get(id);
		if (!foundPath) return { anyDirExists, availableIds };
		// Pair the sidecar with the SAME dir as the matched `<id>.md`: two
		// coexisting roots can both hold `Worker`, and a first-hit sidecar
		// from the other root would answer with a foreign agent's payload
		// (see the `preferredDir` comment above and caller-root-ab.test.ts).
		const sidecar = jsonById.get(id);
		const jsonPath = sidecar && path.dirname(sidecar) === path.dirname(foundPath) ? sidecar : undefined;
		return { foundPath, jsonPath, anyDirExists, availableIds };
	}

	/** Ids with a published output, listed as {@link #findOutput} lists them. */
	async complete(): Promise<UrlCompletion[]> {
		const ids = new Set<string>();
		await listOutputDirs(artifactsDirsFromRegistry(), (_dir, files) => {
			for (const f of files) {
				if (f.endsWith(".md")) ids.add(f.slice(0, -3));
			}
			return false;
		});
		return [...ids].sort().map(value => ({ value }));
	}
}

/** Listings an `agent://` lookup or completion keeps in flight ahead of the one it reads. */
const OUTPUT_DIR_LISTINGS_AHEAD = 64;

/**
 * Lists `dirs` and hands each listing to `visit` in the order of `dirs`, skipping a dir that does not exist; stops
 * once `visit` returns true. Resolves whether any dir it read exists; a listing fault other than a missing dir
 * rejects. Up to {@link OUTPUT_DIR_LISTINGS_AHEAD} listings run at once: awaited one after another, each waited for a
 * turn of the event loop, which in a busy process with thousands of agents took minutes. The listings stay off the
 * loop, so a slow directory does not hold it.
 */
async function listOutputDirs(dirs: string[], visit: (dir: string, files: string[]) => boolean): Promise<boolean> {
	const listings: (Promise<string[] | undefined> | undefined)[] = [];
	let started = 0;
	const startListing = () => {
		const listing = fs.readdir(dirs[started]!).catch((err: unknown) => {
			if (isEnoent(err)) return undefined;
			throw err;
		});
		// A listing started ahead and never read, once the walk stops, must not reject unhandled.
		listing.catch(() => {});
		listings[started++] = listing;
	};
	let anyDirExists = false;
	for (let index = 0; index < dirs.length; index++) {
		while (started < dirs.length && started <= index + OUTPUT_DIR_LISTINGS_AHEAD) startListing();
		const files = await listings[index];
		listings[index] = undefined;
		if (!files) continue;
		anyDirExists = true;
		if (visit(dirs[index]!, files)) break;
	}
	return anyDirExists;
}
