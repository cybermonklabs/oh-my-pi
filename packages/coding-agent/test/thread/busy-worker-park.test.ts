/**
 * What a worker-homed task subagent leaves in each thread once it parks while its worker still hosts another
 * subagent, and how its adoption lives on across that worker's life. Real child `AgentSession`s homed on one pooled
 * worker (the direct-module entry, wrapped by a test fixture), watched from main as a focused view watches them,
 * against a scripted OpenAI-compatible server. Also what main keeps of the subagents of a worker that exits, as a
 * crash ends it, the MCP tools a subagent revived across such a crash comes back with, and how main's idle TTL meets a
 * follow-up turn that took a worker-homed subagent's session before main heard of the turn.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __resetDirsFromEnvForTests, removeWithRetries } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { CustomToolContext } from "../../src/extensibility/custom-tools/types";
import { IrcBus } from "../../src/irc/bus";
import { MCPManager } from "../../src/mcp/manager";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AgentStorage } from "../../src/session/agent-storage";
import type { AuthStorage } from "../../src/session/auth-storage";
import { CostGate } from "../../src/session/cost-gate";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import {
	createMCPProxyTools,
	type ExecutorOptions,
	followMCPTools,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "../../src/task/executor";
import { createPersistedSubagentReviverFactory } from "../../src/task/persisted-revive";
import type { AgentDefinition } from "../../src/task/types";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import {
	type SubagentWorker,
	SubagentWorkerPool,
	setSubagentWorkerPoolForTests,
} from "../../src/thread/subagent-worker";
import { EventBus } from "../../src/utils/event-bus";
import { LOADED_TOOL, LOADER_TOOL } from "../fixtures/lazy-loader-mcp";
import type { SubagentHeapRequest, SubagentHeapWritten } from "../fixtures/subagent-heap-hook";
import type { SubagentSessionFault, SubagentSessionFaultAnswer } from "../fixtures/subagent-session-fault-hook";
import type { SubagentStall } from "../fixtures/subagent-stall-hook";
import type { SubagentUnpublishedScope } from "../fixtures/subagent-unpublished-hook";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { Cleanups, runEach } from "../helpers/cleanup";
import { createSessionDefaults } from "../helpers/session-defaults";
import {
	collectGarbage,
	HeapGraph,
	parseV8HeapSnapshot,
	takeV8HeapSnapshot,
	type V8HeapSnapshot,
} from "../helpers/heap-snapshot";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
const TEST_TIMEOUT_MS = 300_000;
const SCRIPT_ID = Bun.randomUUIDv7("hex");
/** In the routed agent's system prompt only, so a request without it is never a subagent's own turn. */
const AGENT_MARKER = `omp-test-agent-${SCRIPT_ID}`;
/** A subagent's turn, by the text its last user message carries: its task, or a follow-up. */
const TURN_PATTERN = new RegExp(`omp-test-(task|follow-up)-(\\w+)-${SCRIPT_ID}`);
/** The parked subagent's idle time before the lifecycle parks it. */
const PARK_TTL_MS = 200;
/** How long a test pool's worker that hosts nothing lives on (production: 60 s). */
const IDLE_EXIT_MS = 300;
/** The idle time of the held-revive case's worker, and how long its revive waits on the worker's thread. */
const HELD_IDLE_MS = 1_000;
const HELD_STALL_MS = 3_000;
/** Named in `test/fixtures/subagent-heap-hook.ts`, which listens on it in each worker. */
const HEAP_CHANNEL = "omp-test-subagent-heap";
/** Named in `test/fixtures/subagent-stall-hook.ts`, which listens on it in each worker. */
const STALL_CHANNEL = "omp-test-subagent-stall";
/** Each hook's bound: above its longest wait (the lifecycle's dispose, MCP shutdown, the temp dir's removal). */
const HOOK_TIMEOUT_MS = 60_000;
/** A stdio MCP server whose loader tool adds {@link LOADED_TOOL} while a call to it runs. */
const LAZY_LOADER_MCP = path.join(import.meta.dir, "..", "fixtures", "lazy-loader-mcp.ts");
/** `server/tool` of the tool each lazy-loader server adds. */
const ALPHA_LOADED = `alpha/${LOADED_TOOL}`;
const BETA_LOADED = `beta/${LOADED_TOOL}`;
/** A scope no session opened: a view opened from it starts with no scoped tool. */
const EMPTY_SEED = "never-opened";
/** The context of the owning session's own MCP calls here: the loader takes no arguments for it to resolve. */
const OWNER_CONTEXT = {} as CustomToolContext;
/** The file the parked subagent's one read returns, in the work dir: its tool result's text. */
const PAYLOAD_FILE = "parked-payload.txt";
/** Seeds of {@link payloadMarker} and {@link controlMarker}; each marker is built only where a text or a count needs it. */
const PAYLOAD_SEED = crypto.randomUUID();
const CONTROL_SEED = crypto.randomUUID();

/** Carried by the parked subagent's task and by the text of its one tool result. */
function payloadMarker(): string {
	return `P${PAYLOAD_SEED}:`;
}

/** Carried by the one string the busy-worker case holds in each heap through that heap's snapshot. */
function controlMarker(): string {
	return `C${CONTROL_SEED}:`;
}

/** The task a subagent named `name` runs; the scripted model answers it with {@link answerOf}. */
function taskOf(name: string): string {
	return `omp-test-task-${name}-${SCRIPT_ID}`;
}

function answerOf(name: string): string {
	return `omp-test-answer-${name}-${SCRIPT_ID}`;
}

/** A follow-up the scripted model answers `remembered <name>` only when the request carries the earlier turn. */
function followUpOf(name: string): string {
	return `omp-test-follow-up-${name}-${SCRIPT_ID}`;
}

interface ChatMessage {
	role: string;
	content?: unknown;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

function isChatMessage(value: unknown): value is ChatMessage {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "role") === "string";
}

/** One streamed model reply: text, or a call of the function `tool` with the arguments `args`. */
type ScriptedReply =
	| { readonly text: string }
	| { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };

