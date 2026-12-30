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
import { fuzzyFilter } from "@oh-my-pi/pi-tui/fuzzy";
import { formatDuration, isEnoent, prompt } from "@oh-my-pi/pi-utils";
import {
	type AgentReadSnapshot,
	type AgentReadSnapshots,
	type AgentReadStep,
	AgentRegistry,
} from "../registry/agent-registry";
import {
	lookOnceMore,
	resolveRosterRoot,
	type RosterLookupScope,
	rosterLookupDeadline,
	settledRosterRevision,
} from "../registry/persisted-agents";
import { ircRecipientId } from "../irc/bus";
import { enqueueSend, executeSend, isIrcEnabled, type ResolvedRecipient, resolvedRecipient } from "../irc/messaging";
import { sessionNameOf } from "../irc/owner-report";
import agentPromptDoc from "../prompts/internal-urls/agent.md" with { type: "text" };
import agentProgressTemplate from "../prompts/tools/agent-url-progress.md" with { type: "text" };
import agentSupersededTemplate from "../prompts/tools/agent-url-superseded.md" with { type: "text" };
import { loadSessionMessagesReadOnly } from "../session/session-loader";
import { defaultSessionStorage, type SessionStorage, sessionTreeStorage } from "../session/session-storage";
import { artifactsDirsFromRegistry, callerDiskFiles } from "./registry-helpers";
import type {
	InternalResource,
	InternalWriteResult,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	RoutedRead,
	SchemeHost,
	SchemeSpec,
	UrlCompletion,
	WriteContext,
} from "./types";

/** Upper bound on the ids a `Not found` error suggests. */
const MAX_ID_SUGGESTIONS = 5;

/** Result of scanning the caller's artifact dirs for `<id>.md`. */
interface OutputScan {
	foundPath?: string;
	jsonPath?: string;
	anyDirExists: boolean;
	availableIds: Set<string>;
}

/** What a progress view reads: an agent's snapshot, or the caller tree's transcript on disk. */
type ProgressSource = Pick<AgentReadSnapshot, "id" | "sessionFile" | "messages"> & { status: string };

/**
 * What an `agent://<id>` read answers with, chosen once after discovery
 * ({@link AgentProtocolHandler.#select}) from snapshots that hold no live
 * object ({@link AgentReadSnapshot}): a published output, and whether the
 * agent that owns it was running then; the progress of an agent with no
 * output yet, with the messages it had then; or a miss, with the ids the
 * registry had then. Rendering reads only this choice.
 */
type OutputChoice =
	| { kind: "output"; foundPath: string; jsonPath?: string; superseded: boolean }
	| { kind: "progress"; agent: ProgressSource }
	| { kind: "missing"; scan?: OutputScan; known: readonly string[] };

/**
 * The choice for what a scan found and `seen`, the registry's snapshot of that
 * id. An output is superseded only when the snapshot's agent owns it (its
 * transcript is the `<id>.jsonl` beside that `<id>.md`) and was running a
 * newer turn: an agent of that id in another session tree, or one with no
 * transcript yet, owns no output. With no output, the agent the snapshot
 * chose answers with its progress, from the messages copied with it.
 */
function chooseFrom(scan: OutputScan | undefined, seen: AgentReadSnapshots): OutputChoice {
	if (scan?.foundPath) {
		const agent = seen.exact;
		const transcript = `${scan.foundPath.slice(0, -".md".length)}.jsonl`;
		const owner = agent?.sessionFile ? path.resolve(agent.sessionFile) === path.resolve(transcript) : false;
		return {
			kind: "output",
			foundPath: scan.foundPath,
			jsonPath: scan.jsonPath,
			superseded: owner && agent?.running === true,
		};
	}
	return seen.chosen ? { kind: "progress", agent: seen.chosen } : { kind: "missing", scan, known: seen.ids };
}

/** `scan` with the ids and dirs `fallback` saw added, for the not-found message. */
function mergeScans(scan: OutputScan | undefined, fallback: OutputScan | undefined): OutputScan | undefined {
	if (!fallback || !scan) return scan ?? fallback;
	for (const availableId of fallback.availableIds) scan.availableIds.add(availableId);
	scan.anyDirExists ||= fallback.anyDirExists;
	return scan;
}

