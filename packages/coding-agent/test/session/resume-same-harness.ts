/**
 * The harness of the check that a partial resume gives the model and each reader what a full resume gives, on the
 * sessions of `resume-same-session.ts`: the services a Legion pod's plugins talk to (an Envoy listener stand-in on
 * loopback and a NATS server, named by the envoy.json the session reads), an SDK open of a session with memory off
 * or with Hindsight against a {@link FakeBank}, the ledger of every read past what the open holds, and the causes the
 * replay's oracles decide for `core.memory-transcript`'s reads past its bound.
 */
import { spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import * as hindsightClient from "@oh-my-pi/pi-coding-agent/hindsight/client";
import {
	MEMORY_ACCEPTED_UNSURE,
	MEMORY_ENTITIES_BEFORE_UNION,
	MEMORY_ENTITIES_REFUSED,
	MEMORY_ENTITIES_UNSETTLED,
	MEMORY_FIRST_APPEND,
	MEMORY_REFUSED_DROPPED,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { withoutResumeRecord } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type CompactionEntry,
	type FileEntry,
	SESSION_TITLE_SLOT_ENTRY_TYPE,
	type SessionEntry,
	type SessionTitleSlotEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionReducersModule from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	decodeReducerState,
	type SessionReducer,
	SessionReducerStateInexact,
	type SessionReducerSnapshot,
	type SessionReducerWindowCache,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type UsageReducerState, usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { $which, isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
} from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { FakeBank } from "../hindsight-retain-harness";
import { usageOriginOf } from "./base-readers";
import type { PositionSnapshot } from "./resume-replay/contracts";
import {
	type ReplayDoubtCause,
	ReplayDoubtOracle,
	type ReplayDoubtSnapshot,
	type ReplayMemoryQuery,
} from "./resume-replay/doubt-oracle";
import { ReplayPositionOracle } from "./resume-replay/position-oracle";
import { podSettings } from "./resume-same-session";
import { pathSince, RESUME_EXTENSIONS } from "./resume-tail-fixture";

/** The gateway's models: claude-opus-5-5, which the replies name, and claude-sonnet-4-6, which the default selects. */
const GATEWAY_MODELS_YML = `${gatewayModelsYml()}      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}\n`;

/** One request the listener stand-in received. */
export interface ListenerRequest {
	method: string;
	path: string;
	body: unknown;
}

/** The services a pod's pi-envoy talks to, as one test file runs them. */
export interface PodServices {
	/** The listener's base URL, which the envoy.json names. */
	listener: string;
	/** Each request the listener received, in order. */
	requests: ListenerRequest[];
	stop(): Promise<void>;
}

/** A loopback port no process holds now. */
function freePort(): number {
	const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const port = probe.port;
	probe.stop(true);
	return port;
}

/** The listener's answer to a request of pi-envoy's client, as the listener answers one it accepts. */
function listenerAnswer(method: string, route: string, body: Record<string, unknown> | undefined): Response {
	if (method === "POST" && route === "/v1/interests/subscribe") {
		return Response.json({
			session_id: body?.session_id,
			machine_id: "stand-in",
			dir: body?.dir,
			topics: body?.topics,
			delivery: {
				mode: "consumer",
				subject: `notifications.envoy.deliver.${body?.session_id}`,
				stream_id: "stream-pod",
				gap: false,
			},
		});
	}
	if (method === "POST" && (route === "/v1/roles/set" || route === "/v1/roles/set-if-holder")) {
		return Response.json({
			session_id: body?.session_id,
			machine_id: "stand-in",
			dir: "/",
			topics: [`notifications.role.${body?.role}`],
		});
	}
	if (method === "POST" && route === "/v1/interests/unsubscribe") return Response.json({});
	if (method === "DELETE" && route.startsWith("/v1/sessions/")) return new Response(null, { status: 204 });
	const interest = /^\/v1\/interests\/([^/]+)$/.exec(route);
	if (method === "GET" && interest) {
		return Response.json({
			session_id: decodeURIComponent(interest[1]!),
			machine_id: "stand-in",
			dir: "/",
			topics: [],
		});
	}
	return Response.json({ error: `the stand-in has no route ${method} ${route}` }, { status: 404 });
}

/**
 * The environment names of the pod this test runs in that would point the plugins at the pod's own listener, Dispatch,
 * Legion daemon and secrets broker: removed, so the plugins read only the envoy.json this test writes.
 */
const POD_ENVIRONMENT = /^(LEGION_|ENVOY_|DISPATCH_|NATS_|AGENT_SECRETS_)|^OMP_PROFILE$/;

/** The key pi-shared keeps its process-wide plugin interface under on `globalThis` (`ENVOY_PLUGIN_INTERFACE_KEY`). */
const PLUGIN_INTERFACE = Symbol.for("legion.pi-shared.envoy-plugin-interface");

/**
 * Starts the listener stand-in and a NATS server (`nats-server` on the path, or `OMP_TEST_NATS_SERVER`) on loopback,
 * writes an envoy.json that names them with Envoy on and Dispatch off, and points `ENVOY_CONFIG_FILE` at it. Call it
 * before the plugins first load: pi-envoy resolves its envoy.json once, at load.
 */
export async function startPodServices(): Promise<PodServices> {
	for (const name of Object.keys(process.env)) if (POD_ENVIRONMENT.test(name)) delete process.env[name];
	const dir = TempDir.createSync("@omp-resume-same-services-");
	const requests: ListenerRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const route = new URL(request.url).pathname;
			const text = await request.text();
			const body = text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);
			requests.push({ method: request.method, path: route, body });
			return listenerAnswer(request.method, route, body);
		},
	});
	const natsBinary = process.env.OMP_TEST_NATS_SERVER ?? $which("nats-server");
	if (!natsBinary)
		throw new Error(
			"The plugins' services need a NATS server: put nats-server on the path or set OMP_TEST_NATS_SERVER",
		);
	const natsPort = freePort();
	const nats = Bun.spawn([natsBinary, "-a", "127.0.0.1", "-p", String(natsPort)], {
		stdout: "ignore",
		stderr: "ignore",
	});
	for (let attempt = 0; ; attempt++) {
		try {
			const socket = await Bun.connect({ hostname: "127.0.0.1", port: natsPort, socket: { data() {} } });
			socket.end();
			break;
		} catch (error) {
			if (attempt > 100) throw error;
			await Bun.sleep(50);
		}
	}
	const listener = `http://127.0.0.1:${server.port}`;
	const config = dir.join("envoy.json");
	await Bun.write(
		config,
		JSON.stringify({
			dispatch: { enabled: false },
			envoy: {
				enabled: true,
				url: listener,
				natsUrls: [`nats://127.0.0.1:${natsPort}`],
				inbound: "nats",
				natsAuth: "none",
			},
		}),
	);
	process.env.ENVOY_CONFIG_FILE = config;
	return {
		listener,
		requests,
		async stop() {
			server.stop(true);
			nats.kill();
			await nats.exited;
			dir.removeSync();
		},
	};
}