function chunks(reply: ScriptedReply): string {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const delta =
		"text" in reply
			? { role: "assistant", content: reply.text }
			: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: `call_${reply.tool}`,
							type: "function",
							function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
						},
					],
				};
	const frames = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" }] },
		{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
	];
	return `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
}

interface TurnGate {
	readonly held: PromiseWithResolvers<void>;
	readonly open: PromiseWithResolvers<void>;
}

/** The call a subagent's task turn makes before the turn that answers it, and the results that let that turn answer. */
interface FirstCall {
	readonly tool: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly answers: (result: string) => boolean;
}

/**
 * Scripted model. A subagent's own turn (its system prompt carries {@link AGENT_MARKER}) is read from its last
 * user message: {@link taskOf}`(name)` → first the call {@link callsFirst} or {@link readsFirst} set for `name`, if
 * any, then {@link answerOf}`(name)` once that call's result lets it answer (else `tool failed: <result>`), the
 * answering turn held first while a {@link gate} for `name` is set; {@link followUpOf}`(name)` → `remembered <name>`
 * when the request also carries that task and its answer, else `forgot <name>`, held first while a
 * {@link gateFollowUp} for `name` is set. Everything else → `pong`.
 */
class ParkModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly #gates = new Map<string, TurnGate>();
	readonly #followUpGates = new Map<string, TurnGate>();
	/** Per subagent name, the call its task turn makes before it answers. */
	readonly #firstCalls = new Map<string, FirstCall>();

	constructor() {
		this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.#fetch(request) });
	}

	/** Hold the next turn that answers `name`'s task until `open()`; `held` resolves once that turn waits. */
	gate(name: string): { held: Promise<void>; open: () => void } {
		const gate: TurnGate = { held: Promise.withResolvers<void>(), open: Promise.withResolvers<void>() };
		this.#gates.set(name, gate);
		return { held: gate.held.promise, open: () => gate.open.resolve() };
	}

	/** Hold the next follow-up turn of `name` until `open()`; `held` resolves once that turn waits. */
	gateFollowUp(name: string): { held: Promise<void>; open: () => void } {
		const gate: TurnGate = { held: Promise.withResolvers<void>(), open: Promise.withResolvers<void>() };
		this.#followUpGates.set(name, gate);
		return { held: gate.held.promise, open: () => gate.open.resolve() };
	}

	/** Make the task of `name` call the function `tool` (no arguments), answered `ok`, before the turn that answers it. */
	callsFirst(name: string, tool: string): void {
		this.#firstCalls.set(name, { tool, args: {}, answers: result => result === "ok" });
	}

	/** Make the task of `name` read `file` before the turn that answers it, which answers once the read gave the payload. */
	readsFirst(name: string, file: string): void {
		this.#firstCalls.set(name, {
			tool: "read",
			args: { path: file },
			answers: result => result.includes(payloadMarker()),
		});
	}

	async writeModelsYml(agentDir: string): Promise<string> {
		const file = path.join(agentDir, "models.yml");
		await Bun.write(
			file,
			[
				"providers:",
				"  fake:",
				`    baseUrl: http://127.0.0.1:${this.#server.port}/v1`,
				"    auth: none",
				"    api: openai-completions",
				"    models:",
				"      - id: fake-model",
				"        name: Fake Model",
				"        reasoning: false",
				"        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }",
				"",
			].join("\n"),
		);
		return file;
	}

	stop(): void {
		for (const gate of [...this.#gates.values(), ...this.#followUpGates.values()]) gate.open.resolve();
		this.#server.stop(true);
	}

	async #fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body: unknown = await request.json();
		const rawMessages: unknown =
			typeof body === "object" && body !== null ? Reflect.get(body, "messages") : undefined;
		const messages = Array.isArray(rawMessages) ? rawMessages.filter(isChatMessage) : [];
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		const lastUser = messageText(messages.findLast(message => message.role === "user")?.content);
		const turn = systemText.includes(AGENT_MARKER) ? TURN_PATTERN.exec(lastUser) : null;
		let reply: ScriptedReply = { text: "pong" };
		if (turn?.[1] === "follow-up") {
			const name = turn[2]!;
			const gate = this.#followUpGates.get(name);
			if (gate) {
				this.#followUpGates.delete(name);
				gate.held.resolve();
				await gate.open.promise;
			}
			const said = (role: string, text: string) =>
				messages.some(message => message.role === role && messageText(message.content).includes(text));
			reply = {
				text:
					said("user", taskOf(name)) && said("assistant", answerOf(name))
						? `remembered ${name}`
						: `forgot ${name}`,
			};
		} else if (turn?.[1] === "task") {
			const name = turn[2]!;
			const firstCall = this.#firstCalls.get(name);
			const last = messages.at(-1);
			if (firstCall !== undefined && last?.role !== "tool") {
				reply = { tool: firstCall.tool, args: firstCall.args };
			} else {
				const gate = this.#gates.get(name);
				if (gate) {
					this.#gates.delete(name);
					gate.held.resolve();
					await gate.open.promise;
				}
				const result = firstCall === undefined ? "ok" : messageText(last?.content).trim();
				reply = { text: (firstCall?.answers(result) ?? true) ? answerOf(name) : `tool failed: ${result}` };
			}
		}
		return new Response(chunks(reply), { headers: { "content-type": "text/event-stream" } });
	}
}