/** True when the URL extracts a `/<json-path>` value instead of naming the whole output. */
function hasPathExtraction(url: InternalUrl): boolean {
	return url.pathname !== "" && url.pathname !== "/";
}

/** The output id a read of `url` names; throws for the write-only `agent://all` and for a URL with none. */
function readOutputId(url: InternalUrl): string {
	const outputId = url.rawHost || url.hostname;
	if (outputId === "all") throw new Error("agent://all is write-only; use it to broadcast a message.");
	if (!outputId) throw new Error("agent:// URL requires an output ID: agent://<id>");
	return outputId;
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
		return prompt.render(agentPromptDoc, { subagent: host.subagent }).trim();
	}

	/**
	 * The `<id>.md` output file. JSON-path URLs (`/<json-path>`) render a value
	 * rather than the file, so they locate to null, as do missing ids and agents
	 * with no output yet. So does an output superseded by its own agent's
	 * running turn: a located file is read directly by `read`, which would skip
	 * the previous-run banner {@link resolve} adds.
	 */
	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		const outputId = url.rawHost || url.hostname;
		if (!outputId) throw new Error("agent:// URL requires an output ID: agent://<id>");
		if (outputId === "all" || hasPathExtraction(url)) return null;
		// A path is the whole answer: no live messages are copied for it.
		const choice = await this.#select(context, outputId, false);
		return choice.kind === "output" && !choice.superseded ? choice.foundPath : null;
	}

	/**
	 * A read in one lookup: the output file {@link locate} would give, else the
	 * resource {@link resolve} renders, from the same choice.
	 */
	async route(url: InternalUrl, context?: ResolveContext): Promise<RoutedRead> {
		const outputId = readOutputId(url);
		const choice = await this.#select(context, outputId, true);
		if (choice.kind === "output" && !hasPathExtraction(url) && !choice.superseded) {
			return { path: choice.foundPath };
		}
		return { resource: await this.#render(url, outputId, choice, context) };
	}

	async write(url: InternalUrl, content: string, context?: WriteContext): Promise<InternalWriteResult> {
		const session = context?.session;
		if (!session) throw new Error("agent:// messaging requires a tool session");
		const registry = session.agentRegistry;
		const senderId = session.getAgentId?.();
		if (
			!registry ||
			!senderId ||
			session.enableIrc === false ||
			!isIrcEnabled(session.settings, session.taskDepth ?? 0)
		) {
			throw new Error("Peer messaging is unavailable in this session.");
		}
		const to = url.rawHost || url.hostname;
		if (!to) throw new Error("agent:// URL requires a recipient: agent://<id>");
		if (hasPathExtraction(url)) {
			throw new Error("agent:// message target cannot have a JSON-path suffix.");
		}
		const progress = url.searchParams.has("progress");
		if (progress && to === "all") throw new Error("agent://all broadcasts cannot be ?progress updates.");
		if (!content.trim()) throw new Error("agent:// messages require non-empty content.");
		// The record this one lookup returns is the address: the name is not looked up again for the send.
		const resolved: ResolvedRecipient | null = to === "all" ? null : (resolvedRecipient(registry.get(to)) ?? null);
		const deps = {
			registry,
			senderId,
			// Read from the sending session itself, never from whatever holds the sender's name.
			senderInstanceId: session.getAgentSession?.()?.instanceId,
			senderSession: sessionNameOf(session.getAgentSession?.()),
			sessionFileHint: session.getSessionFile?.(),
			storage: sessionTreeStorage(session),
		};
		// A direct message answers what the model step making this call had in context from the agent the bus delivers
		// it to: a live alias names that agent under another id. A call an eval cell bridges is in no reply: it answers
		// by the step the `eval` call the cell runs under pinned as it started, which may be older than the step running
		// when it writes.
		const answers =
			to === "all" || progress
				? undefined
				: session.ircMessagesAnsweredBy?.(
						context?.toolCall?.id,
						ircRecipientId(registry, to),
						context?.toolCall?.context?.spawnCallId,
						context?.toolCall?.context?.ircStep,
					);
		const params = { to, message: content, progress, answers, ...(to === "all" ? {} : { resolved }) };
		const result = session.asyncJobManager
			? enqueueSend(session.asyncJobManager, deps, params)
			: await executeSend(deps, params);
		return {
			content: [
				{
					type: "text",
					text: result.content.find(item => item.type === "text")?.text ?? "Message delivery failed.",
				},
			],
			details: { message: result.details },
			isError: result.isError,
		};
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const outputId = readOutputId(url);
		return this.#render(url, outputId, await this.#select(context, outputId, true), context);
	}

	/** Render `choice`, what {@link #select} chose for `url`. */
	async #render(
		url: InternalUrl,
		outputId: string,
		choice: OutputChoice,
		context: ResolveContext | undefined,
	): Promise<InternalResource> {
		const extraction = hasPathExtraction(url);
		if (choice.kind === "progress") {
			// No published output yet: the agent answers with its progress.
			return this.#resolveProgress(url, choice.agent, extraction, context?.storage ?? defaultSessionStorage());
		}
		if (choice.kind === "missing") {
			const { scan } = choice;
			if (!scan) throw new Error("No session - agent outputs unavailable");
			if (!scan.anyDirExists) throw new Error("No artifacts directory found");
			throw notFoundError(outputId, [...scan.availableIds, ...choice.known]);
		}

		const pathSegments = extraction ? url.pathname.split("/").filter(Boolean) : [];
		const decodedSegments = pathSegments.map(segment => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		});

		const rawContent = await Bun.file(choice.foundPath).text();
		const notes: string[] = [];
		let content = rawContent;
		// A published file belongs to a finished run. If its agent is streaming
		// again (follow-up or IRC wake), the file is the previous run's result;
		// unmarked, a reader takes it as the current state.
		if (!extraction && choice.superseded) {
			const publishedAt = (await fs.stat(choice.foundPath)).mtimeMs;
			content = `${prompt.render(agentSupersededTemplate, {
				id: outputId,
				age: formatDuration(Math.max(0, Date.now() - publishedAt)),
			})}${rawContent}`;
			notes.push(`Superseded: ${outputId} is running a newer turn`);
		}
		let contentType: InternalResource["contentType"] = "text/markdown";

		let extractedFrom = choice.foundPath;
		if (extraction) {
			let jsonValue: unknown;
			let parsed = false;
			if (choice.jsonPath) {
				try {
					jsonValue = JSON.parse(await Bun.file(choice.jsonPath).text());
					extractedFrom = choice.jsonPath;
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
		}

		return {
			url: url.href,
			content,
			contentType,
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: extractedFrom,
			notes,
			shape: extraction ? "value" : "document",
		};
	}

	/**
	 * Progress view of an agent that has not published `<id>.md`: its status,
	 * every accepted `yield` (non-terminal sections included), and its latest
	 * assistant text. Reads the live session's messages its snapshot copied,
	 * else its session file in the caller's session tree `storage`. JSON-path
	 * extraction needs the published output.
	 */
	async #resolveProgress(
		url: InternalUrl,
		ref: ProgressSource,
		extraction: boolean,
		storage: SessionStorage,
	): Promise<InternalResource> {
		if (extraction) {
			throw new Error(
				`Output ${ref.id} is not published yet (status: ${ref.status}); read agent://${ref.id} for its progress.`,
			);
		}
		let messages: readonly AgentMessage[] = [];
		let source = "no transcript";
		if (ref.messages) {
			messages = ref.messages;
			source = "live session";
		} else if (ref.sessionFile) {
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, storage);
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
		})}\n`;
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [`No published output; progress from ${source} (${ref.status})`],
			shape: "document",
		};
	}

	/**
	 * Choose once what `agent://<id>` answers with, after discovery completes,
	 * from snapshots of the registry ({@link AgentReadSnapshot}), never live refs.
	 * Output in the caller's tree wins. A foreign ref can skip roster discovery
	 * only if directory stamps or a fresh index still agree with the caller's
	 * settled roster. The caller tree's own agent of the id answers next: its
	 * registered ref (live or parked; one with no transcript yet counts only
	 * when its ancestry is in the caller's tree), else its transcript on disk,
	 * which the roster does not register while another root's live agent holds
	 * the name or when it has only a header. Another root's output or agent is
	 * a different agent, and neither it nor a miss is answered until a listing
	 * of the caller's tree shows no transcript of the id; a caller-index
	 * refresh still pending at the lookup's deadline confirms nothing and
	 * throws. Each snapshot that decides is taken after the last wait before
	 * the choice, and for a read that renders it (`render`) the registry
	 * copies the messages of the agent whose progress the read renders, and no
	 * other, in that step ({@link AgentReadQuery.choose}). A main ref's
	 * transcript sits in the sessions dir, not an output dir.
	 */
	async #select(context: ResolveContext | undefined, id: string, render: boolean): Promise<OutputChoice> {
		const globalRegistry = AgentRegistry.global();
		const registry = context?.agentRegistry ?? globalRegistry;
		// Every decision reads one snapshot, taken in one step on the registry's thread. One that decides what the
		// read answers names its precedence, and one whose answer can be a miss asks for the ids a miss reports.
		const snapshot = (
			rootSessionFile: string | undefined,
			choose?: readonly AgentReadStep[],
			mayMiss = false,
		): AgentReadSnapshots => registry.readSnapshot({ id, rootSessionFile, choose, render, ids: mayMiss });
		const seanceDir = context?.session?.seanceSourceArtifactsDir;
		if (seanceDir) {
			const scan = await this.#findOutput([seanceDir], id);
			return chooseFrom(scan, scan.foundPath ? snapshot(undefined) : snapshot(undefined, ["exact"], true));
		}

		const lookup = { since: performance.now(), deadline: rosterLookupDeadline() };
		const storage = context?.storage ?? defaultSessionStorage();
		const scope: RosterLookupScope = { sessionFile: context?.sessionFile, storage };
		const rootSessionFile = scope.sessionFile
			? await resolveRosterRoot(globalRegistry, scope.sessionFile, scope.storage)
			: undefined;
		const preferredDir = rootSessionFile?.slice(0, -".jsonl".length);
		let scan: OutputScan | undefined;
		let fallbackDirs: string[] | undefined;
		await lookOnceMore(
			globalRegistry,
			async () => {
				const dirs = artifactsDirsFromRegistry({ preferredDir });
				const agent = snapshot(rootSessionFile).exact;
				const ownDir = agent?.kind === "sub" && agent.sessionFile ? path.dirname(agent.sessionFile) : undefined;
				if (ownDir && !dirs.includes(ownDir)) dirs.push(ownDir);

				let searchDirs = dirs;
				fallbackDirs = undefined;
				if (preferredDir) {
					const prefix = `${preferredDir}${path.sep}`;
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
				if (agent?.callerTree) return true;
				if (rootSessionFile && agent?.sessionFile) {
					if (settledRosterRevision(globalRegistry, rootSessionFile, storage) !== undefined) return true;
					scope.verifyDirectories = true;
				}
				return undefined;
			},
			scope,
		);

		// Output in the caller's tree, or no caller tree: one pass searched every dir it has.
		if (scan?.foundPath || !rootSessionFile) {
			return chooseFrom(
				scan,
				scan?.foundPath ? snapshot(rootSessionFile) : snapshot(rootSessionFile, ["exact"], true),
			);
		}
		const fallback = fallbackDirs ? await this.#findOutput(fallbackDirs, id) : undefined;
		const before = snapshot(rootSessionFile, ["caller-exact"]);
		if (before.chosen) return chooseFrom(undefined, before);
		// Another root's output or agent, or a miss: first confirm the caller
		// tree has no transcript of the id, then choose from a snapshot taken after.
		const callerFiles = await callerDiskFiles(globalRegistry, rootSessionFile, storage, lookup);
		const own = callerFiles.get(id);
		const choose: AgentReadStep[] = ["caller-exact"];
		if (own || fallback?.foundPath) choose.push("elsewhere");
		choose.push("exact");
		const seen = snapshot(rootSessionFile, choose, true);
		if (seen.chosen?.callerTree) return chooseFrom(undefined, seen);
		if (own) return { kind: "progress", agent: { id, status: "on disk", sessionFile: own } };
		return chooseFrom(fallback?.foundPath ? fallback : mergeScans(scan, fallback), seen);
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
		// coexisting roots can both hold `Worker`, and a sidecar from the other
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