/**
 * `value` as JSON text, a map or a set as the array of its entries, so two answers compare byte for byte; a compaction
 * entry without its resume record, a storage-only payload the full reference's file leaves out by design.
 */
export function shown(value: unknown): string {
	return (
		JSON.stringify(value, (_key, item: unknown) =>
			item instanceof Map
				? { map: [...item] }
				: item instanceof Set
					? { set: [...item] }
					: isRecord(item) && item.type === "compaction"
						? withoutResumeRecord(item as unknown as CompactionEntry)
						: item,
		) ?? "undefined"
	);
}

/** One read past what an open holds: a fence hit, or a reducer's own whole read after its bounded read refused. */
export interface PastRead {
	/** Where in the open: the SDK's open, a hook, the readers, the first request, the retain. */
	phase: string;
	/** The extension whose `session_start` handler made it, if one did. */
	hook?: string;
	/** The reducer read and its query, where a reducer read made it. */
	reducer?: string;
	query?: unknown;
	/** The fence's or the refusal's message. */
	operation: string;
	/** The leaf when the read began: the session as the read saw it ends there. */
	leaf: string | null;
}

/** A read of a reducer by its answer, as a `session_start` handler made it. */
export interface HookRead {
	reducer: string;
	query: string;
	answer: string;
}

/** Counters of reads past the open's hold, as a phase reads them before and after. */
interface Counters {
	fences: Record<string, number>;
	fallbacks: Record<string, number>;
	loads: number;
}

function counters(): Counters {
	return {
		fences: { ...SessionManager.historyFenceHits.byOperation },
		fallbacks: { ...SessionManager.historyFallbacks },
		loads: SessionManager.transcriptLoads.history,
	};
}