/** Poll a condition fed by another thread; waits on the condition itself, never a guessed duration. */
async function waitFor(check: () => boolean, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

function mirrorOf(id: string): RemoteAgentSession {
	const session = AgentRegistry.global().get(id)?.session;
	if (!(session instanceof RemoteAgentSession)) throw new Error(`expected a worker-homed session mirror of ${id}`);
	return session;
}

/** Ask the worker `threadId` (through the heap fixture) for a heap snapshot of its thread, holding `control` through it. */
async function workerSnapshot(threadId: string, file: string, control?: string): Promise<V8HeapSnapshot> {
	const channel = new BroadcastChannel(HEAP_CHANNEL);
	try {
		const written = Promise.withResolvers<void>();
		channel.onmessage = event => {
			const data: Partial<SubagentHeapWritten> | null = typeof event.data === "object" ? event.data : null;
			if (data?.written === file) written.resolve();
		};
		const request: SubagentHeapRequest = { path: file, threadId, control };
		channel.postMessage(request);
		await written.promise;
	} finally {
		channel.close();
	}
	try {
		return parseV8HeapSnapshot(JSON.parse(await Bun.file(file).text()));
	} finally {
		await fs.rm(file, { force: true });
	}
}

/** Block the one live worker's thread for `ms` (see the stall hook); resolves once it is blocked. */
async function stallWorker(ms: number): Promise<void> {
	const marker = path.join(root, "stalled");
	const channel = new BroadcastChannel(STALL_CHANNEL);
	try {
		channel.postMessage({ ms, marker } satisfies SubagentStall);
		await waitFor(() => existsSync(marker));
	} finally {
		channel.close();
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// The walk: what a heap holds for the parked subagent
//
// Bun's V8-format snapshot names a closure by its function's name (`Function` or `AsyncFunction` when it has
// none), keeps its scope as an internal edge to a `system / JS…Environment` object, and that scope's variables as
// context edges. It records no edge from a Map or Set to its entries: an object only a table holds has no
// retainer in it, so a table is found only from what holds it.
// ─────────────────────────────────────────────────────────────────────────────

/** A function body's or block's scope object (a module's is a `system / JSModuleEnvironment`). */
const RUN_SCOPE = "system / JSLexicalEnvironment";

/**
 * A call's scope: the variables a call keeps for the closures it made. A class body's scope (private names only)
 * is shared by the class's every method, as a module's scope is by every module-level function.
 */
function isRunScope(graph: HeapGraph, node: number | undefined): boolean {
	if (node === undefined || graph.type(node) !== "object" || graph.name(node) !== RUN_SCOPE) return false;
	const variables = graph.edges(node).filter(edge => edge.type === "context");
	return variables.length === 0 || variables.some(edge => !edge.name.startsWith("#") && edge.name !== "privateBrand");
}

/** A plain object or array: data, walked through. */
function isContainer(graph: HeapGraph, node: number): boolean {
	const name = graph.name(node);
	return graph.type(node) === "object" && (name === "Object" || name === "Array");
}

function isTable(graph: HeapGraph, node: number): boolean {
	const name = graph.name(node);
	return (
		graph.type(node) === "object" && (name === "Map" || name === "Set" || name === "WeakMap" || name === "WeakSet")
	);
}

/** The scope `closure` runs in: a call's, a module's, or the global one. */
function scopeOf(graph: HeapGraph, closure: number): number | undefined {
	return graph
		.edges(closure)
		.find(edge => edge.type === "internal" && /^system \/ JS\w*Environment$/.test(graph.name(edge.to)))?.to;
}

/** A closure a call made, which keeps that call's scope; a module-level function is made by no run. */
function isRunClosure(graph: HeapGraph, node: number): boolean {
	return graph.type(node) === "closure" && isRunScope(graph, scopeOf(graph, node));
}

/** Object kinds a retainer path names its holder by; anything else is a plain container on the way. */
function isNamedHolder(graph: HeapGraph, node: number): boolean {
	const type = graph.type(node);
	if (type === "closure") return true;
	if (type !== "object") return false;
	const name = graph.name(node);
	return name !== "" && name !== "Object" && name !== "Array" && !name.startsWith("system /");
}

/** What a heap holds for the parked subagent: the objects that are its own data, each with a label. */
interface ParkedAnchors {
	readonly labels: Map<number, string>;
	/**
	 * Objects with the fields of a warm revive state: `storage` and `parentSettings`, or the release's `storage`,
	 * `live`, `cache` and `specDigest`.
	 */
	readonly reviveStates: number;
}

/**
 * The parked subagent's own objects in `graph`: its id's strings, every object with a property whose value is
 * its id (its registry record, any entry naming it), every object with the fields of a warm revive state (the
 * worker hosts no other kept-alive subagent, so each is its), and every plain object holding one of those by a
 * property (its adoption, which holds its record as `ref`).
 */
function parkedAnchors(graph: HeapGraph, agentId: string): ParkedAnchors {
	const labels = new Map<number, string>();
	const ids = new Set(graph.stringNodes(text => text === agentId));
	for (const id of ids) labels.set(id, `"${agentId}"`);
	let reviveStates = 0;
	for (let node = 0; node < graph.nodeCount; node++) {
		if (graph.type(node) !== "object") continue;
		const edges = graph.edges(node).filter(edge => edge.type === "property");
		const naming = edges.find(edge => ids.has(edge.to));
		if (naming) labels.set(node, `${graph.name(node)}{${naming.name}: "${agentId}"}`);
		const fields = new Set(edges.map(edge => edge.name));
		const reviveState =
			fields.has("storage") &&
			(fields.has("parentSettings") || (fields.has("live") && fields.has("cache") && fields.has("specDigest")));
		if (reviveState) {
			labels.set(node, "WarmReviveState");
			reviveStates++;
		}
	}
	const objects = new Set([...labels.keys()].filter(node => !ids.has(node)));
	for (const [target, retainers] of graph.retainers(objects)) {
		for (const { from, type, name } of retainers) {
			if (type === "property" && isContainer(graph, from) && !labels.has(from)) {
				labels.set(from, `${graph.name(from)}{${name}: ${labels.get(target)}}`);
			}
		}
	}
	return { labels, reviveStates };
}

/** A Function, AsyncFunction, scope or Map a heap holds for the parked subagent. */
interface ParkedHolder {
	readonly node: number;
	/** How it holds the parked subagent's objects, or how they hold it. */
	readonly via: string;
}

/** `node` as a holder's kind: a closure's name, a scope with its variables, or a table's class. */
function holderKind(graph: HeapGraph, node: number): string {
	if (!isRunScope(graph, node)) return graph.name(node);
	const variables = graph
		.edges(node)
		.filter(edge => edge.type === "context")
		.map(edge => edge.name);
	return `JSLexicalEnvironment{${variables.join(", ")}}`;
}

/** One step of a path, by the edge's kind: `.property`, `{variable}`, `[]` for an element, `<scope>` otherwise. */
function edgeStep(type: string, name: string): string {
	return type === "property" ? `.${name}` : type === "context" ? `{${name}}` : type === "element" ? "[]" : "<scope>";
}

/**
 * The closures and scopes that capture the parked subagent's objects: every call scope whose variables reach one
 * (directly, or through plain objects, as `{ reviver, state }` holds a revive state), its inner scopes, and every
 * closure that runs in one of them. Module and global scopes hold module-level names, made by no run.
 */
function capturingHolders(graph: HeapGraph, labels: ReadonlyMap<number, string>): ParkedHolder[] {
	const found: ParkedHolder[] = [];
	const seen = new Set(labels.keys());
	const reaches = new Map<number, string>(labels);
	let frontier = new Set(labels.keys());
	for (let depth = 0; depth < 4 && frontier.size > 0; depth++) {
		const next = new Set<number>();
		for (const [target, retainers] of graph.retainers(frontier)) {
			for (const { from, type, name } of retainers) {
				if (seen.has(from)) continue;
				const held = `${edgeStep(type, name)} → ${reaches.get(target)}`;
				if (isRunScope(graph, from) || isRunClosure(graph, from)) {
					seen.add(from);
					found.push({ node: from, via: `captures ${held}` });
					reaches.set(from, holderKind(graph, from));
					// A scope's closures and inner scopes keep it; a closure's holders are found by the other walk.
					if (isRunScope(graph, from)) next.add(from);
				} else if (isContainer(graph, from) && depth < 2) {
					seen.add(from);
					reaches.set(from, `${graph.name(from)}${held}`);
					next.add(from);
				}
			}
		}
		frontier = next;
	}
	return found;
}

/**
 * The closures, scopes and tables the parked subagent's objects hold: walked from them through plain objects and
 * arrays, into each closure a run made and the scopes it keeps, but not into an instance of a named class (a
 * shared service the subagent references), a table, or a module-level function (made by no run).
 */
function heldHolders(graph: HeapGraph, labels: ReadonlyMap<number, string>): ParkedHolder[] {
	const found: ParkedHolder[] = [];
	const seen = new Set(labels.keys());
	const queue = [...labels].map(([node, path]) => ({ node, path }));
	for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
		for (const edge of graph.edges(next.node)) {
			if (seen.has(edge.to)) continue;
			const intoScope = edge.type === "internal" && isRunScope(graph, edge.to);
			if (edge.type !== "property" && edge.type !== "element" && edge.type !== "context" && !intoScope) continue;
			const to = edge.to;
			const path = `${next.path}${edgeStep(edge.type, edge.name)}`;
			if (isRunClosure(graph, to) || isRunScope(graph, to)) {
				seen.add(to);
				found.push({ node: to, via: `held by ${path}` });
				queue.push({ node: to, path: holderKind(graph, to) });
			} else if (isTable(graph, to)) {
				seen.add(to);
				found.push({ node: to, via: `held by ${path}` });
			} else if (isContainer(graph, to)) {
				seen.add(to);
				queue.push({ node: to, path });
			}
		}
	}
	return found;
}

/** What one heap holds for the parked subagent: each holder's kind, how it is held, and what it reaches. */
interface ThreadWalk {
	readonly thread: string;
	readonly reviveStates: number;
	readonly holders: readonly string[];
}

function walkParked(thread: string, graph: HeapGraph, agentId: string): ThreadWalk {
	const { labels, reviveStates } = parkedAnchors(graph, agentId);
	const byNode = new Map<number, string>();
	for (const holder of [...capturingHolders(graph, labels), ...heldHolders(graph, labels)]) {
		byNode.set(holder.node, byNode.has(holder.node) ? `${byNode.get(holder.node)}; ${holder.via}` : holder.via);
	}
	const paths = graph.retainerPaths(
		[...byNode.keys()],
		node => labels.has(node) || isNamedHolder(graph, node),
		6,
		node => labels.get(node) ?? graph.name(node),
	);
	const holders = [...byNode].map(([node, via]) => `${holderKind(graph, node)} ← ${paths.get(node) ?? "?"} (${via})`);
	return { thread, reviveStates, holders: holders.sort() };
}

function walkReport(walks: readonly ThreadWalk[]): string {
	const lines = [
		"what each heap holds for the parked subagent (none expected), as `kind ← retainer path (how it holds it)`;",
		"a path that starts at `(type name)` starts at an object only a table holds:",
	];
	for (const walk of walks) {
		lines.push(`  ${walk.thread}: ${walk.holders.length} holder(s), ${walk.reviveStates} revive state(s)`);
		for (const holder of walk.holders) lines.push(`    ${holder}`);
	}
	return lines.join("\n");
}

/** String node kinds: a flat string, a rope, or a slice. */
const STRING_KINDS: Readonly<Record<string, true>> = {
	string: true,
	"concatenated string": true,
	"sliced string": true,
};

/**
 * The strings of `graph` that carry the marker `marker` builds, each by its retainer path: every string longer than
 * the marker that holds it (each string made from the marker is longer; the marker alone carries nothing). The marker
 * is built after the snapshot, so the count's own copy is not in it. A snapshot with no string text to search is an
 * error, never no strings.
 */
function markedStrings(thread: string, graph: HeapGraph, marker: () => string): string[] {
	let text: string | undefined;
	let searched = 0;
	const nodes = graph.stringNodes(candidate => {
		text ??= marker();
		if (candidate !== "") searched++;
		return candidate.length > text.length && candidate.includes(text);
	});
	if (searched === 0) throw new Error(`${thread}: the heap snapshot has no string text to search`);
	const paths = graph.retainerPaths(nodes, node => isNamedHolder(graph, node));
	return nodes.map(node => paths.get(node) ?? "?").sort();
}

/**
 * The entries naming the parked subagent in `graph`, read apart from its payload: every object whose `agentId` is
 * `agentId`, as its class and its properties that hold a heap value, a string by its text (a small integer, as an
 * adoption's token, is no heap value).
 */
function ledgerEntries(graph: HeapGraph, agentId: string): string[] {
	return graph
		.objectsWithStringProperty("agentId", agentId)
		.map(node => {
			const fields = graph
				.edges(node)
				.filter(edge => edge.type === "property")
				.map(edge => {
					const value = STRING_KINDS[graph.type(edge.to)]
						? JSON.stringify(graph.name(edge.to))
						: `${graph.type(edge.to)} ${graph.name(edge.to)}`;
					return `${edge.name}: ${value}`;
				})
				.sort();
			return `${graph.name(node)}{${fields.join(", ")}}`;
		})
		.sort();
}

/**
 * What one heap holds of the parked subagent: the walk's holders and revive states, the strings carrying its run's
 * payload, how many strings carry the control marker (1: the string the case holds there, in a snapshot that shows
 * string text), and its ledger entries.
 */
interface ParkedLook extends ThreadWalk {
	readonly payload: readonly string[];
	readonly control: number;
	readonly ledger: readonly string[];
}

function lookAtParked(thread: string, graph: HeapGraph, agentId: string): ParkedLook {
	return {
		...walkParked(thread, graph, agentId),
		payload: markedStrings(thread, graph, payloadMarker),
		control: markedStrings(thread, graph, controlMarker).length,
		ledger: ledgerEntries(graph, agentId),
	};
}

/** A heap snapshot of this thread, after full collections. */
async function mainSnapshot(): Promise<V8HeapSnapshot> {
	await collectGarbage();
	return takeV8HeapSnapshot();
}

/** {@link walkReport}, then each heap's strings carrying the parked run's payload, by retainer path. */
function lookReport(looks: readonly ParkedLook[]): string {
	const lines = [
		walkReport(looks),
		"the strings carrying the parked run's payload (none expected), by retainer path:",
	];
	for (const look of looks) {
		lines.push(`  ${look.thread}: ${look.payload.length} string(s), ${look.control} control string(s)`);
		for (const holder of look.payload) lines.push(`    ${holder}`);
	}
	return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Setup
// ─────────────────────────────────────────────────────────────────────────────

const AGENT: AgentDefinition = {
	name: "task",
	description: "busy worker park test agent",
	systemPrompt: `You are a test agent (${AGENT_MARKER}).`,
	source: "bundled",
	tools: ["read"],
};

let root: string;
let cwd: string;
let savedEnv: Record<string, string | undefined> = {};
let server: ParkModelServer;
let pool: SubagentWorkerPool;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let settings: Settings;
let jobs: AsyncJobManager;
let eventBus: EventBus;
/** Each case's own resources, each added as it is taken; teardown releases them newest first, each on its own. */
const cleanups = new Cleanups();

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
	} else {
		process.env[key] = value;
		Bun.env[key] = value;
	}
}

/** Settings of the test's runs, with `overrides` on top; `idleTtlMs` 0 parks only on the test's own `park`. */
function isolatedSettings(idleTtlMs: number, overrides: Readonly<Record<string, unknown>> = {}): Settings {
	return Settings.isolated({
		"task.agentIdleTtlMs": idleTtlMs,
		"task.completionProbe": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		"async.enabled": true,
		modelRoles: { default: MODEL },
		...overrides,
	});
}

/** A pool that sends every run to its one worker, started on `fixture` (a test fixture over the real entry). */
function workerPool(fixture: string, idleMs: number): SubagentWorkerPool {
	return new SubagentWorkerPool({
		maxWorkers: () => 1,
		idleMs,
		hostsOnMain: false,
		worker: { initTimeoutMs: 60_000, entry: new URL(`../fixtures/${fixture}`, import.meta.url) },
	});
}

/** Replace the test's pool, before it started a worker, with `next`. */
function usePool(next: SubagentWorkerPool): void {
	pool.dispose();
	pool = next;
	setSubagentWorkerPoolForTests(next);
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-busy-worker-park-"));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	cwd = path.join(root, "work");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	// Workers read these at start-up, so set them before the pool spawns any.
	setEnv("HOME", home);
	setEnv("PI_CODING_AGENT_DIR", agentDir);
	setEnv("OMP_PROFILE", undefined);
	setEnv("PI_PROFILE", undefined);
	__resetDirsFromEnvForTests();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();

	server = new ParkModelServer();
	const modelsPath = await server.writeModelsYml(agentDir);
	authStorage = createInMemoryAuthStorage();
	modelRegistry = new ModelRegistry(authStorage, modelsPath);
	await modelRegistry.refresh();
	settings = isolatedSettings(0);
	jobs = new AsyncJobManager({ maxRunningJobs: 4 });
	eventBus = new EventBus();
	pool = workerPool("subagent-heap-worker.ts", 600_000);
	setSubagentWorkerPoolForTests(pool);
}, HOOK_TIMEOUT_MS);

