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
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	isLive,
	refTranscriptStorage,
} from "../registry/agent-registry";
import {
	lookOnceMore,
	resolveRosterRoot,
	type RosterLookupScope,
	sessionFileBelongsToRoot,
	settledRosterRevision,
} from "../registry/persisted-agents";
import { enqueueSend, executeSend, isIrcEnabled } from "../irc/messaging";
import agentPromptDoc from "../prompts/internal-urls/agent.md" with { type: "text" };
import agentProgressTemplate from "../prompts/tools/agent-url-progress.md" with { type: "text" };
import agentSupersededTemplate from "../prompts/tools/agent-url-superseded.md" with { type: "text" };
import { loadSessionMessagesReadOnly } from "../session/session-loader";
import {
	defaultSessionStorage,
	type SessionStorage,
	sessionTreeStorage,
	transcriptStorageFor,
} from "../session/session-storage";
import { callerTemporaryLeases } from "../task/temporary-leases";
import { artifactsDirsFromRegistry } from "./registry-helpers";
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
 * Whether `outputPath`, `<id>`'s published output, predates a turn its own agent is streaming now. The registry holds
 * one ref per id for every caller in the process, so a ref counts only when its transcript sits beside the output,
 * where the executor writes both (`<artifactsDir>/<id>.jsonl`, `<artifactsDir>/<id>.md`): another caller's running
 * agent of the same id does not supersede the caller's own output. A ref with no known transcript keeps the old
 * answer.
 */
function isSuperseded(registry: AgentRegistryApi, outputId: string, outputPath: string): boolean {
	const ref = registry.get(outputId);
	if (ref === undefined || ref.kind === "advisor" || !registry.isRunning(ref)) return false;
	const transcript = ref.sessionFile ?? ref.session?.sessionManager?.getSessionFile?.();
	return !transcript || path.resolve(path.dirname(transcript)) === path.resolve(path.dirname(outputPath));
}

/**
 * Where the output of the qualified id `A.B.C` sits under `root`: `<root>/A/A.B`, as each agent's children are
 * written beside its transcript (`task/output-manager.ts`). Undefined for a top-level id or a malformed one.
 */
function nestedOutputDir(root: string, id: string): string | undefined {
	const segments = id.split(".");
	if (segments.length < 2 || !segments.every(segment => /^[A-Za-z0-9_-]+$/.test(segment))) return undefined;
	return path.join(root, ...segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join(".")));
}

