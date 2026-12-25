import * as fs from "node:fs";
import * as path from "node:path";
import type {
	ReplayCommand,
	ReplayCompactionPlan,
	ReplayManifest,
	ReplayModelCaller,
	ReplayProcessInput,
} from "./contracts";
import {
	installNetworkGuard,
	loopbackEndpoint,
	MODELS_DEV_CATALOG_URL,
	REPLAY_MODEL_BASE_URL,
	replayModelKey,
	replayModelsDevCatalog,
	validateReplayDsn,
} from "./network-guard";
import { digest, REPLAY_OBSERVER, ReplayObserver, serviceAnswer } from "./process-observer";
import { TRANSFORMED_SOURCES, transformSource } from "./process-transform";
import { publishReplayFile } from "./publish";
import type { ReplayServices } from "./services";

const inputFile = process.env.OMP_REPLAY_PROCESS_INPUT;
if (!inputFile) throw new Error("replay-process-input-required");
const input = JSON.parse(fs.readFileSync(inputFile, "utf8")) as ReplayProcessInput;
const manifest = JSON.parse(fs.readFileSync(input.manifestFile, "utf8")) as ReplayManifest;
const services = JSON.parse(fs.readFileSync(input.servicesFile, "utf8")) as ReplayServices;
const smoke = manifest.purpose === "smoke";
const control = input.control;
// Parsing every module of the CLI and the plugins does not fit a child's 30 s ready window, so each
// run keeps the output under its own directory, keyed by this preload, its transform, the purpose, the control, the
// path and the source. The runner fills it for the CLI's own sources before the first child starts
// (OMP_REPLAY_TRANSFORM_WARM=1 runs this file for that and writes no event).
const transformCache = path.join(input.runDir, "transform-cache");
fs.mkdirSync(transformCache, { recursive: true, mode: 0o700 });
const transformVersion = digest(
	`${fs.readFileSync(import.meta.path, "utf8")}\0${fs.readFileSync(path.join(import.meta.dir, "process-transform.ts"), "utf8")}\0${fs.readFileSync(path.join(import.meta.dir, "compaction-final-section-transform.ts"), "utf8")}\0${smoke}\0${control}`,
);
if (process.env.OMP_REPLAY_TRANSFORM_WARM === "1") {
	const sourceRoot = path.resolve(import.meta.dir, "../../../src");
	for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: sourceRoot, absolute: true }))
		if (!file.endsWith(".d.ts")) cachedTransform(fs.readFileSync(file, "utf8"), file);
	process.exit(0);
}
const observer = new ReplayObserver(input, manifest);
(globalThis as Record<symbol, unknown>)[REPLAY_OBSERVER] = observer;
const servedCatalog = replayModelsDevCatalog(observer.stop.model);
const modelsDevCatalog =
	manifest.replayOverlay?.modelsDevCatalogs[replayModelKey(observer.stop.model)] === digest(servedCatalog)
		? servedCatalog
		: null;
const allowed = [services.listener, services.nats, services.dispatch, services.daemon];
if (input.dsnFile) {
	const dsn = fs.readFileSync(input.dsnFile, "utf8").trim();
	const destination = new URL(dsn);
	validateReplayDsn(dsn, loopbackEndpoint(destination.href));
	allowed.push(destination.href);
}
const network = installNetworkGuard({
	allowed,
	refusingProxy: services.refusingProxy,
	onRefusal: (kind, target) => {
		observer.connectionAttempt(target);
		const limit = Error.stackTraceLimit;
		Error.stackTraceLimit = 200;
		const stack = new Error("replay-network-refused").stack;
		Error.stackTraceLimit = limit;
		const discovery = {
			provider: observer.discoveryProvider() ?? null,
			catalogCaller: observer.catalogCaller() ?? null,
		};
		observer.emit({
			kind: "status",
			name: "network-refused",
			ok: false,
			detail: kind,
			digest: digest(target),
			file: observer.snapshot("network", { kind, target, stack, discovery }),
		});
	},
	onSpawn: spawn => {
		const file = observer.snapshot("spawn", spawn);
		observer.emit({ kind: "status", name: "spawn", ok: true, file, digest: digest(JSON.stringify(spawn.argv)) });
	},
});