afterEach(
	() =>
		runEach([
			() => cleanups.run(),
			() => AgentLifecycleManager.global().dispose(),
			() => setSubagentWorkerPoolForTests(undefined),
			() => pool.dispose(),
			() => server.stop(),
			() => jobs.dispose({ timeoutMs: 1_000 }),
			() => AgentLifecycleManager.resetGlobalForTests(),
			() => AgentRegistry.resetGlobalForTests(),
			() => IrcBus.resetGlobalForTests(),
			() => authStorage.close(),
			() => AgentStorage.close(),
			() => closeModelCache(),
			() => {
				for (const key of ENV_KEYS) setEnv(key, savedEnv[key]);
				__resetDirsFromEnvForTests();
			},
			() => removeWithRetries(root),
		]),
	HOOK_TIMEOUT_MS,
);

function runOptions(name: string, extra: Partial<ExecutorOptions> = {}): ExecutorOptions {
	return {
		cwd,
		agent: AGENT,
		task: taskOf(name),
		index: 0,
		id: name,
		description: `busy worker park ${name}`,
		modelOverride: MODEL,
		structured: false,
		settings,
		authStorage,
		modelRegistry,
		costGate: new CostGate(settings, 0, () => {}),
		asyncJobManager: jobs,
		eventBus,
		artifactsDir: path.join(root, "artifacts"),
		enableLsp: false,
		enableMCP: false,
		taskDepth: 0,
		...extra,
	};
}

/** Send `name` its follow-up; it answers `remembered <name>` from its earlier messages. */
async function followUp(name: string): Promise<string> {
	const result = await runSubagentFollowUpTurn({
		id: name,
		agent: AGENT,
		message: followUpOf(name),
		structured: false,
		storeMaskCwd: cwd,
	});
	return result.error ?? result.output;
}

/**
 * Cold revives go through the persisted factory a real main-thread root session hands main's lifecycle; given
 * `mcpManager`, the revived agents use that manager, as a host that keeps MCP per session hands it over.
 */
function installColdReviver(mcpManager?: MCPManager): void {
	const model = modelRegistry.find("fake", "fake-model");
	if (!model) throw new Error("fake model missing from the main registry");
	const agent = new Agent({ initialState: { model, systemPrompt: ["root"], tools: [] }, convertToLlm });
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(cwd),
		settings,
		modelRegistry,
		agentId: MAIN_AGENT_ID,
	});
	cleanups.add(() => session.dispose());
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		createPersistedSubagentReviverFactory({
			session,
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			eventBus,
			...(mcpManager ? { mcpManager: () => mcpManager } : {}),
		}),
		() => 0,
	);
}

/** Run `name` to its answer on the pool's worker, then park it; returns the worker that hosted it. */
async function runAndPark(name: string): Promise<SubagentWorker> {
	const result = await runSubprocess(runOptions(name));
	expect(result.output).toBe(answerOf(name));
	const worker = pool.forThread(mirrorOf(name).home);
	if (!worker) throw new Error(`the worker of ${name} is not in the pool`);
	await AgentLifecycleManager.global().park(name);
	expect(AgentRegistry.global().get(name)?.status).toBe("parked");
	return worker;
}

/**
 * Run `name` on the pool's one worker while a main-thread listener watches its mirror, then let its idle time
 * park it; returns that worker and how many events the listener saw. The run carries the payload: its task and the
 * text of its one tool result, a read of {@link PAYLOAD_FILE}, carry {@link payloadMarker}, and it answers only once
 * that read gave the payload. Its own frame holds the mirror, so nothing here keeps it once it returns.
 */
async function runWatchedAndPark(name: string): Promise<{ worker: SubagentWorker; events: number }> {
	const payloadFile = path.join(cwd, PAYLOAD_FILE);
	await Bun.write(payloadFile, `${payloadMarker()}tool-result\n`);
	server.readsFirst(name, payloadFile);
	const gate = server.gate(name);
	const running = runSubprocess(runOptions(name, { task: `${taskOf(name)} ${payloadMarker()}task` }));
	await gate.held;
	const mirror = mirrorOf(name);
	const worker = pool.forThread(mirror.home);
	if (!worker) throw new Error(`the worker of ${name} is not in the pool`);
	let events = 0;
	const unwatch = mirror.subscribe(() => {
		events++;
	});
	gate.open();
	const result = await running;
	unwatch();
	expect(result.output).toBe(answerOf(name));
	await waitFor(() => AgentRegistry.global().get(name)?.status === "parked");
	// The park's dispose of the live session ends on the worker before the park settles.
	await AgentLifecycleManager.global().park(name);
	return { worker, events };
}

/** A main-thread MCP manager over two lazy-loader servers, `alpha` and `beta`; teardown disconnects it. */
async function connectLazyLoaders(): Promise<MCPManager> {
	const manager = new MCPManager(cwd);
	cleanups.add(() => manager.disconnectAll());
	// No startup deadline: a server still starting would leave its loader out of the run's tools.
	await manager.connectServers(
		{
			alpha: { type: "stdio", command: process.execPath, args: [LAZY_LOADER_MCP] },
			beta: { type: "stdio", command: process.execPath, args: [LAZY_LOADER_MCP] },
		},
		{},
		undefined,
		0,
	);
	return manager;
}