/** The operations whose count moved from `before` to now, each once: a fence a load follows names the same reason. */
function movedSince(before: Counters): { operations: string[]; loads: number } {
	const now = counters();
	const operations = new Set<string>();
	for (const [message, count] of Object.entries(now.fences))
		if (count !== (before.fences[message] ?? 0)) operations.add(message);
	for (const [reason, count] of Object.entries(now.fallbacks))
		if (count !== (before.fallbacks[reason] ?? 0)) operations.add(reason);
	return { operations: [...operations], loads: now.loads - before.loads };
}

/**
 * Every read past what `manager` holds while the ledger runs, each by the reducer read that made it, its query and the
 * leaf at its start, and every reducer read a `session_start` handler made, with its answer. A read past the hold that
 * no reducer read made is kept with the phase alone.
 */
export class ReadLedger {
	readonly reads: PastRead[] = [];
	readonly hookReads = new Map<string, HookRead[]>();
	phase = "open";
	hook: string | undefined;
	#depth = 0;
	#phaseStart = counters();
	#attributed: { operations: Set<string>; loads: number } = { operations: new Set(), loads: 0 };

	constructor(readonly manager: SessionManager) {
		const read = manager.readReducer.bind(manager);
		const window = manager.readReducerWindow.bind(manager);
		const measured = <State, Answer, Query>(
			reducer: SessionReducer<State, Answer, Query>,
			query: Query,
			now?: number,
			cache?: SessionReducerWindowCache,
		): Answer => this.#measured(reducer.id, query, () => read(reducer, query, now, cache));
		vi.spyOn(manager, "readReducer").mockImplementation(measured);
		vi.spyOn(manager, "readReducerWindow").mockImplementation((reducer, query, planOf, now, cache, operation) =>
			this.#measuredAsync(reducer.id, query, () => window(reducer, query, planOf, now, cache, operation)),
		);
	}

	/** Starts `phase`: what moves from here on and no reducer read made is that phase's. */
	enter(phase: string): void {
		this.close();
		this.phase = phase;
	}

