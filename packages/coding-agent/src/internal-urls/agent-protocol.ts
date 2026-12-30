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
import { readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resolveAgentModelPatterns } from "../config/model-resolver";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../config/model-selector";
import { fuzzyFilter } from "../utils/fuzzy";
import { formatDuration, isEnoent, prompt } from "@oh-my-pi/pi-utils";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import {
	indexedRosterCurrent,
	lookOnceMore,
	type RosterLookupScope,
	resolveRosterRoot,
	sessionFileBelongsToRoot,
	settledRosterRevision,
} from "../registry/persisted-agents";
import { resolveLocalIrcRecipient } from "../irc/bus";
import { enqueueSend, executeSend, isSessionIrcEnabled, isSubagentToolSession } from "../irc/messaging";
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
import agentPromptDoc from "../prompts/internal-urls/agent.md" with { type: "text" };
import agentProgressTemplate from "../prompts/tools/agent-url-progress.md" with { type: "text" };
import agentSupersededTemplate from "../prompts/tools/agent-url-superseded.md" with { type: "text" };
import { loadSessionMessagesReadOnly } from "../session/session-loader";
<<<<<<< HEAD
import type { SessionStorage } from "../session/session-storage";
import {
	artifactsDirsFromRegistry,
	callerTranscriptStorage,
	isTranscriptRefInScope,
	transcriptFiles,
} from "./registry-helpers";
||||||| 571236a1085b
import { artifactsDirsFromRegistry } from "./registry-helpers";
=======
import { defaultSessionStorage, type SessionStorage, sessionTreeStorage } from "../session/session-storage";
import { artifactsDirsFromRegistry } from "./registry-helpers";
>>>>>>> 0937feb22ad2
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
<<<<<<< HEAD
||||||| 571236a1085b
=======
	/** Storage holding the caller's transcript tree. */
>>>>>>> 0937feb22ad2
	storage?: SessionStorage;
}