/** `server/tool` of the tools among `tools` that a server added while a call to it ran ({@link LOADED_TOOL}). */
function loadedTools(tools: readonly { mcpServerName?: string; mcpToolName?: string }[]): string[] {
	return tools
		.filter(tool => tool.mcpToolName === LOADED_TOOL)
		.map(tool => `${tool.mcpServerName}/${tool.mcpToolName}`)
		.sort();
}

/** Call `server`'s loader as the owning session: the tool it adds is then in the owner's view alone. */
async function loadAsOwner(manager: MCPManager, server: string): Promise<void> {
	const loader = manager.getTools().find(tool => tool.mcpServerName === server && tool.mcpToolName === LOADER_TOOL);
	if (!loader) throw new Error(`expected ${server}/${LOADER_TOOL}`);
	await loader.execute(`owner-load-${server}`, {}, undefined, OWNER_CONTEXT);
}

/** The scoped tools `scope` sees once a follower reopens its view from `seed` (omitted: the owner's), then closes it. */
function reopenedFrom(manager: MCPManager, scope: string, seed?: string): string[] {
	const probe = followMCPTools(manager, { scope, seed });
	try {
		return loadedTools(probe.proxyTools());
	} finally {
		probe.dispose();
	}
}

/**
 * The scoped tools the MCP view of `id`'s live, worker-homed session sees in `manager`. That session's MCP tools are
 * the proxies its worker minted from this view, and each call resolves through it.
 */
function liveViewOf(manager: MCPManager, id: string): string[] {
	return loadedTools(manager.getTools(mirrorOf(id).sessionManager.getSessionId()));
}

/**
 * Where the view `scope` is in `manager` once its session is gone, read by reopening it as a revive would. The
 * first reopening is from the owner's view, which holds a tool `scope` never saw: a view in neither of the manager's
 * maps opens anew and sees exactly that tool; one still open ignores the seed and sees only its own grants; one left
 * only in a tool's set of viewers sees that tool as well. Each reopening closes the view again, so the second, from
 * an empty seed, finds no scoped tool unless something reopened the view since.
 */
function whereClosed(manager: MCPManager, scope: string): { fromOwner: string[]; fromEmptySeed: string[] } {
	const fromOwner = reopenedFrom(manager, scope);
	return { fromOwner, fromEmptySeed: reopenedFrom(manager, scope, EMPTY_SEED) };
}

/** Settings of a run whose scripted model calls MCP tools: top-level functions rather than `xd://` devices. */
function mcpSettings(): Settings {
	return isolatedSettings(0, { "tools.xdev": false });
}

/**
 * Run `name` on the pool's one worker until its one call to alpha's loader has given its MCP view the tool that
 * call added and the turn that would answer waits, then end the worker there, as a crash does, and wait for its
 * thread to stop. Returns the view's scope (the session's id), the scoped tools that view saw just before the crash,
 * and whether the run's result reported its worker lost. Its own frame holds the run's result, the mirror and the
 * worker, so nothing here keeps them once it returns.
 */
async function crashMidRun(
	name: string,
	manager: MCPManager,
	extra: Partial<ExecutorOptions> = {},
): Promise<{ scope: string; view: string[]; lost: boolean }> {
	server.callsFirst(name, `mcp__alpha_${LOADER_TOOL}`);
	const answer = server.gate(name);
	const running = runSubprocess(runOptions(name, { enableMCP: true, mcpManager: manager, ...extra }));
	await Promise.race([
		answer.held,
		running.then(result => {
			throw new Error(`${name}'s run ended before its answering turn: ${result.error ?? result.output}`);
		}),
	]);
	const mirror = mirrorOf(name);
	const worker = pool.forThread(mirror.home);
	if (!worker) throw new Error(`the worker of ${name} is not in the pool`);
	const scope = mirror.sessionManager.getSessionId();
	const view = loadedTools(manager.getTools(scope));
	worker.terminate("worker crashed: boom");
	const lost = (await running).workerLost === true;
	answer.open();
	// Until the thread has stopped, main holds the agent's park in flight (`parkUntil`).
	await worker.ended;
	return { scope, view, lost };
}

/** Named in `test/fixtures/subagent-unpublished-hook.ts`: the agent whose session's construction ends its worker. */
const UNPUBLISHED_AGENT = "Unpublished";
/** Named in `test/fixtures/subagent-unpublished-hook.ts`, which posts that session's scope on it. */
const UNPUBLISHED_CHANNEL = "omp-test-subagent-unpublished";

function isUnpublishedScope(value: unknown): value is SubagentUnpublishedScope {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "scope") === "string";
}

/**
 * Spawn {@link UNPUBLISHED_AGENT} on the pool's one worker, started on the unpublished hook's fixture: the spawn
 * opens the agent's MCP view on main, then the hook ends the worker while the agent's session is constructed, before
 * main hears of that session. Returns the view's scope (the hook posts it), whether main's registry ever held a
 * session for the agent, and whether the run's result reported its worker lost.
 */
async function crashBeforePublish(manager: MCPManager): Promise<{ scope: string; attached: boolean; lost: boolean }> {
	const channel = new BroadcastChannel(UNPUBLISHED_CHANNEL);
	cleanups.add(() => channel.close());
	const posted = Promise.withResolvers<string>();
	channel.onmessage = event => {
		if (isUnpublishedScope(event.data)) posted.resolve(event.data.scope);
	};
	let attached = false;
	cleanups.add(
		AgentRegistry.global().onChange(event => {
			if (event.ref.id === UNPUBLISHED_AGENT && event.ref.session) attached = true;
		}),
	);
	const result = await runSubprocess(runOptions(UNPUBLISHED_AGENT, { enableMCP: true, mcpManager: manager }));
	return { scope: await posted.promise, attached, lost: result.workerLost === true };
}

/**
 * Run `name` on the pool's one worker, its one call to alpha's loader giving its MCP view the tool that call added,
 * then park it, and end the worker as main sets it `parked`, before the park's dispose of its session reaches the
 * worker, as a crash during that dispose does; then wait for the worker's thread to stop. Returns the view's scope
 * (the session's id) and, from just before the park, the scoped tools that view saw.
 */
async function crashDuringPark(name: string, manager: MCPManager): Promise<{ scope: string; view: string[] }> {
	server.callsFirst(name, `mcp__alpha_${LOADER_TOOL}`);
	const result = await runSubprocess(runOptions(name, { enableMCP: true, mcpManager: manager }));
	expect(result.error ?? result.output).toBe(answerOf(name));
	const mirror = mirrorOf(name);
	const worker = pool.forThread(mirror.home);
	if (!worker) throw new Error(`the worker of ${name} is not in the pool`);
	const scope = mirror.sessionManager.getSessionId();
	const view = loadedTools(manager.getTools(scope));
	const stopWatching = AgentRegistry.global().onChange(event => {
		if (event.type === "status_changed" && event.ref.id === name && event.ref.status === "parked") {
			worker.terminate("worker crashed: boom");
		}
	});
	try {
		await AgentLifecycleManager.global().park(name);
	} finally {
		stopWatching();
	}
	await worker.ended;
	return { scope, view };
}

/** `id`'s registry record as plain data, so the caller's frame keeps no reference to the record itself. */
function recordFacts(id: string): { status: string | undefined; mcpToolGrants: unknown } {
	const ref = AgentRegistry.global().get(id);
	return { status: ref?.status, mcpToolGrants: ref?.history?.mcpToolGrants };
}

/** `id`'s status in main's registry. */
function statusOf(id: string): string | undefined {
	return AgentRegistry.global().get(id)?.status;
}

/** Named in `test/fixtures/subagent-session-fault-hook.ts`, which listens on it in each worker. */
const SESSION_FAULT_CHANNEL = "omp-test-subagent-session-fault";
/** The in-place edit a worker-homed subagent owes the rewrite of. */
const OWED_EDIT = `omp-test-owed-edit-${SCRIPT_ID}`;

/** Have the one live worker apply `fault` to the subagent it hosts; see the session fault hook. */
async function sessionFault(fault: SubagentSessionFault): Promise<SubagentSessionFaultAnswer> {
	const channel = new BroadcastChannel(SESSION_FAULT_CHANNEL);
	try {
		const answer = Promise.withResolvers<SubagentSessionFaultAnswer>();
		channel.onmessage = event => answer.resolve(event.data);
		channel.postMessage(fault);
		return await answer.promise;
	} finally {
		channel.close();
	}
}