	/** Ends the phase: keeps each read past the hold that no reducer read made. */
	close(): void {
		const moved = movedSince(this.#phaseStart);
		for (const operation of moved.operations) {
			if (this.#attributed.operations.has(operation)) continue;
			this.reads.push({ phase: this.phase, hook: this.hook, operation, leaf: this.manager.getLeafId() });
		}
		if (moved.loads > this.#attributed.loads && moved.operations.length === 0) {
			this.reads.push({
				phase: this.phase,
				hook: this.hook,
				operation: "a history load no read names",
				leaf: this.manager.getLeafId(),
			});
		}
		this.#phaseStart = counters();
		this.#attributed = { operations: new Set(), loads: 0 };
	}

	#record(
		reducer: string,
		query: unknown,
		before: Counters,
		leaf: string | null,
		result: { answer?: unknown; error?: unknown },
	): void {
		const moved = movedSince(before);
		for (const operation of moved.operations) {
			this.#attributed.operations.add(operation);
			this.reads.push({ phase: this.phase, hook: this.hook, reducer, query, operation, leaf });
		}
		this.#attributed.loads += moved.loads;
		if (this.hook !== undefined) {
			const reads = this.hookReads.get(this.hook) ?? [];
			reads.push({
				reducer,
				query: shown(query),
				answer: "error" in result ? `throws ${String(result.error).split("\n")[0]}` : shown(result.answer),
			});
			this.hookReads.set(this.hook, reads);
		}
	}

	#measured<T>(reducer: string, query: unknown, read: () => T): T {
		if (this.#depth > 0) return read();
		const before = counters();
		const leaf = this.manager.getLeafId();
		this.#depth++;
		try {
			const answer = read();
			this.#record(reducer, query, before, leaf, { answer });
			return answer;
		} catch (error) {
			this.#record(reducer, query, before, leaf, { error });
			throw error;
		} finally {
			this.#depth--;
		}
	}

	async #measuredAsync<T>(reducer: string, query: unknown, read: () => Promise<T>): Promise<T> {
		if (this.#depth > 0) return read();
		const before = counters();
		const leaf = this.manager.getLeafId();
		this.#depth++;
		try {
			const answer = await read();
			this.#record(reducer, query, before, leaf, { answer });
			return answer;
		} catch (error) {
			this.#record(reducer, query, before, leaf, { error });
			throw error;
		} finally {
			this.#depth--;
		}
	}
}

/** The effect a `session_start` handler had: the reducer reads it made, the entries it wrote and the listener calls. */
export interface HookEffect {
	reads: HookRead[];
	entries: string[];
	listener: ListenerRequest[];
}

/**
 * Wraps each extension's `session_start` handlers so that the ledger knows which one runs, and keeps what each wrote
 * to the session and asked the listener; returns the effects by extension path once the handlers ran.
 */
export function watchSessionStart(session: AgentSession, ledger: ReadLedger, services: PodServices | undefined) {
	const effects = new Map<string, HookEffect>();
	for (const extension of session.extensionRunner?.getLoadedExtensions() ?? []) {
		const handlers = extension.handlers.get("session_start");
		if (!handlers) continue;
		handlers.forEach((handler, index) => {
			handlers[index] = async (...args: unknown[]) => {
				const leaf = ledger.manager.getLeafId();
				const calls = services?.requests.length ?? 0;
				ledger.hook = extension.path;
				try {
					return await handler(...args);
				} finally {
					ledger.hook = undefined;
					const effect = effects.get(extension.path) ?? { reads: [], entries: [], listener: [] };
					const written: string[] = [];
					for (let id = ledger.manager.getLeafId(); id !== null && id !== leaf;) {
						const entry = ledger.manager.getEntry(id);
						if (!entry) break;
						written.unshift(shown({ ...entry, id: undefined, parentId: undefined }));
						id = entry.parentId;
					}
					effect.entries.push(...written);
					effect.listener.push(...(services?.requests.slice(calls) ?? []));
					effects.set(extension.path, effect);
				}
			};
		});
	}
	return () =>
		Object.fromEntries(
			[...effects].map(([extension, effect]) => [
				extension,
				{ ...effect, reads: ledger.hookReads.get(extension) ?? [] },
			]),
		);
}

/** An SDK session over a generated session, the requests the mock provider received and the bank's. */
export interface PodOpen {
	session: AgentSession;
	manager: SessionManager;
	path: "partial" | "full" | "none" | "several";
	ledger: ReadLedger;
	requests: MessagesRequest[];
	bank: FakeBank | undefined;
	close(): Promise<void>;
}

/**
 * Opens the session at `file` as a resume does, from `storage`, with memory off or with Hindsight as the pods run it
 * against a fresh {@link FakeBank}. Requests to the gateway go to a mock provider; requests to `services`' listener reach
 * it; any other request throws.
 */
export async function openPodSession(
	file: string,
	dir: string,
	storage: SessionStorage,
	options: { memory: "off" | "hindsight"; extensions: ExtensionFactory[]; services?: PodServices },
): Promise<PodOpen> {
	await Bun.write(`${dir}/models.yml`, GATEWAY_MODELS_YML);
	const requests: MessagesRequest[] = [];
	const realFetch = globalThis.fetch;
	const listenerOrigin = options.services ? new URL(options.services.listener).origin : undefined;
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.href === `${GATEWAY}/v1/messages`) {
				requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return answer(requests.length);
			}
			if (url.origin === listenerOrigin) return realFetch(input, init);
			throw new Error(`Unexpected request to ${url.href}`);
		}),
	);
	const bank = options.memory === "hindsight" ? new FakeBank() : undefined;
	const clientSpy = bank
		? vi.spyOn(hindsightClient, "createHindsightClient").mockImplementation(() => bank)
		: undefined;
	// pi-shared keeps one interface per process and declares each plugin reducer once in it, so a second load of the
	// plugins in this process (after the generator's) would own none and the host would read every entry for its hooks.
	// The open starts from the interface a pod's fresh process starts from.
	Reflect.deleteProperty(globalThis, PLUGIN_INTERFACE);
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, `${dir}/models.yml`);
	const before = { ...SessionManager.transcriptLoads };
	const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
	const opened = pathSince(before);
	const ledger = new ReadLedger(manager);
	let session: AgentSession;
	try {
		({ session } = await createAgentSession({
			...gatewaySessionOptions({ path: () => dir }),
			authStorage,
			modelRegistry,
			settings:
				options.memory === "hindsight"
					? podSettings()
					: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			toolNames: [],
			contextFiles: [],
			skills: [],
			preloadedExtensionPaths: RESUME_EXTENSIONS.map(module => ({ path: module, scope: "explicit" })),
			extensions: options.extensions,
			sessionManager: manager,
		}));
	} catch (error) {
		await manager.close();
		authStorage.close();
		fetchSpy.mockRestore();
		clientSpy?.mockRestore();
		throw error;
	}
	return {
		session,
		manager,
		path: opened,
		ledger,
		requests,
		bank,
		close: async () => {
			ledger.close();
			await session.dispose();
			authStorage.close();
			fetchSpy.mockRestore();
			clientSpy?.mockRestore();
		},
	};
}