/** Where {@link AgentProtocolHandler.resolve} looks up one output id. */
interface OutputTarget {
	outputId: string;
	segments: string[];
	/** The scan of the output dirs for `<id>.md`; `undefined` with no dir to scan. */
	scan: OutputScan | undefined;
	registry?: AgentRegistryApi;
<<<<<<< HEAD
	root?: string;
||||||| 571236a1085b
=======
>>>>>>> 0937feb22ad2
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
<<<<<<< HEAD
		const { dirs, root, storage } = await this.#outputScope(context);
		const registry = context?.agentRegistry ?? AgentRegistry.global();
		const ref = registry.get(outputId);
		if (ref && isTranscriptRefInScope(ref, root, storage) && isSuperseded(registry, outputId)) return null;
		if (dirs.length === 0) return null;
		const foundPath = (await this.#findOutput(dirs, outputId)).foundPath;
||||||| 571236a1085b
		if (isSuperseded(context?.agentRegistry ?? AgentRegistry.global(), outputId)) return null;
		const dirs = await this.#outputDirs(context);
		if (dirs.length === 0) return null;
		const foundPath = (await this.#findOutput(dirs, outputId)).foundPath;
=======
		if (isSuperseded(context?.agentRegistry ?? AgentRegistry.global(), outputId)) return null;
		const foundPath = (await this.#scanFor(context, outputId))?.foundPath;
>>>>>>> 0937feb22ad2
		return foundPath && !(await isBlankFile(foundPath)) ? foundPath : null;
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
			const to = resolveLocalIrcRecipient(registry, senderId, named);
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
		const to = remote ? named : resolveLocalIrcRecipient(registry, senderId, named);
		const progress = url.searchParams.has("progress");
		if (progress && to === "all") throw new Error("agent://all broadcasts cannot be ?progress updates.");
		if (!content.trim()) throw new Error("agent:// messages require non-empty content.");
<<<<<<< HEAD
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
		const result = await executeSend(
			{ registry, senderId, sessionFileHint: session.getSessionFile?.() },
			{ to, message: content, progress, remote },
		);
||||||| 571236a1085b
		// A spawn waiting for a slot (or still opening its session) has a job but
		// no live session yet: hold the message for its run to take on start.
		const recipient = registry.get(to);
		const startingJob =
			recipient?.session || (recipient && recipient.status !== "running")
				? undefined
				: session.asyncJobManager?.getJob(to);
		if (startingJob?.agentId === to && startingJob.status === "running") {
			IrcBus.global().park({ from: senderId, to, body: content, ...(progress ? { progress: true } : {}) });
			return {
				content: [{ type: "text", text: `Queued for ${to} (not started yet; delivered when it starts).` }],
				details: { message: { op: "send", from: senderId, to } },
			};
		}
		const result = await executeSend(
			{ registry, senderId, sessionFileHint: session.getSessionFile?.() },
			{ to, message: content, progress, remote },
		);
=======
		const deps = {
			registry,
			senderId,
			sessionFileHint: session.getSessionFile?.(),
			storage: sessionTreeStorage(session),
			resolveLocalNames: !remote,
		};
		const params = { to, message: content, progress, remote };
		const manager = session.asyncJobManager;
		const result = manager ? enqueueSend(manager, deps, params) : await executeSend(deps, params);
>>>>>>> 0937feb22ad2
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
		const targetId = pid ? (pid.address.id ?? MAIN_AGENT_ID) : outputId;
		return this.#resolveOutput(url, {
			outputId: targetId,
			segments: pid ? pid.segments : url.pathname.split("/").filter(Boolean).map(decodeSegment),
<<<<<<< HEAD
			...(await this.#outputScope(context)),
||||||| 571236a1085b
			dirs: await this.#outputDirs(context),
=======
			scan: await this.#scanFor(context, targetId),
>>>>>>> 0937feb22ad2
			registry,
			storage: context?.storage,
		});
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
			scan: await this.#findOutput([dir], id),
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
		const { outputId, scan, registry } = target;
		const extraction = target.segments.length > 0;
<<<<<<< HEAD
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
||||||| 571236a1085b
		const scan = dirs.length > 0 ? await this.#findOutput(dirs, outputId) : undefined;
=======
>>>>>>> 0937feb22ad2
		if (!scan?.foundPath) {
			// No published output yet. A registered agent (running, idle after a
			// non-terminal yield, or parked before publishing) is the same
			// registry `write agent://<id>` delivers to: answer with its progress.
<<<<<<< HEAD
			const progress = await progressSource();
			if (progress) return this.#resolveProgress(url, progress, { extraction, main: ref?.kind === "main", storage });
||||||| 571236a1085b
			const ref = registry?.get(outputId);
			const progress = ref && ref.kind !== "advisor" ? ref : await target.remoteProgress?.();
			if (progress) return this.#resolveProgress(url, progress, { extraction, main: ref?.kind === "main" });
=======
			const ref = registry?.get(outputId);
			const progress = ref && ref.kind !== "advisor" ? ref : await target.remoteProgress?.();
			if (progress)
				return this.#resolveProgress(url, progress, {
					extraction,
					main: ref?.kind === "main",
					storage: target.storage,
				});
>>>>>>> 0937feb22ad2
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
<<<<<<< HEAD
			const progress = await progressSource();
			if (progress) return this.#resolveProgress(url, progress, { publishedEmpty: true, storage });
||||||| 571236a1085b
			const ref = registry?.get(outputId);
			const progress = ref && ref.kind !== "advisor" ? ref : await target.remoteProgress?.();
			if (progress) return this.#resolveProgress(url, progress, { publishedEmpty: true });
=======
			const ref = registry?.get(outputId);
			const progress = ref && ref.kind !== "advisor" ? ref : await target.remoteProgress?.();
			if (progress) return this.#resolveProgress(url, progress, { publishedEmpty: true, storage: target.storage });
>>>>>>> 0937feb22ad2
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
	 * retained session file in the caller's session tree `storage`. JSON-path
	 * extraction needs the published output.
	 */
	async #resolveProgress(
		url: InternalUrl,
		ref: ProgressSource,
		options: ProgressOptions = {},
	): Promise<InternalResource> {
		const { extraction, publishedEmpty = false, main = false, storage = defaultSessionStorage() } = options;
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
<<<<<<< HEAD
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, options.storage);
||||||| 571236a1085b
			messages = await loadSessionMessagesReadOnly(ref.sessionFile);
=======
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, storage);
>>>>>>> 0937feb22ad2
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
	 * Scan for `<id>.md` ({@link #findOutput}), preferring the caller's tree,
	 * or `undefined` with no dir to scan. A subagent's output sits beside its
	 * transcript, so the dir of the target's own `sub` ref is searched too (a
	 * nested agent's dir is otherwise listed only through its parent's ref,
	 * which an ended parent loses until a re-scan restores it). A ref in the
	 * caller's tree then proves its output was looked for, and a registered
	 * agent with no output answers with its progress at once. A foreign ref
	 * skips discovery only if directory stamps or a refreshed index still agree
	 * with the caller's settled roster. Otherwise, as with no output and no
	 * ref, the read waits for the roster re-scan that covers it and looks once
	 * more ({@link lookOnceMore}), reading the ref again. When the caller's tree
	 * has no output, the other dirs are tried. A main ref's transcript sits in
	 * the sessions dir, never an output dir.
	 */
<<<<<<< HEAD
	async #outputScope(context: ResolveContext | undefined): Promise<Pick<OutputTarget, "dirs" | "root" | "storage">> {
		const storage = callerTranscriptStorage(context);
		const registry = (storage && context?.agentRegistry) || AgentRegistry.global();
		const root = context?.sessionFile
			? await ensurePersistedRoster(registry, context.sessionFile, storage)
||||||| 571236a1085b
	async #outputDirs(context: ResolveContext | undefined): Promise<string[]> {
		const rootSessionFile = context?.sessionFile
			? await ensurePersistedRoster(AgentRegistry.global(), context.sessionFile)
=======
	async #scanFor(context: ResolveContext | undefined, id: string): Promise<OutputScan | undefined> {
		const globalRegistry = AgentRegistry.global();
		const registry = context?.agentRegistry ?? globalRegistry;
		const storage = context?.storage ?? defaultSessionStorage();
		const scope: RosterLookupScope = { sessionFile: context?.sessionFile, storage };
		const rootSessionFile = scope.sessionFile
			? await resolveRosterRoot(globalRegistry, scope.sessionFile, storage)
>>>>>>> 0937feb22ad2
			: undefined;
<<<<<<< HEAD
		const preferredDir = root?.slice(0, -6);
		if (!storage) return { dirs: artifactsDirsFromRegistry({ preferredDir }), root };
		const dirs = new Set<string>();
		if (preferredDir) dirs.add(preferredDir);
		for (const ref of registry.list()) {
			if (ref.kind === "sub" && ref.sessionFile && isTranscriptRefInScope(ref, root, storage)) {
				dirs.add(path.dirname(ref.sessionFile));
			}
		}
		return { dirs: [...dirs], root, storage };
||||||| 571236a1085b
		return artifactsDirsFromRegistry(rootSessionFile ? { preferredDir: rootSessionFile.slice(0, -6) } : undefined);
=======
		const preferredDir = rootSessionFile?.slice(0, -".jsonl".length);
		const prefix = preferredDir ? `${preferredDir}${path.sep}` : undefined;
		let scan: OutputScan | undefined;
		let fallbackDirs: string[] | undefined;
		let firstLook = true;
		await lookOnceMore(
			globalRegistry,
			async () => {
				const checkForeign = firstLook;
				firstLook = false;
				const dirs = artifactsDirsFromRegistry({ preferredDir });
				const ref = registry.get(id);
				if (ref?.kind === "sub" && ref.sessionFile) {
					const ownDir = path.dirname(ref.sessionFile);
					if (!dirs.includes(ownDir)) dirs.push(ownDir);
				}

				let searchDirs = dirs;
				fallbackDirs = undefined;
				if (prefix) {
					searchDirs = [];
					for (const dir of dirs) {
						const absoluteDir = path.resolve(dir);
						if (absoluteDir === preferredDir || absoluteDir.startsWith(prefix)) {
							searchDirs.push(dir);
						} else {
							(fallbackDirs ??= []).push(dir);
						}
					}
				}
				scan = searchDirs.length > 0 ? await this.#findOutput(searchDirs, id) : undefined;
				if (scan?.foundPath) return true;
				if (
					ref &&
					(!rootSessionFile || (ref.sessionFile && sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)))
				) {
					return true;
				}
				// A foreign ref is checked on the first look only: after the wait, the other dirs answer.
				if (!checkForeign || !rootSessionFile || !ref?.sessionFile || ref.kind === "advisor") return undefined;
				if (
					settledRosterRevision(globalRegistry, rootSessionFile, storage) !== undefined ||
					(storage.trackTranscriptIndex &&
						(await indexedRosterCurrent(globalRegistry, rootSessionFile, storage, scope.sessionFile)) !==
							undefined)
				) {
					return true;
				}
				// The check failed: wait for a roster of this store with unchanged directories.
				scope.reuse = "verified";
				return undefined;
			},
			scope,
		);

		if (scan?.foundPath || !fallbackDirs) return scan;
		const fallback = await this.#findOutput(fallbackDirs, id);
		if (fallback.foundPath || !scan) return fallback;
		for (const availableId of fallback.availableIds) scan.availableIds.add(availableId);
		scan.anyDirExists ||= fallback.anyDirExists;
		return scan;