/**
 * Main's word of a worker-homed agent's session, read late, as a loaded main thread reads it: from the agent's next
 * `idle` on ({@link MirrorLag.holdFromNextIdle}), the agent's status changes and its mirror's patches
 * (`ircWakesPending` among them) wait here until released, each kind in the order it came.
 */
interface MirrorLag {
	holdFromNextIdle(): void;
	/** Apply the held `idle` changes: main reads the agent idle, and its idle TTL starts. */
	releaseIdle(): void;
	/** Apply every held status change, and hold no more. */
	releaseStatuses(): void;
	/** Apply every held patch; with `keepHolding`, go on holding the ones that come later. */
	releasePatches(keepHolding?: boolean): void;
	/**
	 * Run the next owed write of the agent's session (`writeOwedTranscript`, which a park makes before it commits) as
	 * `handler`, given the real write. Resolves once the park that asked for it acted on its outcome.
	 */
	onOwedWrite(handler: (write: () => Promise<void>) => Promise<void>): Promise<void>;
}

/** {@link MirrorLag} for the agent `id`; teardown puts main's registry and mirrors back. */
function lagMirror(id: string): MirrorLag {
	const registry = AgentRegistry.global();
	const setStatus = registry.setStatus.bind(registry);
	const { applyPatch, writeOwedTranscript } = RemoteAgentSession.prototype;
	let armed = false;
	let holdStatuses = false;
	let holdPatches = false;
	let statuses: { idle: boolean; apply: () => void }[] = [];
	let patches: (() => void)[] = [];
	let owedWrite:
		| { handler: (write: () => Promise<void>) => Promise<void>; acted: PromiseWithResolvers<void> }
		| undefined;
	registry.setStatus = (agentId, status, expected) => {
		if (agentId === id && armed && status === "idle") {
			armed = false;
			holdStatuses = true;
			holdPatches = true;
		}
		if (agentId !== id || !holdStatuses) return setStatus(agentId, status, expected);
		statuses.push({ idle: status === "idle", apply: () => void setStatus(agentId, status, expected) });
		return true;
	};
	RemoteAgentSession.prototype.applyPatch = function (this: RemoteAgentSession, patch) {
		if (this.agentId !== id || !holdPatches) return applyPatch.call(this, patch);
		patches.push(() => applyPatch.call(this, patch));
	};
	RemoteAgentSession.prototype.writeOwedTranscript = function (this: RemoteAgentSession) {
		const write = () => writeOwedTranscript.call(this);
		const next = this.agentId === id ? owedWrite : undefined;
		if (!next) return write();
		owedWrite = undefined;
		const outcome = next.handler(write);
		// Taken after the park's own await of `outcome`, so it runs once the park acted on that outcome.
		queueMicrotask(() => void outcome.then(next.acted.resolve, () => next.acted.resolve()));
		return outcome;
	};
	cleanups.add(() => {
		Reflect.deleteProperty(registry, "setStatus");
		RemoteAgentSession.prototype.applyPatch = applyPatch;
		RemoteAgentSession.prototype.writeOwedTranscript = writeOwedTranscript;
	});
	return {
		holdFromNextIdle: () => {
			armed = true;
		},
		releaseIdle: () => {
			const idle = statuses.filter(held => held.idle);
			statuses = statuses.filter(held => !held.idle);
			for (const held of idle) held.apply();
		},
		releaseStatuses: () => {
			holdStatuses = false;
			for (const held of statuses.splice(0)) held.apply();
		},
		releasePatches: (keepHolding = false) => {
			holdPatches = keepHolding;
			const held = patches;
			patches = [];
			for (const apply of held) apply();
		},
		onOwedWrite: handler => {
			const acted = Promise.withResolvers<void>();
			owedWrite = { handler, acted };
			return acted.promise;
		},
	};
}

/** What the busy-worker cases read of `Parked`, parked on the pool's one worker while that worker still runs `Busy`. */
interface ParkedBesideBusy {
	readonly worker: SubagentWorker;
	/** How many events a main-thread listener saw on `Parked`'s mirror while it ran. */
	readonly events: number;
	/** Whether the worker was alive and `Busy` still running once both heaps were read. */
	readonly stillHosting: boolean;
	readonly main: ParkedLook;
	readonly inWorker: ParkedLook;
}

/**
 * Hold `Busy` in its model call on the pool's one worker, run `Parked` there and let its idle time park it, then read
 * each thread's heap for `Parked` while the worker still runs `Busy`, and only then let `Busy` answer. `Busy` is a
 * one-shot helper, which has no revive state, so each revive state the worker holds is `Parked`'s.
 */
async function parkBesideBusy(): Promise<ParkedBesideBusy> {
	settings = isolatedSettings(PARK_TTL_MS);
	const busy = server.gate("Busy");
	const busyRun = runSubprocess(runOptions("Busy", { keepAlive: false }));
	await busy.held;
	const { worker, events } = await runWatchedAndPark("Parked");
	expect(mirrorOf("Busy").home).toBe(worker.threadId);

	// The one string carrying the control marker in each heap: held here through main's snapshots, and by each
	// snapshot request to the worker through that snapshot.
	const control = `Control ${controlMarker()}`;
	const main = lookAtParked("main", new HeapGraph(await mainSnapshot()), "Parked");
	const file = path.join(root, "worker.heapsnapshot");
	const inWorker = lookAtParked(
		"worker",
		new HeapGraph(await workerSnapshot(worker.threadId, file, control)),
		"Parked",
	);
	const stillHosting = worker.alive && AgentRegistry.global().get("Busy")?.status === "running";
	// Read after every snapshot, so that this frame held the control string through each; `control: 1` checks it.
	const _controlHeld = control.endsWith(controlMarker());

	busy.open();
	expect((await busyRun).output).toBe(answerOf("Busy"));
	return { worker, events, stillHosting, main, inWorker };
}