/** The entries of the session file `file` from its header on, in file order. */
export async function storedEntries(file: string): Promise<SessionEntry[]> {
	const entries: SessionEntry[] = [];
	for (const line of (await Bun.file(file).text()).split("\n")) {
		if (!line.startsWith("{")) continue;
		let entry: FileEntry | SessionTitleSlotEntry;
		try {
			entry = JSON.parse(line) as FileEntry | SessionTitleSlotEntry;
		} catch {
			continue;
		}
		if (entry.type !== "session" && entry.type !== SESSION_TITLE_SLOT_ENTRY_TYPE) entries.push(entry);
	}
	return entries;
}

/** Whether the oracles find the document's written claim sure: a sure pending claim, or an acceptance with no doubt. */
function surelyWritten(document: ReplayDoubtSnapshot): boolean {
	return document.pending.some(claim => !claim.doubtful) || (document.accepted && !document.acceptedUnsure);
}

/**
 * Why `core.memory-transcript` read past its bound, by the reason its typed error gives, as v31 and
 * `composition-bounds.ts` allow each: a pending doubtful claim only while the document holds one and no sure claim
 * answers (or its own marker has not settled it), an accepted doubt only while one is held and no sure claim answers
 * (or no later union covers a later claim), and the written-claim read only for a written doubt.
 */
const MEMORY_CAUSES: { matches: (what: string) => boolean; cause: string; holds: (decided: OracleView) => boolean }[] =
	[
		{
			matches: what => what === MEMORY_FIRST_APPEND,
			cause: "a scope's first append with no position",
			holds: view => view.position.rawPosition.kind === "none",
		},
		{
			matches: what =>
				/^an? (marker|pending record) of .* names an entry from before the cut$/.test(what) ||
				what === "an entry the record names without its position",
			cause: "an unknown position or pending entry",
			holds: view => view.position.markerUnknown === true || view.position.pendingUnknown === true,
		},
		{
			matches: what => what === MEMORY_ENTITIES_UNSETTLED,
			cause: "a marker without an entity union",
			holds: view => view.causes.includes("unsettled-claims"),
		},
		{
			matches: what => what === MEMORY_ENTITIES_REFUSED,
			cause: "a marker refusing an operation already in a union",
			holds: view => view.causes.includes("refused-covered"),
		},
		{
			matches: what => what === MEMORY_ENTITIES_BEFORE_UNION,
			cause: "a document request older than the covered claims",
			holds: view => view.causes.includes("request-before-union"),
		},
		{
			matches: what => what === MEMORY_REFUSED_DROPPED,
			cause: "a pending doubtful claim",
			holds: ({ document, causes }) =>
				document !== undefined &&
				document.pending.some(claim => claim.doubtful) &&
				(!surelyWritten(document) || causes.includes("pending-doubt")),
		},
		{
			matches: what => what === MEMORY_ACCEPTED_UNSURE,
			cause: "an accepted doubt",
			holds: ({ document, causes }) =>
				document !== undefined &&
				document.acceptedDoubt > 0 &&
				(!surelyWritten(document) || causes.includes("accepted-doubt")),
		},
		{
			matches: what => what === "whether an append document holds a claim the bank kept",
			cause: "the written-claim read while no sure claim answers it",
			holds: view => view.causes.includes("written-doubt"),
		},
	];

/** What the replay's oracles decide from the recorded markers for a read of `query`. */
export interface OracleView {
	position: PositionSnapshot;
	causes: ReplayDoubtCause[];
	/** The doubt oracle's state of the document the read names; undefined for a read of no document. */
	document?: ReplayDoubtSnapshot;
}