const fixedAt = observer.stop.resumeAt;
const OriginalDate = Date;
class ReplayDate extends OriginalDate {
	constructor(value?: string | number | Date) {
		super(value === undefined ? fixedAt : value instanceof OriginalDate ? value.getTime() : value);
	}
	static override now(): number {
		return fixedAt;
	}
}
globalThis.Date = ReplayDate as DateConstructor;
let nextUuid = input.fixedIdSeed;
const skipFd = fs.openSync(manifest.work.path, "r");
const skipBytes = Buffer.alloc(input.idSkipLine.bytes);
try {
	fs.readSync(skipFd, skipBytes, 0, skipBytes.length, input.idSkipLine.start);
} finally {
	fs.closeSync(skipFd);
}
const skipEntry = JSON.parse(skipBytes.toString("utf8")) as { resume?: { ids?: { bits: string; count: number } } };
if (!skipEntry.resume?.ids) throw new Error("replay-id-skip-record-missing");
let held: ((id: string) => boolean) | undefined;
// The stored id set is a probabilistic filter. The product consults it only for entry ids (`#takenIds` in
// generateId, `getEntry`), which it draws after the open installs the filter, so ids drawn before then are not
// checked against it; drawn after, a held id is skipped as the product would draw again.
(globalThis as Record<symbol, unknown>)[Symbol.for("omp.resume-replay.id-filter")] = (
	decode: (ids: { bits: string; count: number }) => (id: string) => boolean,
) => {
	const filter = decode(skipEntry.resume!.ids!);
	held = filter;
	observer.heldId = id => filter(id);
};
const randomUUID = (): `${string}-${string}-${string}-${string}-${string}` => {
	for (;;) {
		const suffix = (++nextUuid).toString(16).padStart(12, "0");
		const uuid = `00000000-0000-4000-8000-${suffix}`;
		if (held && (held(uuid) || held(uuid.slice(-8)))) continue;
		return observer.mint(uuid) as `${string}-${string}-${string}-${string}-${string}`;
	}
};
Object.defineProperty(crypto, "randomUUID", { configurable: true, value: randomUUID });
// Only the string forms are ids a write can carry; the "buffer" encoding's bytes pass through.
const uuid5 = Bun.randomUUIDv5 as unknown as (...args: unknown[]) => string | Buffer;
Bun.randomUUIDv5 = ((...args: unknown[]) => {
	const value = uuid5(...args);
	return typeof value === "string" ? observer.mint(value) : value;
}) as unknown as typeof Bun.randomUUIDv5;
Bun.randomUUIDv7 = ((encoding?: "hex" | "base64" | "base64url" | "buffer", timestamp?: number | Date) =>
	observer.uuidV7(encoding, timestamp)) as typeof Bun.randomUUIDv7;

const recall = fs.readFileSync(input.recallTextFile, "utf8");
const scope = JSON.parse(manifest.scope) as unknown[];
const hindsightBase = String(scope[1]);
const hindsightUrl = new URL(hindsightBase);
const plan = input.compactionPlanFile
	? (JSON.parse(fs.readFileSync(input.compactionPlanFile, "utf8")) as ReplayCompactionPlan)
	: null;
// The turn's completion requests and the others are counted apart: those sent before the turn, and every one the
// skill-description compressor sends, whenever it reaches the stand-in (`turnOwnsRequest`). So how many compressions
// a way sends, and whether one arrives after the turn began, moves neither the request that gets the turn's answer and
// the plan's usage, nor the listener release, nor the ids the turn's replies store. Other background work that reaches
// the stand-in after the turn began would still count as the turn's.
let turnRequest = 0;
let startupRequest = 0;