function isWithinAny(dir: string, roots: readonly string[]): boolean {
	const resolved = path.resolve(dir);
	return roots.some(root => {
		const base = path.resolve(root);
		return resolved === base || resolved.startsWith(`${base}${path.sep}`);
	});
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
	 * rather than the file, so they locate to null, as do missing ids. So does an
	 * output superseded by a running turn: a located file is read directly by
	 * `read`, which would skip the previous-run banner {@link resolve} adds.
	 */
	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		const outputId = url.rawHost || url.hostname;
		if (!outputId) throw new Error("agent:// URL requires an output ID: agent://<id>");
		if (outputId === "all" || hasPathExtraction(url)) return null;
		const foundPath = (await this.#scanFor(context, outputId))?.foundPath;
		if (!foundPath || isSuperseded(context?.agentRegistry ?? AgentRegistry.global(), outputId, foundPath))
			return null;
		return foundPath;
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
		const deps = {
			registry,
			senderId,
			sessionFileHint: session.getSessionFile?.(),
			storage: sessionTreeStorage(session),
		};
		const params = { to, message: content, progress };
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
		const outputId = url.rawHost || url.hostname;
		if (outputId === "all") throw new Error("agent://all is write-only; use it to broadcast a message.");
		if (!outputId) {
			throw new Error("agent:// URL requires an output ID: agent://<id>");
		}

		const extraction = hasPathExtraction(url);

		const scan = await this.#scanFor(context, outputId);
		const registry = context?.agentRegistry ?? AgentRegistry.global();
		if (!scan?.foundPath) {
			// No published output yet. A registered agent (running, idle after a
			// non-terminal yield, or parked before publishing) is the same
			// registry `write agent://<id>` delivers to: answer with its progress.
			const ref = registry.get(outputId);
			if (ref && ref.kind !== "advisor") {
				return this.#resolveProgress(url, ref, extraction, context?.storage ?? defaultSessionStorage());
			}
			if (!scan) throw new Error("No session - agent outputs unavailable");
			if (!scan.anyDirExists) throw new Error("No artifacts directory found");
			const registered = registry
				.list()
				.filter(candidate => candidate.kind !== "advisor")
				.map(candidate => candidate.id);
			throw notFoundError(outputId, [...scan.availableIds, ...registered]);
		}

		const pathSegments = extraction ? url.pathname.split("/").filter(Boolean) : [];
		const decodedSegments = pathSegments.map(segment => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		});

		const rawContent = await Bun.file(scan.foundPath).text();
		const notes: string[] = [];
		let content = rawContent;
		// A published file belongs to a finished run. If the agent is streaming
		// again (follow-up or IRC wake), the file is the previous run's result;
		// unmarked, a reader takes it as the current state.
		if (!extraction && isSuperseded(registry, outputId, scan.foundPath)) {
			const publishedAt = (await fs.stat(scan.foundPath)).mtimeMs;
			content = `${prompt.render(agentSupersededTemplate, {
				id: outputId,
				age: formatDuration(Math.max(0, Date.now() - publishedAt)),
			})}${rawContent}`;
			notes.push(`Superseded: ${outputId} is running a newer turn`);
		}
		let contentType: InternalResource["contentType"] = "text/markdown";

		let extractedFrom = scan.foundPath;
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
	 * Progress view of a registered agent that has not published `<id>.md`:
	 * its status, every accepted `yield` (non-terminal sections included), and
	 * its latest assistant text. Reads the live session's messages, else the
	 * retained session file in the caller's session tree `storage`. JSON-path
	 * extraction needs the published output.
	 */
	async #resolveProgress(
		url: InternalUrl,
		ref: AgentRef,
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
		if (ref.session) {
			messages = ref.session.messages;
			source = "live session";
		} else if (ref.sessionFile) {
			messages = await loadSessionMessagesReadOnly(ref.sessionFile, refTranscriptStorage(ref, storage));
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
	 * Prefer output in the caller's tree. A foreign ref can skip discovery
	 * only if directory stamps or a fresh index still agree with the caller's
	 * settled roster. When no local output is found, try other dirs.
	 * A main ref's transcript sits in the sessions dir, not an output dir.
	 */
	async #scanFor(context: ResolveContext | undefined, id: string): Promise<OutputScan | undefined> {
		const seanceDir = context?.session?.seanceSourceArtifactsDir;
		if (seanceDir) return this.#findOutput([seanceDir], id);

		const globalRegistry = AgentRegistry.global();
		const registry = context?.agentRegistry ?? globalRegistry;
		const callerStorage = context?.storage ?? defaultSessionStorage();
		// A caller whose own transcript is in a temporary lease has its whole tree there, in the lease's file store.
		const storage = context?.sessionFile ? transcriptStorageFor(context.sessionFile, callerStorage) : callerStorage;
		const scope: RosterLookupScope = { sessionFile: context?.sessionFile, storage };
		const rootSessionFile = scope.sessionFile
			? await resolveRosterRoot(globalRegistry, scope.sessionFile, scope.storage)
			: undefined;
		const preferredDir = rootSessionFile?.slice(0, -".jsonl".length);
		// The caller's temporary leases, and their registered nested dirs, come before any other caller's.
		const leaseDirs = callerTemporaryLeases({
			sessionId: scope.sessionFile ? undefined : context?.sessionId,
			rootSessionFile,
		});
		let scan: OutputScan | undefined;
		let fallbackDirs: string[] | undefined;
		const owned = [...(preferredDir ? [preferredDir] : []), ...leaseDirs];
		await lookOnceMore(
			globalRegistry,
			async () => {
				const dirs = artifactsDirsFromRegistry({ preferredDir, leaseDirs });
				// A nested result keeps its place in the caller's lease after its parent unregisters, when no ref
				// names the parent's dir any more: it is searched right after the caller's own dirs.
				const nested = leaseDirs.flatMap(dir => nestedOutputDir(dir, id) ?? []).filter(dir => !dirs.includes(dir));
				if (nested.length > 0) {
					let at = 0;
					while (at < dirs.length && isWithinAny(dirs[at]!, owned)) at++;
					dirs.splice(at, 0, ...nested);
				}
				const ref = registry.get(id);
				const ownDir = ref?.kind === "sub" && ref.sessionFile ? path.dirname(ref.sessionFile) : undefined;
				if (ownDir && !dirs.includes(ownDir)) dirs.push(ownDir);

				// The caller's own live agent of the id is answered from the caller's dirs alone: until it publishes, its
				// progress is the answer, not another caller's result of the same name, which lives as long as the process.
				// A finished (parked) one with no output in the caller's dirs still falls back to the other dirs.
				const ownRef =
					ref !== undefined &&
					isLive(ref) &&
					ref.kind !== "advisor" &&
					!!ref.sessionFile &&
					owned.length > 0 &&
					isWithinAny(ref.sessionFile, owned);
				let searchDirs = ownRef ? dirs.filter(dir => isWithinAny(dir, owned)) : dirs;
				fallbackDirs = undefined;
				if (preferredDir && !ownRef) {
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
				if (
					ref &&
					(!rootSessionFile || (ref.sessionFile && sessionFileBelongsToRoot(ref.sessionFile, rootSessionFile)))
				) {
					return true;
				}
				if (rootSessionFile && ref?.sessionFile && ref.kind !== "advisor") {
					if (settledRosterRevision(globalRegistry, rootSessionFile, storage) !== undefined) return true;
					scope.verifyDirectories = true;
				}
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