describe("a worker-homed subagent parked while its worker hosts another", () => {
	it(
		"keeps no closure and no text of a parked subagent's run in either thread while its worker hosts another, and revives it on a follow-up",
		async () => {
			// If this regresses, every subagent that parks while its worker still runs another keeps, until that
			// worker exits, a reviver closure, its ledger entry and its drop hook on main and a reviver closure
			// over its whole revive state on the worker, or a copy of its transcript or its tool results in either
			// thread.
			const { worker, events, stillHosting, main, inWorker } = await parkBesideBusy();
			const answer = await followUp("Parked");
			const facts = ({ holders, payload, control: strings, ledger }: ParkedLook) => ({
				holders,
				payload,
				control: strings,
				ledger,
			});
			expect(
				{
					watched: events > 0,
					stillHosting,
					reviveStateInWorker: inWorker.reviveStates > 0,
					main: facts(main),
					worker: facts(inWorker),
					answer,
				},
				lookReport([main, inWorker]),
			).toEqual({
				watched: true,
				stillHosting: true,
				reviveStateInWorker: true,
				// Main keeps the adoption as plain data naming the worker and the agent (its token is a small integer).
				main: {
					holders: [],
					payload: [],
					control: 1,
					ledger: [`Object{agentId: "Parked", threadId: ${JSON.stringify(worker.threadId)}}`],
				},
				// The worker keeps the revive state in its table, by the adoption's token.
				worker: {
					holders: [],
					payload: [],
					control: 1,
					ledger: ['Object{agentId: "Parked", revive: object Object}'],
				},
				answer: "remembered Parked",
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"finds a parked run's tool result that its worker keeps out of the walk's sight, through the holder that keeps it",
		async () => {
			// If this regresses, the case above passes while a thread still keeps the parked run's text outside the
			// subagent's own objects: its payload check no longer sees such a copy. The worker here starts on a
			// fixture that keeps every tool result in a module-level array, `keptToolResults`, which nothing of the
			// subagent's references, so the walk finds no holder and the payload check must find the text there.
			usePool(workerPool("subagent-payload-keeper-worker.ts", 600_000));
			const { stillHosting, inWorker } = await parkBesideBusy();
			expect(
				{
					stillHosting,
					holders: inWorker.holders,
					payloadFound: inWorker.payload.length > 0,
					payloadOutsideKeeper: inWorker.payload.filter(holder => !holder.includes("keptToolResults")),
				},
				lookReport([inWorker]),
			).toEqual({ stillHosting: true, holders: [], payloadFound: true, payloadOutsideKeeper: [] });
		},
		TEST_TIMEOUT_MS,
	);
});

describe("a worker-homed adoption across its worker's life", () => {
	it(
		"holds the worker from its idle exit while a revive runs on it",
		async () => {
			// If this regresses, a follow-up to a subagent parked on an idle worker loses its revive whenever the
			// revive takes longer than the worker's idle time: the pool stops the worker under it.
			usePool(workerPool("subagent-stall-worker.ts", HELD_IDLE_MS));
			const worker = await runAndPark("Held");
			// The worker hosts nothing now, so its idle exit is due in HELD_IDLE_MS. The revive the follow-up asks
			// for waits on the worker's thread for longer than that; held from its idle exit, the worker lives on.
			await stallWorker(HELD_STALL_MS);
			const answer = await followUp("Held");
			expect({ answer, home: mirrorOf("Held").home, exitReason: worker.exitReason }).toEqual({
				answer: "remembered Held",
				home: worker.threadId,
				exitReason: undefined,
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"revives cold when the worker exited before the revive reached it",
		async () => {
			// If this regresses, a follow-up that comes as its worker stops idle calls into the dead worker and
			// fails, though the subagent's transcript can revive it cold.
			usePool(workerPool("subagent-heap-worker.ts", IDLE_EXIT_MS));
			installColdReviver();
			const worker = await runAndPark("Raced");
			// The worker stops once it has hosted nothing for IDLE_EXIT_MS. The follow-up is asked as it stops, from
			// the pool's exit listener: the revive reaches the subagent's adoption only after its worker exited.
			const answered = Promise.withResolvers<string>();
			cleanups.add(
				pool.onWorkerExit(exited => {
					if (exited === worker) followUp("Raced").then(answered.resolve, answered.reject);
				}),
			);
			const answer = await answered.promise;
			expect({
				answer,
				exitReason: worker.exitReason,
				movedOff: mirrorOf("Raced").home !== worker.threadId,
			}).toEqual({ answer: "remembered Raced", exitReason: "idle", movedOff: true });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"drops the warm revive of every adoption that names an exited worker, and the next follow-up revives cold",
		async () => {
			// If this regresses, a subagent parked on a worker that has since died keeps a warm revive into that
			// worker: its next follow-up calls a dead worker and fails instead of reviving from its transcript.
			const names = ["First", "Second"];
			const workers = [await runAndPark("First"), await runAndPark("Second")];
			const [worker] = workers;
			if (!worker) throw new Error("no worker hosted the subagents");
			worker.terminate("worker crashed: boom");
			// No warm revive is left: without a cold reviver, neither subagent can be revived.
			const lifecycle = AgentLifecycleManager.global();
			const refusals = await Promise.all(
				names.map(name =>
					lifecycle.ensureLive(name).then(
						() => "revived",
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					),
				),
			);
			installColdReviver();
			const answers = [await followUp("First"), await followUp("Second")];
			expect({
				oneWorker: workers[1] === worker,
				warmRevivesLeft: refusals.filter(refusal => !refusal.includes("no reviver registered")),
				answers,
				movedOff: names.map(name => mirrorOf(name).home !== worker.threadId),
			}).toEqual({
				oneWorker: true,
				warmRevivesLeft: [],
				answers: ["remembered First", "remembered Second"],
				movedOff: [true, true],
			});
		},
		TEST_TIMEOUT_MS,
	);
});

describe("a worker that exits leaves only its subagents' records on main", () => {
	// If this regresses, a subagent whose worker exits (a crash, say) keeps its MCP tool view in main's manager until
	// its agent's next revive, and for the rest of the process when the agent is never revived. If the view closes but
	// its grants miss the agent's record, the agent's revive opens the view from its seed and loses the tools its own
	// calls loaded.

	it(
		"(a) a crash mid-run parks a subagent with a session file, closes its MCP view and keeps its grants on its record",
		async () => {
			settings = mcpSettings();
			const manager = await connectLazyLoaders();
			const { scope, ...beforeExit } = await crashMidRun("Crashed", manager);
			// The owner loads beta's tool only now, so the subagent's view never saw it.
			await loadAsOwner(manager, "beta");
			const afterExit = {
				record: recordFacts("Crashed"),
				view: whereClosed(manager, scope),
			};
			await collectGarbage();
			const main = walkParked("main", new HeapGraph(takeV8HeapSnapshot()), "Crashed");
			expect({ beforeExit, afterExit, main: main.holders }, walkReport([main])).toEqual({
				beforeExit: { view: [ALPHA_LOADED], lost: true },
				afterExit: {
					record: {
						status: "parked",
						mcpToolGrants: [
							{ server: "alpha", tool: LOADED_TOOL, entry: expect.any(Number), issuer: expect.any(String) },
						],
					},
					view: { fromOwner: [BETA_LOADED], fromEmptySeed: [] },
				},
				main: [],
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"(b) a crash mid-run aborts a subagent with no session file and closes its MCP view",
		async () => {
			settings = mcpSettings();
			const manager = await connectLazyLoaders();
			// No artifacts directory: the subagent's session lives in memory, with no file to revive it from.
			const { scope, ...beforeExit } = await crashMidRun("Unfiled", manager, {
				artifactsDir: undefined,
			});
			await loadAsOwner(manager, "beta");
			expect({
				beforeExit,
				afterExit: {
					status: recordFacts("Unfiled").status,
					view: whereClosed(manager, scope),
				},
			}).toEqual({
				beforeExit: { view: [ALPHA_LOADED], lost: true },
				afterExit: { status: "aborted", view: { fromOwner: [BETA_LOADED], fromEmptySeed: [] } },
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"(c) a crash after a spawn opened its MCP view, before main heard of its session, closes that view",
		async () => {
			usePool(workerPool("subagent-unpublished-worker.ts", 600_000));
			settings = mcpSettings();
			const manager = await connectLazyLoaders();
			const { scope, ...beforeExit } = await crashBeforePublish(manager);
			await loadAsOwner(manager, "beta");
			expect({
				beforeExit,
				afterExit: {
					status: recordFacts(UNPUBLISHED_AGENT).status,
					view: whereClosed(manager, scope),
				},
			}).toEqual({
				beforeExit: { attached: false, lost: true },
				afterExit: { status: "parked", view: { fromOwner: [BETA_LOADED], fromEmptySeed: [] } },
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"(d) a crash during a park's dispose closes the parked subagent's MCP view and keeps its grants on its record",
		async () => {
			settings = mcpSettings();
			const manager = await connectLazyLoaders();
			const { scope, view } = await crashDuringPark("Parking", manager);
			await loadAsOwner(manager, "beta");
			expect({
				beforePark: { view },
				afterExit: { record: recordFacts("Parking"), view: whereClosed(manager, scope) },
			}).toEqual({
				beforePark: { view: [ALPHA_LOADED] },
				afterExit: {
					record: {
						status: "parked",
						mcpToolGrants: [
							{ server: "alpha", tool: LOADED_TOOL, entry: expect.any(Number), issuer: expect.any(String) },
						],
					},
					view: { fromOwner: [BETA_LOADED], fromEmptySeed: [] },
				},
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"(e) a subagent parked, revived warm, crashed and revived cold keeps the MCP tool its own view loaded, and no tool only the owner loaded",
		async () => {
			// If this regresses, a subagent revived from its transcript after its worker died, once revived warm on
			// that worker, comes back without the MCP tool its own call loaded, or with one only another session
			// loaded, so it holds other tools than those it ran with.
			//
			// Not proved here, nor by any case: this design leaves a window between the close of a worker session's
			// view on main and the write of that view's grants onto its agent's record, which reaches main as a
			// separate call. A crash inside it leaves no view open and a record with the grants of an earlier close,
			// or none, and a cold revive reopens the view from those. Nor does this sequence isolate the exit hook's
			// write of the grants: at the crash the record still holds the same grants from the park. Cases (a) and
			// (d) prove that write.
			settings = mcpSettings();
			const manager = await connectLazyLoaders();
			server.callsFirst("Revived", `mcp__alpha_${LOADER_TOOL}`);
			const result = await runSubprocess(runOptions("Revived", { enableMCP: true, mcpManager: manager }));
			const worker = pool.forThread(mirrorOf("Revived").home);
			if (!worker) throw new Error("the worker of Revived is not in the pool");
			const ran = { answer: result.error ?? result.output, view: liveViewOf(manager, "Revived") };
			await AgentLifecycleManager.global().park("Revived");
			// While the subagent is parked, the owner loads beta's tool: the subagent's view never saw it.
			await loadAsOwner(manager, "beta");
			// No cold reviver yet: only the adoption on its worker can revive the subagent.
			const warm = { answer: await followUp("Revived"), view: liveViewOf(manager, "Revived") };
			installColdReviver(manager);
			// The worker ends with the revived session open on it, as a crash ends it.
			worker.terminate("worker crashed: boom");
			await worker.ended;
			const cold = {
				answer: await followUp("Revived"),
				movedOff: mirrorOf("Revived").home !== worker.threadId,
				view: liveViewOf(manager, "Revived"),
			};
			expect({ ran, warm, cold }).toEqual({
				ran: { answer: answerOf("Revived"), view: [ALPHA_LOADED] },
				warm: { answer: "remembered Revived", view: [ALPHA_LOADED] },
				cold: { answer: "remembered Revived", movedOff: true, view: [ALPHA_LOADED] },
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"(f) a worker that ran a launch refused for a live agent's id exits and leaves that agent's MCP view open with every tool it saw",
		async () => {
			// If this regresses, a launch refused because a live agent on main owns its id, run on a worker, closes that
			// agent's MCP tool view, as it is refused or as its worker exits: the agent's later calls load tools its view
			// never sees, and its dispose hands no grants to its record.
			settings = mcpSettings();
			const manager = await connectLazyLoaders();
			const ownerId = "LiveOwner";
			/** The owner's session id, in its transcript's header: the scope of its MCP view. */
			const scope = "live-owner-session";
			const artifactsDir = path.join(root, "artifacts");
			await fs.mkdir(artifactsDir, { recursive: true });
			// The owner's transcript, where a launch of its id looks for its session.
			const sessionFile = path.join(artifactsDir, `${ownerId}.jsonl`);
			const header = { type: "session", version: 3, id: scope, timestamp: "2026-01-01T00:00:00.000Z", cwd };
			await Bun.write(sessionFile, `${JSON.stringify(header)}\n`);
			// (1) The owner is live on main, its view open with the tool its own call loaded.
			AgentRegistry.global().register({
				id: ownerId,
				displayName: "task",
				kind: "sub",
				session: { ...createSessionDefaults() } as unknown as AgentSession,
				sessionFile,
				status: "running",
			});
			const ownerView = followMCPTools(manager, { scope });
			cleanups.add(() => ownerView.dispose());
			/** Call `server`'s loader as the owner, through the proxies its view gives it. */
			const callAsOwner = async (server: string): Promise<void> => {
				const loader = createMCPProxyTools(manager, scope).find(
					tool => tool.mcpServerName === server && tool.mcpToolName === LOADER_TOOL,
				);
				if (!loader) throw new Error(`expected ${server}/${LOADER_TOOL} in the owner's view`);
				await loader.execute(`${scope}-load-${server}`, {}, undefined, OWNER_CONTEXT);
			};
			await callAsOwner("alpha");
			const before = { view: loadedTools(manager.getTools(scope)), record: recordFacts(ownerId) };
			// (2) A launch of the owner's id runs on the pool's one worker and is refused.
			const launched = await runSubprocess(runOptions(ownerId, { enableMCP: true, mcpManager: manager }));
			const [worker] = pool.workers();
			if (!worker) throw new Error("the worker of the refused launch is not in the pool");
			const afterLaunch = loadedTools(manager.getTools(scope));
			// (3) That worker exits, as a crash ends it.
			worker.terminate("worker crashed: boom");
			await worker.ended;
			// (4) The owner's view, then once the owner's next call loaded beta's tool, which only a view still open
			// takes, and the grants the owner's dispose hands on as it closes the view.
			const afterExit = { view: loadedTools(manager.getTools(scope)), record: recordFacts(ownerId) };
			await callAsOwner("beta");
			const afterNextCall = loadedTools(manager.getTools(scope));
			const grants = manager.closeToolScope(scope).map(({ server, tool }) => ({ server, tool }));
			expect({
				launched: {
					exitCode: launched.exitCode,
					refused: launched.error?.includes(`Agent "${ownerId}" is already owned by another session generation.`),
				},
				before,
				afterLaunch,
				afterExit,
				afterNextCall,
				grants,
			}).toEqual({
				launched: { exitCode: 1, refused: true },
				before: { view: [ALPHA_LOADED], record: { status: "running", mcpToolGrants: undefined } },
				afterLaunch: [ALPHA_LOADED],
				afterExit: { view: [ALPHA_LOADED], record: { status: "running", mcpToolGrants: undefined } },
				afterNextCall: [ALPHA_LOADED, BETA_LOADED],
				grants: [
					{ server: "alpha", tool: LOADED_TOOL },
					{ server: "beta", tool: LOADED_TOOL },
				],
			});
		},
		TEST_TIMEOUT_MS,
	);
});

describe("a worker-homed subagent's idle TTL against a follow-up that took its session", () => {
	it(
		"keeps the session of a follow-up turn that main's idle TTL raced, and parks the agent with its owed edit once it is idle again",
		async () => {
			// If this regresses, an idle TTL that read a worker-homed agent idle before main heard of a follow-up turn
			// that took its session parks the agent anyway once the session's owed write is done: the turn is cut off
			// and answers nothing. Or the TTL, backing off, never comes back, and an agent left idle stays unparked.
			usePool(workerPool("subagent-session-fault-worker.ts", 600_000));
			settings = isolatedSettings(PARK_TTL_MS);
			await runAndPark("Parked");
			const file = AgentRegistry.global().get("Parked")?.sessionFile;
			if (!file) throw new Error("expected Parked's transcript");
			const lag = lagMirror("Parked");

			// The idle TTL fires while the follow-up's turn waits on the model: main heard nothing of the turn until
			// the park's owed write, and hears of its IRC wake hold and `running` before that write answers.
			const turn = server.gateFollowUp("Parked");
			let parkedDuringTurn = false;
			const stopWatching = AgentRegistry.global().onChange(event => {
				if (event.ref.id === "Parked" && event.ref.status === "parked") parkedDuringTurn = true;
			});
			cleanups.add(stopWatching);
			lag.holdFromNextIdle();
			const racedPark = lag.onOwedWrite(async write => {
				lag.releasePatches();
				lag.releaseStatuses();
				await write();
			});
			const answering = followUp("Parked");
			await turn.held;
			lag.releaseIdle();
			await racedPark;
			// A park that went on has disposed the session: the turn is aborted, and its model answer never comes.
			if (statusOf("Parked") !== "parked") turn.open();
			const raced = { answer: await answering, parkedDuringTurn };
			stopWatching();
			expect(raced).toEqual({ answer: "remembered Parked", parkedDuringTurn: false });

			// The turn's end starts the idle TTL again, which parks the agent.
			await waitFor(() => statusOf("Parked") === "parked");
			await AgentLifecycleManager.global().park("Parked");

			// The idle TTL fires again before main heard of the next follow-up's turn, and the park's owed write outlasts
			// that whole turn: main hears the turn start and end while the park waits on the write, and hears the
			// session let go of its IRC wakes only after the park looked again. The park backs off with the agent idle;
			// only its own re-armed TTL can park the agent now, once the session owes an edit.
			const next = server.gateFollowUp("Parked");
			lag.holdFromNextIdle();
			const idlePark = lag.onOwedWrite(async write => {
				lag.releasePatches(true);
				lag.releaseStatuses();
				next.open();
				await waitFor(() => statusOf("Parked") === "idle");
				await write();
			});
			const answeringNext = followUp("Parked");
			await next.held;
			lag.releaseIdle();
			await idlePark;
			const afterBackOff = statusOf("Parked");
			const answer = await answeringNext;
			const { owed } = await sessionFault({ kind: "owe-edit", file, edit: OWED_EDIT, refusals: 0 });
			lag.releasePatches();
			const parkedOnceIdle = await waitFor(() => statusOf("Parked") === "parked", 30_000).then(
				() => true,
				() => false,
			);
			if (parkedOnceIdle) await AgentLifecycleManager.global().park("Parked");
			expect({
				answer,
				afterBackOff,
				owed,
				parkedOnceIdle,
				parkError: AgentRegistry.global().get("Parked")?.parkError,
				edited: (await Bun.file(file).text()).includes(OWED_EDIT),
			}).toEqual({
				answer: "remembered Parked",
				afterBackOff: "idle",
				owed: true,
				parkedOnceIdle: true,
				parkError: undefined,
				edited: true,
			});
		},
		TEST_TIMEOUT_MS,
	);
});
