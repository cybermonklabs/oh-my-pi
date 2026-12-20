import * as fs from "node:fs";
import * as path from "node:path";
import { ts } from "ts-morph";
import type { ReplayCompactionPlan, ReplayManifest, ReplayProcessInput } from "./contracts";
import {
	installNetworkGuard,
	loopbackEndpoint,
	MODELS_DEV_CATALOG_URL,
	REPLAY_MODEL_BASE_URL,
	replayModelKey,
	replayModelsDevCatalog,
	validateReplayDsn,
} from "./network-guard";
import { digest, REPLAY_OBSERVER, ReplayObserver } from "./process-observer";
import type { ReplayServices } from "./services";

const inputFile = process.env.OMP_REPLAY_PROCESS_INPUT;
if (!inputFile) throw new Error("replay-process-input-required");
const input = JSON.parse(fs.readFileSync(inputFile, "utf8")) as ReplayProcessInput;
const manifest = JSON.parse(fs.readFileSync(input.manifestFile, "utf8")) as ReplayManifest;
const services = JSON.parse(fs.readFileSync(input.servicesFile, "utf8")) as ReplayServices;
const hook = "globalThis[Symbol.for('omp.resume-replay.observer')]";
const smoke = manifest.purpose === "smoke";
// Parsing every module of the CLI and the plugins does not fit a child's 30 s ready window, so each
// run keeps the output under its own directory, keyed by this preload, the purpose, the path and the
// source. The runner fills it for the CLI's own sources before the first child starts
// (OMP_REPLAY_TRANSFORM_WARM=1 runs this file for that and writes no event).
const transformCache = path.join(input.runDir, "transform-cache");
fs.mkdirSync(transformCache, { recursive: true, mode: 0o700 });
const transformVersion = digest(`${fs.readFileSync(import.meta.path, "utf8")}\0${smoke}`);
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
	onSpawn: argv => {
		const file = observer.snapshot("spawn", argv);
		observer.emit({ kind: "status", name: "spawn", ok: true, file, digest: digest(JSON.stringify(argv)) });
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
// Modules imported before resume-record.ts mint ids too; each is checked once the product's decoder installs the filter.
const mintedBeforeFilter: string[] = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("omp.resume-replay.id-filter")] = (
	decode: (ids: { bits: string; count: number }) => (id: string) => boolean,
) => {
	const filter = decode(skipEntry.resume!.ids!);
	if (mintedBeforeFilter.some(uuid => filter(uuid) || filter(uuid.slice(-8))))
		throw new Error("replay-id-filter-held-an-earlier-minted-id");
	held = filter;
	observer.heldId = id => filter(id);
};
const randomUUID = (): `${string}-${string}-${string}-${string}-${string}` => {
	for (;;) {
		const suffix = (++nextUuid).toString(16).padStart(12, "0");
		const uuid = `00000000-0000-4000-8000-${suffix}`;
		if (!held) mintedBeforeFilter.push(uuid);
		else if (held(uuid) || held(uuid.slice(-8))) continue;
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

const recall = fs.readFileSync(input.recallTextFile, "utf8");
const scope = JSON.parse(manifest.scope) as unknown[];
const hindsightBase = String(scope[1]);
const hindsightUrl = new URL(hindsightBase);
const plan = input.compactionPlanFile
	? (JSON.parse(fs.readFileSync(input.compactionPlanFile, "utf8")) as ReplayCompactionPlan)
	: null;
let modelRequest = 0;
let probe = true;

function modelResponse(body: Record<string, unknown>): Response {
	const api = observer.stop.model.api;
	const usage = modelRequest === 1 && plan ? plan.usage : { input: 10, output: 3, cacheRead: 0, cacheWrite: 0 };
	const model = observer.stop.model.id;
	if (api === "anthropic-messages") {
		const events = [
			{
				type: "message_start",
				message: {
					id: `msg_replay_${modelRequest}`,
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
			{
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "text_delta",
					text:
						modelRequest === 1
							? "Synthetic replay answer."
							: "## Summary\nSynthetic replay compaction summary.\n",
				},
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: usage.output },
			},
			{ type: "message_stop" },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}
	if (api === "openai-completions") {
		const frame = {
			id: `chatcmpl_replay_${modelRequest}`,
			object: "chat.completion.chunk",
			created: Math.floor(fixedAt / 1000),
			model,
		};
		return new Response(
			[
				{
					...frame,
					choices: [
						{ index: 0, delta: { role: "assistant", content: "Synthetic replay answer." }, finish_reason: null },
					],
				},
				{
					...frame,
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: {
						prompt_tokens: usage.input + usage.cacheRead,
						completion_tokens: usage.output,
						total_tokens: usage.input + usage.cacheRead + usage.output,
						prompt_tokens_details: { cached_tokens: usage.cacheRead },
					},
				},
			]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("") + "data: [DONE]\n\n",
			{ headers: { "content-type": "text/event-stream" } },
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
let servicesInFlight = 0;
const quietWaiters: (() => void)[] = [];
async function servicesQuiet(): Promise<void> {
	for (;;) {
		if (servicesInFlight > 0) {
			const quiet = Promise.withResolvers<void>();
			quietWaiters.push(quiet.resolve);
			await quiet.promise;
		}
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		if (servicesInFlight === 0) return;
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
		if (!bank) throw new Error("replay-hindsight-route-unregistered");
		const bankId = decodeURIComponent(bank[1]!);
		const route = bank[2]!;
		let requestKind: string;
		let response: Response;
		const isProbe = probe && request.method === "GET" && route === "/config";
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
			const receipt = observer.request("hindsight", requestKind, raw, false, request.method, url);
			if (input.control === "missing-retain") {
				receipt.failed();
				return Response.json({ error: "synthetic-retain-refusal" }, { status: 422 });
			}
			const body = JSON.parse(new TextDecoder().decode(raw)) as { operation_id?: string };
			receipt.received(true);
			receipt.answered();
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
		} else throw new Error("replay-hindsight-route-unregistered");
		const receipt = observer.request("hindsight", requestKind, raw, isProbe, request.method, url);
		receipt.received(true);
		receipt.answered();
		if (isProbe) probe = false;
		return response;
	}
	// Only the recorded provider's own models.dev callers get the recorded model's catalog, and only
	// when its bytes are the ones the manifest names; any other catalog request reaches the guard.
	if (
		url.href === MODELS_DEV_CATALOG_URL &&
		request.method === "GET" &&
		modelsDevCatalog &&
		observer.catalogCaller() === observer.stop.model.provider
	) {
		const receipt = observer.request("model", "models-dev-catalog", raw, false, request.method, url);
		receipt.received(true);
		receipt.answered();
		return new Response(modelsDevCatalog, { headers: { "content-type": "application/zstd" } });
	}
	if (url.origin === REPLAY_MODEL_BASE_URL) {
		const kind = request.method === "GET" ? "models" : "completion";
		const receipt = observer.request("model", kind, raw, false, request.method, url);
		receipt.received(true);
		let response: Response;
		if (request.method === "GET" && ["/v1/models", "/models"].includes(url.pathname))
			response = Response.json({
				data: [{ id: observer.stop.model.id, type: "model", display_name: "Replay" }],
				has_more: false,
			});
		else if (
			request.method === "POST" &&
			["/v1/messages", "/messages", "/v1/chat/completions", "/chat/completions"].includes(url.pathname)
		) {
			modelRequest++;
			const body = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
			response = modelResponse(body);
			releaseListener();
			await servicesQuiet();
		} else throw new Error("replay-model-route-unregistered");
		receipt.answered();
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
		const receipt = observer.request(service, "http", raw, false, request.method, url);
		servicesInFlight++;
		try {
			const response = await network.fetch(request);
			const bytes = await response.arrayBuffer();
			const hold = service === "listener" ? listenerHold : undefined;
			if (hold && hold.state !== "released") {
				hold.held++;
				await hold.gate.promise;
			}
			receipt.received(false);
			if (response.ok || response.status === 404) receipt.answered();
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
			if (--servicesInFlight === 0) for (const wake of quietWaiters.splice(0)) wake();
		}
	}
	return guardedFetch(request);
};
globalThis.fetch = Object.assign(routedFetch, { preconnect: guardedFetch.preconnect }) as typeof fetch;

interface Insertion {
	start: number;
	end: number;
	text: string;
}
function transformed(source: string, file: string): string {
	const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const edits: Insertion[] = [];
	// Basenames repeat (src/eval/state.ts beside src/hindsight/state.ts), so a module is named by its directory too.
	const moduleName = file.split("/").slice(-2).join("/");
	const insert = (start: number, text: string): void => {
		edits.push({ start, end: start, text });
	};
	const walk = (node: ts.Node): void => {
		if (ts.isCallExpression(node)) {
			let parent: ts.Node | undefined = node.parent;
			let caught: string | undefined;
			while (parent) {
				if (ts.isCatchClause(parent)) {
					if (parent.variableDeclaration && ts.isIdentifier(parent.variableDeclaration.name))
						caught = parent.variableDeclaration.name.text;
					break;
				}
				if (ts.isFunctionLike(parent)) break;
				parent = parent.parent;
			}
			const callee = node.expression.getText(parsed);
			if (
				caught &&
				/(?:loadHistory|#loadRecallHistory|loadThenRead|#memoryReducerFallback|readReducerBranchFallback)$/.test(
					callee,
				)
			) {
				const first = node.arguments[0]?.getText(parsed);
				const directLoad = callee.endsWith("loadHistory");
				if (!directLoad || first === `${caught}.message`) {
					insert(node.getStart(parsed), `${hook}.caused(${caught},()=>`);
					insert(node.end, ")");
				}
			}
		}
		if (
			ts.isExpressionStatement(node) &&
			moduleName === "session/session-manager.ts" &&
			node.expression.getText(parsed) === "SessionManager.#storeAccepted(this.#storage, this)"
		) {
			let method: ts.Node | undefined = node.parent;
			while (method && !ts.isMethodDeclaration(method)) method = method.parent;
			if (method && ts.isMethodDeclaration(method) && method.name.getText(parsed) === "#appendTailChunk") {
				const block = node.parent;
				if (
					ts.isBlock(block) &&
					block.statements.some(statement => statement.getText(parsed).includes("writer.appendSync(chunk)"))
				)
					insert(node.end, `\n${hook}.committed(chunk,durable.confirmedSize-bytes);\n`);
				else insert(node.end, `\n${hook}.committed(chunk,startSize);\n`);
			}
		}
		if (ts.isFunctionDeclaration(node) && node.name?.text === "buildResumeRecordCandidate" && node.body) {
			insert(node.body.statements.pos, `\n${hook}.candidateBegin(source);\n`);
			for (const statement of node.body.statements)
				if (ts.isReturnStatement(statement) && statement.expression?.getText(parsed) === "record") {
					insert(statement.expression.getStart(parsed), `${hook}.candidate(`);
					insert(statement.expression.end, ",source,base)");
				}
		}
		// Each claim a manager takes is a new `#sessionClaim` object: its assignment is the acquisition.
		if (
			moduleName === "session/session-manager.ts" &&
			ts.isExpressionStatement(node) &&
			ts.isBinaryExpression(node.expression) &&
			node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			node.expression.left.getText(parsed) === "this.#sessionClaim" &&
			ts.isObjectLiteralExpression(node.expression.right)
		)
			insert(node.end, `\n${hook}.claim('acquire',this);\n`);
		// A new entry is the object literal that names its `type` and takes its id from the stream: through
		// `#freshEntryFields()` (spread itself, or as `fresh`, of which only `timestamp` is read apart) or an inline
		// `generateId(this.#takenIds())`. Its fixed id replaces the drawn one before the literal is used.
		if (
			moduleName === "session/session-manager.ts" &&
			ts.isObjectLiteralExpression(node) &&
			node.properties.some(
				property => ts.isPropertyAssignment(property) && property.name.getText(parsed) === "type",
			) &&
			node.properties.some(property =>
				ts.isSpreadAssignment(property)
					? ["this.#freshEntryFields()", "fresh"].includes(property.expression.getText(parsed))
					: ts.isPropertyAssignment(property) &&
						property.name.getText(parsed) === "id" &&
						property.initializer.getText(parsed) === "generateId(this.#takenIds())",
			)
		) {
			insert(node.getStart(parsed), `${hook}.entryId(`);
			insert(node.end, ",this.#takenIds())");
		}
		if (
			moduleName === "config/model-registry.ts" &&
			ts.isCallExpression(node) &&
			node.expression.getText(parsed) === "descriptor.createModelManagerOptions" &&
			node.arguments[0]?.getText(parsed) === "preparedConfig"
		) {
			insert(node.getStart(parsed), `${hook}.modelsDevOwner(descriptor.providerId,`);
			insert(node.end, ")");
		}
		if (
			moduleName === "config/model-registry.ts" &&
			ts.isCallExpression(node) &&
			node.expression.getText(parsed) === "this.#discoverWithModelManager" &&
			node.arguments[0]
		) {
			insert(node.getStart(parsed), `${hook}.discovering(${node.arguments[0].getText(parsed)}.providerId,()=>`);
			insert(node.end, ")");
		}
		if (
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "run" &&
			moduleName === "session/sql-session-storage.ts" &&
			node.body
		)
			insert(node.body.statements.pos, `\n${hook}.sqlParameters(query.sql,query.params,values);\n`);
		if (
			ts.isFunctionDeclaration(node) &&
			(node.name?.text === "readSessionHeaderId" ||
				node.name?.text === "readSessionHeads" ||
				node.name?.text === "scanSessionFileOnce") &&
			node.body
		)
			insert(node.body.statements.pos, `\n${hook}.purpose('lookup-header');\n`);
		if (ts.isFunctionDeclaration(node) && node.name?.text === "readSessionHead" && node.body)
			insert(node.body.statements.pos, `\n${hook}.purpose('open-header');\n`);
		if (ts.isFunctionDeclaration(node) && node.name?.text === "readTranscriptTail" && node.body)
			insert(node.body.statements.pos, `\n${hook}.purpose('open-walk');\n`);
		if (ts.isFunctionDeclaration(node) && node.name?.text === "rewriteLegacyExtensionSource" && node.body) {
			for (const statement of node.body.statements)
				if (ts.isReturnStatement(statement) && statement.expression) {
					insert(statement.expression.getStart(parsed), `${hook}.extensionSource(`);
					insert(statement.expression.end, ",importerPath)");
				}
		}
		if (moduleName === "rpc/rpc-mode.ts" && ts.isCaseClause(node)) {
			if (node.expression.getText(parsed) === '"get_state"')
				insert(node.statements.pos, `\n${hook}.emit({kind:'status',name:'get-state',ok:true});\n`);
			if (node.expression.getText(parsed) === '"prompt"') insert(node.statements.pos, `\n${hook}.beginTurn();\n`);
		}
		if (
			moduleName === "rpc/rpc-mode.ts" &&
			ts.isExpressionStatement(node) &&
			node.expression.getText(parsed) === "startupSettled.resolve()"
		)
			insert(node.end, `\n${hook}.emit({kind:'status',name:'startup-complete',ok:true});\n`);
		if (ts.isThrowStatement(node) && node.expression) {
			insert(node.expression.getStart(parsed), `${hook}.thrown(`);
			insert(node.expression.end, `,${JSON.stringify(moduleName)})`);
		}
		if (ts.isClassDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
			const name = node.name.text;
			const position = node.members.pos;
			if (name === "SessionManager")
				insert(
					position,
					`\n__replaySnapshot(reducer) { const records=this.#history?.compactionId; return {history:this.#history??null,claim:this.#sessionClaim??null,confirmed:this.#heldWriterLease()!==undefined,lost:this.#storage.sessionClaimLost?.(this.#sessionId)===true,path:this.#sessionFile??null,state:reducer&&typeof reducer==='object'?captureSessionReducer(reducer,this.#entries,this.#index.branchView(false),Date.now(),this.#header.id,records):undefined}; }\n`,
				);
			if (name === "HindsightSessionState")
				insert(
					position,
					`\n__replayIdle(){return !this.#retainRun&&!this.#pendingRetain&&!this.#heldRetainTimer;}\n__replayScope(){return this.#retainScope();}\n`,
				);
			if (name === "HindsightRetainQueue")
				insert(position, `\n__replayIdle(){return !this.#flushing&&!this.#timer&&this.#pending===0;}\n`);
			if (name === "SessionMaintenance")
				insert(
					position,
					`\n__replaySnapshot(){return {model:this.#model,settings:this.#compactionSettings,window:this.#compactionWindow};}\n`,
				);
			if (name === "SqlSessionStorageBackend") insert(position, `\n__replayClient(){return this.#client;}\n`);
			for (const member of node.members) {
				if (!ts.isMethodDeclaration(member) || !member.body || !member.name) continue;
				const method = member.name.getText(parsed);
				if (name === "SessionManager" && method === "#notifyEntryAppended")
					insert(member.body.statements.pos, `\n${hook}.manager(this);\n`);
				if (name === "SessionManager" && method === "#adoptLoadedTranscript")
					insert(member.body.end - 1, `\n${hook}.manager(this);\n`);
				if (name === "SessionManager" && method === "#memoryReducerFallback")
					insert(member.body.statements.pos, `\n${hook}.fallback(cause);\n`);
				if (name === "SessionManager" && method === "#readTranscriptTail")
					insert(member.body.statements.pos, `\n${hook}.purpose('open-walk');\n`);
				if (name === "SessionManager" && method === "#releaseHeldPaths")
					insert(member.body.statements.pos, `\n${hook}.claim('release');\n`);
				if (name === "SqlSessionStorageBackend" && method === "#runClaim")
					insert(member.body.statements.pos, `\n${hook}.purpose('lease-header');\n`);
				if (name === "SqlSessionStorageBackend" && method === "#beat")
					insert(member.body.end - 1, `\n${hook}.claim('heartbeat');\n`);
				// An in-place title-slot rewrite is no append: it reports its bytes once the file write landed, or once
				// the indexed store's commit settled.
				if (name === "FileSessionStorage" && method === "updateSessionTitle") {
					const write = member.body.statements.find(ts.isTryStatement);
					if (write?.tryBlock.statements.some(statement => statement.getText(parsed).startsWith("const buf =")))
						insert(write.tryBlock.end - 1, `\n${hook}.titleSlot(fpath,buf);\n`);
				}
				if (name === "IndexedSessionStorage" && method === "updateSessionTitle")
					insert(member.body.end - 1, `\n${hook}.titleSlot(path,serializeTitleSlot(title));\n`);
			}
		}
		if (
			moduleName === "extensions/legion.ts" &&
			ts.isIfStatement(node) &&
			node.expression.getText(parsed) === "capabilityClaim !== undefined"
		)
			edits.push({
				start: node.expression.getStart(parsed),
				end: node.expression.end,
				text: `capabilityClaim !== undefined && ${hook}.capabilitiesDisabled()`,
			});
		ts.forEachChild(node, walk);
	};
	walk(parsed);
	const appendices: Record<string, string> = {
		"session/session-history-error.ts": `${hook}.setErrorType(SessionHistoryNotLoadedError);`,
		"session/session-manager.ts": `${hook}.instrumentClass(SessionManager,'SessionManager');${hook}.instrumentOpen(SessionManager);`,
		"session/session-storage.ts": `${hook}.instrumentStorageConstructor(FileSessionStorage);`,
		"session/sql-session-storage.ts": `${hook}.instrumentSql(SqlSessionStorage);${hook}.instrumentBackend(SqlSessionStorageBackend);`,
		"session/agent-session.ts": `${hook}.instrumentAgent(AgentSession);`,
		"hindsight/state.ts": `${hook}.instrumentClass(HindsightSessionState,'HindsightSessionState',['maybeRetainOnAgentEnd','beforeAgentStartPrompt']);`,
		"session/session-maintenance.ts": `${hook}.instrumentClass(SessionMaintenance,'SessionMaintenance',['runAutoCompaction','shake','dropImages']);`,
		"hindsight/bank.ts": `const __replayComputeScope=computeBankScope; computeBankScope=(...args)=>{const result=__replayComputeScope(...args);${hook}.projectScope(result,args[1]);return result;};`,
		"extensions/legion.ts": `setLegionCapabilityHostForTests(()=>${hook}.capabilityHost());`,
		"session/resume-record.ts": `globalThis[Symbol.for('omp.resume-replay.id-filter')](readResumeIdSet);`,
		"session/cold-entry-policy.ts": smoke ? `registerCarryRule('test.memory-window-padding','none');` : "",
	};
	for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end))
		source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
	return `${source}\n;${appendices[moduleName] ?? ""}\n`;
}

function cachedTransform(source: string, file: string): string {
	const cached = path.join(transformCache, `${digest(`${transformVersion}\0${file}\0${source}`)}.ts`);
	if (fs.existsSync(cached)) return fs.readFileSync(cached, "utf8");
	const contents = transformed(source, file);
	const temporary = `${cached}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, contents, { mode: 0o600 });
	fs.renameSync(temporary, cached);
	return contents;
}

// Plugin modules reach `transformed` through the loader's own rewrite (`extensionSource`), so this hook leaves them to the loader.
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
		build.onLoad({ filter: /^[^?]*\/coding-agent\/src\/[^?]*\.ts(?:\?.*)?$/ }, args => {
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
	const command = JSON.parse(fs.readFileSync(commandFile, "utf8")) as { id: number; name: "turn" | "settle" };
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
	observer.flushMismatches();
	observer.emit({ kind: "status", name: "process-end", ok: true });
	// The peak over the child's whole life; events sample RSS only when they are written. maxRSS is in KiB on Linux.
	fs.writeFileSync(path.join(input.processDir, "peak-rss.json"), JSON.stringify({ bytes: process.resourceUsage().maxRSS * 1024 }), { mode: 0o600 });
});