/** The completion routes of each wire API the stand-in answers, under the model's stand-in base URL. */
const COMPLETION_ROUTES: Record<string, readonly string[]> = {
	"anthropic-messages": ["/v1/messages", "/messages"],
	"openai-completions": ["/v1/chat/completions", "/chat/completions"],
	"openai-responses": ["/v1/responses", "/responses"],
};

/**
 * The stand-in's reply to completion request `request` in the wire API of the model `caller` dispatched it for: the
 * turn's answer on the turn's first request (`answer`), with the compaction plan's usage, and a compaction summary on
 * every other. Usage is encoded as the product's own gateway encoders do (`*-server.ts`), and ids are fixed by the
 * request's label, so both ways of a stop store the same reply.
 */
function modelResponse(
	body: Record<string, unknown>,
	request: string,
	answer: boolean,
	caller: ReplayModelCaller,
): Response {
	const api = caller.api;
	const usage = answer && plan ? plan.usage : { input: 10, output: 3, cacheRead: 0, cacheWrite: 0 };
	const model = caller.model;
	const text = answer ? "Synthetic replay answer." : "## Summary\nSynthetic replay compaction summary.\n";
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	const stream = (events: string): Response =>
		new Response(events, { headers: { "content-type": "text/event-stream" } });
	if (api === "anthropic-messages") {
		const events = [
			{
				type: "message_start",
				message: {
					id: `msg_replay_${request}`,
					type: "message",
					role: "assistant",
					content: [],
					model,
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: usage.input,
						output_tokens: 0,
						cache_read_input_tokens: usage.cacheRead,
						cache_creation_input_tokens: usage.cacheWrite,
					},
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: usage.output },
			},
			{ type: "message_stop" },
		];
		return stream(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
	}
	if (api === "openai-completions") {
		const frame = {
			id: `chatcmpl_replay_${request}`,
			object: "chat.completion.chunk",
			created: Math.floor(fixedAt / 1000),
			model,
		};
		return stream(
			[
				{ ...frame, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
				{
					...frame,
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: {
						prompt_tokens: promptTokens,
						completion_tokens: usage.output,
						total_tokens: promptTokens + usage.output,
						prompt_tokens_details: { cached_tokens: usage.cacheRead },
					},
				},
			]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("") + "data: [DONE]\n\n",
		);
	}
	if (api === "openai-responses") {
		const id = `resp_replay_${request}`;
		const itemId = `msg_replay_${request}`;
		const part = { type: "output_text", text, annotations: [] };
		const item = { type: "message", id: itemId, status: "completed", role: "assistant", content: [part] };
		const response = (status: string, output: unknown[], used: Record<string, unknown> | null) => ({
			id,
			object: "response",
			created_at: Math.floor(fixedAt / 1000),
			status,
			model,
			output,
			usage: used,
			incomplete_details: null,
		});
		const at = { item_id: itemId, output_index: 0, content_index: 0 };
		const events: [string, Record<string, unknown>][] = [
			["response.created", { response: response("in_progress", [], null) }],
			["response.in_progress", { response: response("in_progress", [], null) }],
			["response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
			["response.content_part.added", { ...at, part: { ...part, text: "" } }],
			["response.output_text.delta", { ...at, delta: text, logprobs: [] }],
			["response.output_text.done", { ...at, text, logprobs: [] }],
			["response.content_part.done", { ...at, part }],
			["response.output_item.done", { output_index: 0, item }],
			[
				"response.completed",
				{
					response: response("completed", [item], {
						input_tokens: promptTokens,
						input_tokens_details: { cached_tokens: usage.cacheRead },
						output_tokens: usage.output,
						output_tokens_details: { reasoning_tokens: 0 },
						total_tokens: promptTokens + usage.output,
					}),
				},
			],
		];
		return stream(
			events
				.map(
					([name, data], sequence) =>
						`event: ${name}\ndata: ${JSON.stringify({ type: name, sequence_number: sequence, ...data })}\n\n`,
				)
				.join("") + "data: [DONE]\n\n",
		);
	}
	observer.snapshot("unsupported-model-api", { api, model: body.model });
	throw new Error("replay-model-api-response-not-configured");
}

const guardedFetch = globalThis.fetch;
// The stand-in answers a completion at once, where a model takes seconds, so a service call that the turn
// starts (the Envoy role claim) could land on either side of the reply, and the two ways would write their
// entries in different orders. A reply waits until no service call is in flight and each answered one's
// continuation has had a turn of the event loop. A service answer is read whole before it counts as answered.
// A background reply (`turnOwned` false) does not wait for the listener calls held for the turn: only the turn's
// request releases them, and under `providers.maxInFlightRequests` the background request can hold the slot the
// turn's request needs until its reply is read.
let servicesInFlight = 0;
let listenersHeld = 0;
const quietWaiters: (() => void)[] = [];
function serviceSettled(): void {
	if (servicesInFlight === listenersHeld) for (const wake of quietWaiters.splice(0)) wake();
}
async function servicesQuiet(turnOwned: boolean): Promise<void> {
	const busy = (): boolean => servicesInFlight > (turnOwned ? 0 : listenersHeld);
	for (;;) {
		if (busy()) {
			const quiet = Promise.withResolvers<void>();
			quietWaiters.push(quiet.resolve);
			await quiet.promise;
		}
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		if (!busy()) return;
	}
}
// During the turn, a listener answer waits for the turn's first model completion request. The Envoy role claim
// that the turn starts (pi-legion's `agent_start`, INFRA-1573) then lands after the turn's own entries before that
// request, and before the reply, in both ways. The wait is bounded by the run's `listenerHoldMs`: past it the held
// calls fail and the run reports `listener-hold-expired`, so a path that waits for a listener answer before its
// request fails instead of hanging or ordering its entries by chance.
interface ListenerHold {
	state: "holding" | "released" | "expired";
	gate: PromiseWithResolvers<void>;
	held: number;
	timer: NodeJS.Timeout;
}
let listenerHold: ListenerHold | undefined;
function holdListener(): void {
	const gate = Promise.withResolvers<void>();
	gate.promise.catch(() => undefined);
	const hold: ListenerHold = {
		state: "holding",
		gate,
		held: 0,
		timer: setTimeout(() => {
			hold.state = "expired";
			observer.emit({ kind: "status", name: "listener-hold-expired", ok: false, count: hold.held });
			gate.reject(new Error("replay-listener-hold-expired"));
		}, input.listenerHoldMs),
	};
	hold.timer.unref();
	listenerHold = hold;
}
function releaseListener(): void {
	if (listenerHold?.state !== "holding") return;
	listenerHold.state = "released";
	clearTimeout(listenerHold.timer);
	listenerHold.gate.resolve();
}
const routedFetch = async (resource: string | URL | Request, init?: RequestInit): Promise<Response> => {
	const request = resource instanceof Request ? new Request(resource, init) : new Request(String(resource), init);
	const url = new URL(request.url);
	const raw = new Uint8Array(await request.clone().arrayBuffer());
	if (url.origin === hindsightUrl.origin && url.pathname.startsWith(hindsightUrl.pathname.replace(/\/$/, ""))) {
		const relative = url.pathname.slice(hindsightUrl.pathname.replace(/\/$/, "").length);
		const bank = /^\/v1\/default\/banks\/([^/]+)(.*)$/.exec(relative);
		// A route the stand-in does not answer is refused: its request is recorded, marked refused, before the throw.
		const unregistered = (): Error => {
			observer.request("hindsight", "unregistered", raw, request.method, url).refused();
			return new Error("replay-hindsight-route-unregistered");
		};
		if (!bank) throw unregistered();
		const bankId = decodeURIComponent(bank[1]!);
		const route = bank[2]!;
		let requestKind: string;
		let response: Response;
		if (request.method === "GET" && route === "/config") {
			requestKind = "bank-config";
			response = Response.json({ bank_id: bankId, config: { store_document_text: true }, overrides: {} });
		}
		// Control: this way's recall answer differs, so the product's own model request differs from the other way's.
		else if (request.method === "POST" && route === "/memories/recall") {
			requestKind = "recall";
			response = Response.json({
				results: [
					{
						id: "replay-recall",
						text: input.control === "request-mismatch" ? `${recall} (request-mismatch control)` : recall,
						type: "world",
						weight: 1,
					},
				],
			});
		} else if (request.method === "POST" && route === "/memories") {
			requestKind = "retain";
			const receipt = observer.request("hindsight", requestKind, raw, request.method, url);
			if (input.control === "missing-retain") {
				receipt.failed();
				return Response.json({ error: "synthetic-retain-refusal" }, { status: 422 });
			}
			const body = JSON.parse(new TextDecoder().decode(raw)) as { operation_id?: string };
			receipt.received(true);
			receipt.answered(true);
			return Response.json({ success: true, operation_id: body.operation_id, status: "completed" });
		} else if (request.method === "GET" && /^\/operations\/[^/]+$/.test(route)) {
			requestKind = "operation";
			response = Response.json({ operation_id: decodeURIComponent(route.slice(12)), status: "completed" });
		} else if (request.method === "PUT" && route === "") {
			requestKind = "create-bank";
			response = Response.json({ bank_id: bankId });
		} else if (request.method === "GET" && route === "") {
			requestKind = "get-bank";
			response = Response.json({ bank_id: bankId });
		} else if (request.method === "GET" && route === "/mental-models") {
			requestKind = "mental-models";
			response = Response.json({ items: [] });
		} else throw unregistered();
		const receipt = observer.request("hindsight", requestKind, raw, request.method, url);
		receipt.received(true);
		receipt.answered(true);
		return response;
	}
	// Only the recorded provider's own models.dev callers get the recorded model's catalog, and only
	// when its bytes are the ones the manifest names; any other catalog request reaches the guard. A
	// provider whose discovery fetches the catalog without a model-manager descriptor (openai) is named
	// by the discovery pass it runs in.
	if (
		url.href === MODELS_DEV_CATALOG_URL &&
		request.method === "GET" &&
		modelsDevCatalog &&
		(observer.catalogCaller() ?? observer.discoveryProvider()) === observer.stop.model.provider
	) {
		const receipt = observer.request("model", "models-dev-catalog", raw, request.method, url);
		receipt.received(true);
		receipt.answered(true);
		return new Response(modelsDevCatalog, { headers: { "content-type": "application/zstd" } });
	}
	if (url.origin === REPLAY_MODEL_BASE_URL) {
		const kind = request.method === "GET" ? "models" : "completion";
		const receipt = observer.request("model", kind, raw, request.method, url);
		receipt.received(true);
		// A completion is answered in the wire API of the model it was dispatched for: a background one of a role's model
		// can use another API than the stop's.
		const caller = observer.modelCaller();
		let response: Response;
		if (request.method === "GET" && ["/v1/models", "/models"].includes(url.pathname))
			response = Response.json({
				data: [{ id: observer.stop.model.id, type: "model", display_name: "Replay" }],
				has_more: false,
			});
		else if (request.method === "POST" && caller && (COMPLETION_ROUTES[caller.api] ?? []).includes(url.pathname)) {
			const turn = observer.turnOwnsRequest();
			const label = turn ? String(++turnRequest) : `startup_${++startupRequest}`;
			const body = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
			response = modelResponse(body, label, turn && turnRequest === 1, caller);
			if (turn) releaseListener();
			await servicesQuiet(turn);
		} else {
			observer.snapshot("unregistered-model-route", {
				method: request.method,
				path: url.pathname,
				api: caller?.api ?? null,
			});
			receipt.refused();
			throw new Error("replay-model-route-unregistered");
		}
		receipt.answered(true);
		return response;
	}
	const service =
		url.origin === services.dispatch
			? "dispatch"
			: url.origin === services.daemon
				? "daemon"
				: url.origin === services.listener
					? "listener"
					: null;
	if (service) {
		const receipt = observer.request(service, "http", raw, request.method, url);
		servicesInFlight++;
		try {
			const response = await network.fetch(request);
			const bytes = await response.arrayBuffer();
			const hold = service === "listener" ? listenerHold : undefined;
			if (hold && hold.state !== "released") {
				hold.held++;
				listenersHeld++;
				serviceSettled();
				try {
					await hold.gate.promise;
				} finally {
					listenersHeld--;
				}
			}
			receipt.received(false);
			const answer = serviceAnswer(response.status, new Uint8Array(bytes));
			if (answer === "answered") receipt.answered(false);
			else if (answer === "refused") receipt.refused();
			else receipt.failed();
			return new Response([101, 103, 204, 205, 304].includes(response.status) ? null : bytes, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
		} catch (error) {
			receipt.failed();
			throw error;
		} finally {
			servicesInFlight--;
			serviceSettled();
		}
	}
	return guardedFetch(request);
};
globalThis.fetch = Object.assign(routedFetch, { preconnect: guardedFetch.preconnect }) as typeof fetch;

function cachedTransform(source: string, file: string): string {
	const cached = path.join(transformCache, `${digest(`${transformVersion}\0${file}\0${source}`)}.ts`);
	if (fs.existsSync(cached)) return fs.readFileSync(cached, "utf8");
	const contents = transformSource(source, file, { control, smoke });
	publishReplayFile(cached, contents);
	return contents;
}

// Plugin modules reach `transformSource` through the loader's own rewrite (`extensionSource`), so this hook leaves them to the loader.
const pluginSource = (file: string): boolean =>
	manifest.pluginEntries.includes(file) || file.startsWith(`${services.legionRoot}/packages/`);
(globalThis as Record<symbol, unknown>)[Symbol.for("omp.resume-replay.transform")] = (
	source: string,
	importer: string,
): string => {
	const file = importer.split("?")[0]!;
	return pluginSource(file) ? cachedTransform(source, file) : source;
};

Bun.plugin({
	name: "resume-replay-process-observer",
	setup(build) {
		// Match only the transformed sources: Bun's runtime plugin rejects an onLoad that declines a matched module.
		// The callback stays synchronous because Bun refuses a `require()` of a module behind an async onLoad.
		build.onLoad({ filter: TRANSFORMED_SOURCES }, args => {
			const file = args.path.split("?")[0]!;
			const source = fs.readFileSync(file, "utf8");
			return { contents: file.endsWith(".d.ts") ? source : cachedTransform(source, file), loader: "ts" };
		});
	},
});

const commandFile = path.join(input.processDir, "control.json");
let lastCommand = 0;
const commands = setInterval(() => {
	if (!fs.existsSync(commandFile)) return;
	const command = JSON.parse(fs.readFileSync(commandFile, "utf8")) as ReplayCommand;
	if (command.id <= lastCommand) return;
	lastCommand = command.id;
	if (command.name === "turn") {
		holdListener();
		observer.beginTurn();
		fs.writeFileSync(path.join(input.processDir, `control-${command.id}.done`), "1");
	} else
		void observer.settleMemory().then(
			() => fs.writeFileSync(path.join(input.processDir, `control-${command.id}.done`), "1"),
			() => fs.writeFileSync(path.join(input.processDir, `control-${command.id}.failed`), "1"),
		);
}, 10);
commands.unref();
process.on("exit", () => {
	observer.finishCandidateRecords();
	observer.flushMismatches();
	observer.emit({ kind: "status", name: "process-end", ok: true });
});