/** The cause `view` holds for a `core.memory-transcript` read past its bound whose typed error gives `reason`. */
export function memoryReadCause(reason: string, view: OracleView): string | undefined {
	const known = MEMORY_CAUSES.find(item => item.matches(reason));
	return known?.holds(view) ? known.cause : undefined;
}

/**
 * The oracles' view of the session `entries` hold, for a read of `query` in `scope`. A fork holds a scope's markers
 * without the claims it left in the session it forked from (`createBranchedSession`), which the doubt oracle cannot
 * read: it then finds no doubt cause and no document state, and the position oracle still decides.
 */
function oracleView(entries: readonly SessionEntry[], scope: string, query: ReplayMemoryQuery): OracleView {
	const positions = new ReplayPositionOracle();
	let doubts: ReplayDoubtOracle | undefined = new ReplayDoubtOracle();
	entries.forEach((entry, index) => {
		positions.step(entry, { id: entry.id, index, start: index * 100, bytes: 100, digest: "0".repeat(64) });
		try {
			doubts?.step(entry);
		} catch {
			doubts = undefined;
		}
	});
	return {
		position: positions.snapshot(scope),
		causes: doubts?.assess(query).causes ?? [],
		...(doubts && query.documentId !== undefined && { document: doubts.snapshot(scope, query.documentId) }),
	};
}

/**
 * Decides each of `reads`, a partial open's reads past its hold, against the session file `file` once flushed:
 * `core.memory-transcript`'s, with Hindsight on, by the cause its reason names where the replay's oracles find that
 * cause in the entries the read saw; any other reducer's typed error by `boundedLoad`, which names the key its state
 * dropped or answers as possibly dropped. Returns the reads each allows, posted, and the reads none allows.
 */
export async function decideReads(
	file: string,
	reads: readonly PastRead[],
	options: {
		hindsight: boolean;
		boundedLoad: (read: PastRead, entries: readonly SessionEntry[]) => string | undefined;
	},
): Promise<{ allowed: string[]; refused: string[] }> {
	const entries = await storedEntries(file);
	const allowed: string[] = [];
	const refused: string[] = [];
	for (const read of reads) {
		const at = read.leaf === null ? entries.length : entries.findIndex(entry => entry.id === read.leaf) + 1;
		const seen = entries.slice(0, at > 0 ? at : entries.length);
		const memory = /^Cannot read core\.memory-transcript \((.*)\): /.exec(read.operation);
		const where = `${read.phase}${read.hook ? ` (${path.basename(path.dirname(path.dirname(read.hook)))})` : ""}`;
		if (memory && options.hindsight && read.query !== null && typeof read.query === "object") {
			const query = read.query as ReplayMemoryQuery;
			const known = MEMORY_CAUSES.find(item => item.matches(memory[1]!));
			let view: OracleView | undefined;
			let unread: string | undefined;
			try {
				view = query.scope === undefined ? undefined : oracleView(seen, query.scope, query);
			} catch (error) {
				unread = String(error);
			}
			const cause = view && memoryReadCause(memory[1]!, view);
			if (cause) {
				allowed.push(
					`core.memory-transcript / ${cause} / ${query.scope} ${Object.keys(query).join(", ")} / ${where}`,
				);
				continue;
			}
			refused.push(
				`core.memory-transcript read (${memory[1]}) of ${Object.keys(query).join(", ")} at ${where}: ${unread !== undefined ? `the oracles cannot read the markers (${unread})` : known ? `the oracles find no ${known.cause}` : "no listed cause"}`,
			);
			continue;
		}
		const bounded = /^Cannot read (\S+) \(/.exec(read.operation);
		const which = bounded && !memory ? options.boundedLoad(read, seen) : undefined;
		if (bounded && which !== undefined) {
			allowed.push(`${bounded[1]} / ${which} / ${where}`);
			continue;
		}
		refused.push(`${read.reducer ?? "no reducer read"}: "${read.operation.split(":")[0]}" at ${where}`);
	}
	return { allowed, refused };
}

/** Reads `read`, or, where it meets the fence, `"fenced"`: a read a resume answers only after the history load. */
export async function readOrFenced<T>(read: () => T | Promise<T>): Promise<T | "fenced"> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof SessionHistoryNotLoadedError) return "fenced";
		throw error;
	}
}

/** Removes `dir`'s files a session wrote outside the session file, which a second open of it must not find. */
export async function removeSessionArtifacts(file: string): Promise<void> {
	await fs.rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });
}