>>>>>>> 0937feb22ad2
	}

	/**
	 * Scan every registered artifacts dir (in priority order) for `<id>.md`.
	 * Returns the resolved path and its same-dir `.json` sidecar, plus the set
	 * of available ids gathered from the scanned dirs for the not-found message.
	 *
	 * There is a dir for each registered agent, thousands in a large session
	 * tree, and most do not exist. An awaited listing waits for a turn of the
	 * event loop, which in a busy process took minutes when they ran one at a
	 * time; {@link listOutputDirs} lists them in place in time slices, and the
	 * scan stops at the first dir with `<id>.md` (no later dir can take
	 * precedence over it, and `availableIds` is read only when none has it).
	 */
	async #findOutput(dirs: string[], id: string): Promise<OutputScan> {
		const byId = new Map<string, string>();
		const sidecars = new Set<string>();
		const anyDirExists = await listOutputDirs(dirs, (dir, files) => {
			for (const f of files) {
				if (f.endsWith(".json")) {
					sidecars.add(path.join(dir, f));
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
		// coexisting roots can both hold `Worker`, and a sidecar from another
		// root would answer with a foreign agent's payload, while a stray
		// `<id>.json` in an earlier dir must not hide the matched file's own.
		const sidecar = path.join(path.dirname(foundPath), `${id}.json`);
		const jsonPath = sidecars.has(sidecar) ? sidecar : undefined;
		return { foundPath, jsonPath, anyDirExists, availableIds };
	}

	/** Ids with a published output, from batched listings for the reason {@link #findOutput} gives. */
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

/** Longest an `agent://` lookup or completion lists directories before it yields to the event loop: one frame. */
const OUTPUT_DIR_LISTING_SLICE_MS = 16;

/**
 * List `dirs` in order and hand each listing to `visit`, skipping a dir that
 * does not exist; stop once `visit` returns true. The listings run in place,
 * since each awaited one would wait for a turn of the event loop, and the
 * walk yields a turn after each {@link OUTPUT_DIR_LISTING_SLICE_MS} of them.
 * Resolves whether any listed dir exists; a listing fault other than a
 * missing dir rejects.
 */
async function listOutputDirs(dirs: string[], visit: (dir: string, files: string[]) => boolean): Promise<boolean> {
	let anyDirExists = false;
	let sliceStart = performance.now();
	for (const dir of dirs) {
		if (performance.now() - sliceStart >= OUTPUT_DIR_LISTING_SLICE_MS) {
			await Bun.sleep(0);
			sliceStart = performance.now();
		}
		let files: string[];
		try {
			files = readdirSync(dir);
		} catch (err) {
			if (isEnoent(err)) continue;
			throw err;
		}
		anyDirExists = true;
		if (visit(dir, files)) break;
	}
	return anyDirExists;
}