/** A record built from every entry because a reducer's `exact` refused the state folded on the previous record. */
interface Refusal {
	reducer: string;
	base: SessionReducerSnapshot;
	span: SessionEntry[];
}

/**
 * The usage origins a record built after `before`, one file's entries in file order, counted as the base's reader
 * counts them (`copyOf ?? id` of each entry with usage, the first time in file order), and those its newest two buckets
 * of 1,024 keep.
 */
function originAccount(before: readonly SessionEntry[]): { counted: number; held: Set<string> } {
	const counted: string[] = [];
	const seen = new Set<string>();
	for (const entry of before) {
		const origin = usageOriginOf(entry);
		if (origin === undefined || seen.has(origin)) continue;
		seen.add(origin);
		counted.push(origin);
	}
	const newestBucket = Math.floor(counted.length / 1024);
	return { counted: counted.length, held: new Set(counted.slice(Math.max(0, newestBucket - 1) * 1024)) };
}

/**
 * Whether `refusal` is one the check allows, and why, decided from the files' entries (`files`, each in file order)
 * and the record's stored count, never from the head's reducer: a `core.usage` refusal where the record the build folds
 * on counted more origins than its newest two buckets of 1,024 keep, by the test's own account of the entries before
 * the span in a file whose count matches that stored count, and the span holds a copy (`copyOf`) of an origin that
 * account no longer holds; or a revoke of a stopped worker's mode-exit tombstone in `core.vibe-lifecycle`.
 */
function allowedRefusal(refusal: Refusal, files: readonly (readonly SessionEntry[])[]): string | undefined {
	if (refusal.reducer === usageReducer.id) {
		const state = decodeReducerState(refusal.base, usageReducer.id);
		if (!usageReducer.validate(state)) return undefined;
		const { counted } = state as UsageReducerState;
		if (Math.floor(counted / 1024) < 2) return undefined;
		const first = refusal.span[0]?.id;
		for (const entries of files) {
			const at = entries.findIndex(entry => entry.id === first);
			if (at === -1) continue;
			const account = originAccount(entries.slice(0, at));
			if (account.counted !== counted) continue;
			const copies: string[] = [];
			for (const entry of refusal.span) {
				const origin = usageOriginOf(entry);
				if (origin === undefined || account.held.has(origin)) continue;
				if (entry.copyOf !== undefined) copies.push(entry.id);
				else account.held.add(origin);
			}
			if (copies.length > 0) {
				return `core.usage rebuilt for the copy ${copies[0]} of an origin its record dropped (${counted} origins counted); ${copies.length} copies of origins it dropped`;
			}
		}
		return undefined;
	}
	if (
		refusal.reducer === "core.vibe-lifecycle" &&
		refusal.span.some(
			entry =>
				entry.type === "custom" &&
				entry.customType === "vibe-session-lifecycle" &&
				typeof entry.data === "object" &&
				entry.data !== null &&
				"action" in entry.data &&
				entry.data.action === "tombstone-revoked",
		)
	)
		return "core.vibe-lifecycle rebuilt for a revoked mode-exit tombstone";
	return undefined;
}

/**
 * Watches the records the sessions build until `decided`: each one built from every entry because a reducer refused
 * the state on the previous record, the allowed ones posted with their cause, the others named as failures. `decided`
 * takes the entries of each file the sessions wrote, in file order.
 */
export function watchRecordBuilds(): {
	decided(files: readonly (readonly SessionEntry[])[]): { allowed: string[]; refused: string[] };
} {
	const refusals: Refusal[] = [];
	const fold = sessionReducersModule.foldSessionReducers;
	const spy = spyOn(sessionReducersModule, "foldSessionReducers").mockImplementation(
		(entries, onPath, builtAt, base, maxBytes) => {
			try {
				return fold(entries, onPath, builtAt, base, maxBytes);
			} catch (error) {
				if (error instanceof SessionReducerStateInexact && base)
					refusals.push({ reducer: error.reducerId, base, span: [...entries] });
				throw error;
			}
		},
	);
	return {
		decided(files) {
			spy.mockRestore();
			const allowed: string[] = [];
			const refused: string[] = [];
			for (const refusal of refusals) {
				const why = allowedRefusal(refusal, files);
				if (why) allowed.push(why);
				else refused.push(`${refusal.reducer} refused the state folded on the previous record`);
			}
			return { allowed, refused };
		},
	};
}
