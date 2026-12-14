/**
 * C9's two S rows (design note v3 §7 item 7): on the fork release, a send that a dispatch hold
 * delays past a models.yml `!command` key's `apiKeyMaxAgeSeconds` carries the key resolved after
 * that hold, inside `fetchAuthorizedAtWire`'s wire step, on the stacks that send a provider key or
 * a credential made from it through it: Devin chat, GitLab Duo, Codex SSE and the V2
 * Codex-transport compaction branch. A first send that no hold delayed keeps the fields the call
 * built, and a provider without the setting resolves nothing again and rewrites nothing.
 *
 * Each park lasts at least one event-loop turn, so the barrier sees it as a park, and the key's
 * output ages 3 s, past the 2 s limit, while the hold is parked. Each case logs every ask of the
 * hold beside every request the raw fetch receives, so it shows which barrier each park held.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import {
	type CompactionPreparation,
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
} from "@oh-my-pi/pi-agent-core/compaction";
import { type ApiKeyResolver, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { clearGitLabDuoDirectAccessCache, getGitLabDuoModels } from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import type {
	AssistantMessage,
	Context,
	DispatchHold,
	FetchImpl,
	Model,
	TransportWrapper,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AssignModelRequestSchema,
	AssignModelResponseSchema,
	type GetChatMessageRequest,
	GetChatMessageRequestSchema,
	GetChatMessageResponseSchema,
	GetUserJwtRequestSchema,
	GetUserJwtResponseSchema,
	ModelAssignmentSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { sse, textEvents } from "../../ai/test/fixtures/openai-responses-server";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";

const PROVIDER = "key-provider";
const AGE_MS = 3_000;
const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

let dir: string;
let clocks: { monotonicMs: number; wallMs: number };
let storage: AuthStorage;

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-s-holds-"));
	// The key's age is read on both clocks; they move only when a case ages the key.
	clocks = { monotonicMs: 1_000_000, wallMs: Date.now() };
	vi.spyOn(performance, "now").mockImplementation(() => clocks.monotonicMs);
	vi.spyOn(Date, "now").mockImplementation(() => clocks.wallMs);
	vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	storage = await AuthStorage.create(":memory:");
	clearGitLabDuoDirectAccessCache();
});

afterEach(() => {
	vi.restoreAllMocks();
	clearConfigValueCache();
	clearGitLabDuoDirectAccessCache();
	storage.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The key command, its provider and the hold
// ---------------------------------------------------------------------------

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** A key command that prints the token the test last emitted and counts its runs. */
interface KeySource {
	readonly command: string;
	token(n: number): string;
	/** Make the command's next run print token `n`. */
	emit(n: number): void;
	runs(): number;
}

function keySource(token: (n: number) => string): KeySource {
	const tokenFile = path.join(dir, "token.txt");
	const counterFile = path.join(dir, "runs.txt");
	fs.writeFileSync(tokenFile, token(1));
	fs.writeFileSync(counterFile, "");
	const command =
		process.platform === "win32"
			? `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
					`const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(counterFile)},"1");process.stdout.write(fs.readFileSync(${JSON.stringify(tokenFile)},"utf8").trim());`,
				)}`
			: `printf 1 >> ${shellQuote(counterFile)}; IFS= read -r token < ${shellQuote(tokenFile)}; printf %s "$token"`;
	return {
		command,
		token,
		emit: n => fs.writeFileSync(tokenFile, token(n)),
		runs: () => fs.readFileSync(counterFile, "utf8").length,
	};
}

function base64urlJson(value: object): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** A Codex access token naming account `acct-<n>`; the first token's residency is `us`, every later one's `eu`. */
function codexToken(n: number): string {
	const claims = {
		"https://api.openai.com/auth": {
			chatgpt_account_id: ["acct", n].join("-"),
			chatgpt_data_residency: n === 1 ? "us" : "eu",
		},
	};
	return [base64urlJson({ alg: "none" }), base64urlJson(claims), "signature"].join(".");
}

/** The models.yml provider whose `!command` key every case sends, with its resolver counting its calls. */
interface KeyedProvider {
	source: KeySource;
	registry: ModelRegistry;
	resolver: ApiKeyResolver;
	resolutions(): number;
}

async function keyedProvider(
	limited: boolean,
	token: (n: number) => string = n => ["key", n].join("-"),
): Promise<KeyedProvider> {
	const source = keySource(token);
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(
		modelsPath,
		JSON.stringify({
			providers: {
				[PROVIDER]: {
					api: "openai-codex-responses",
					baseUrl: "https://codex.example/backend-api",
					apiKey: `!${source.command}`,
					...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
					models: [{ id: "codex-model", name: "Codex model" }],
				},
			},
		}),
	);
	const registry = new ModelRegistry(storage, modelsPath);
	const resolve = registry.resolver(PROVIDER);
	let resolutions = 0;
	return {
		source,
		registry,
		resolver: ctx => {
			resolutions++;
			return resolve(ctx);
		},
		resolutions: () => resolutions,
	};
}

/** Move both clocks past the limit, and make the key command print token `next` from its next run. */
function age(source: KeySource, next: number): void {
	clocks.monotonicMs += AGE_MS;
	clocks.wallMs += AGE_MS;
	source.emit(next);
}

/** Ages the key to its next token on each call: token 2, then 3, and so on. */
function ager(source: KeySource): () => void {
	let token = 1;
	return () => age(source, ++token);
}

interface HoldScript {
	/** Whether the hold parks on this ask; asks are counted from 1 across every barrier of the call. */
	parkOn?: (ask: number) => boolean;
	/** Runs while the hold is parked, one event-loop turn after the ask. */
	whileParked?: (ask: number) => void;
	/** Runs at every ask before the hold answers. */
	onAsk?: (ask: number) => void;
}

/**
 * The caller's dispatch hold, asked at every barrier of the call in order. It parks on the asks
 * its script names, and while a case has closed it (its probe then reads closed); otherwise it
 * answers at once. `log` records `hold` for an ask answered at once and `park` for a parked one;
 * each edge adds the requests it receives.
 */
class ScriptedHold {
	closed = false;
	readonly log: string[] = [];
	readonly hold: DispatchHold;
	#asks = 0;
	#reported = false;

	constructor(script: HoldScript) {
		const hold: DispatchHold = () => {
			const ask = ++this.#asks;
			script.onAsk?.(ask);
			if (!this.closed && !script.parkOn?.(ask)) {
				this.log.push("hold");
				return undefined;
			}
			this.log.push("park");
			return (async () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
				script.whileParked?.(ask);
				this.closed = false;
			})();
		};
		hold.isClosed = () => this.closed;
		hold.onDispatch = () => {
			this.#reported = true;
		};
		this.hold = hold;
	}

	/** Whether the request reaching the raw fetch now went out through a barrier of this hold; reading clears it. */
	takeHeld(): boolean {
		const held = this.#reported;
		this.#reported = false;
		return held;
	}

	/** The log up to the last park: where each park held the call, which is the same with and without the setting. */
	throughLastPark(): string[] {
		return this.log.slice(0, this.log.lastIndexOf("park") + 1);
	}
}

const onAsks =
	(...asks: number[]) =>
	(ask: number): boolean =>
		asks.includes(ask);

function requestUrl(input: string | URL | Request): string {
	return input instanceof Request ? input.url : String(input);
}

function sentHeaders(input: string | URL | Request, init?: RequestInit): Headers {
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
	return headers;
}

const serviceUnavailable = (): Response => new Response("upstream unavailable", { status: 503 });

// ---------------------------------------------------------------------------
// Devin
// ---------------------------------------------------------------------------

/** A router model, so the chat's wire step runs AssignModel behind the call's hold. */
function devinModel(): Model<"devin-agent"> {
	return buildModel({
		id: "devin-router-fixture",
		name: "Devin router fixture",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://devin.example",
		requestModelId: "adaptive",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		compat: { modelRouter: true },
	});
}

/** The user JWT Devin's edge mints for `key`: it names the key and outlives every case. */
function userJwtFor(key: string): string {
	return [
		base64urlJson({ alg: "none" }),
		base64urlJson({ key, exp: Math.floor(Date.now() / 1000) + 3600 }),
		"sig",
	].join(".");
}

/** The key a {@link userJwtFor} token names. */
function userJwtKey(jwt: string | undefined): string | undefined {
	const claims: unknown = JSON.parse(Buffer.from(jwt?.split(".")[1] ?? "", "base64url").toString("utf8") || "{}");
	return claims && typeof claims === "object" && "key" in claims ? String(claims.key) : undefined;
}

function assignmentFor(key: string): string {
	return ["assignment", key].join(":");
}

function devinChatRequest(body: RequestInit["body"]): GetChatMessageRequest {
	const framed = new Uint8Array(body as Uint8Array);
	const length = new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(1, false);
	const message = framed.subarray(5, 5 + length);
	return fromBinary(GetChatMessageRequestSchema, framed[0] & 0x01 ? gunzipSync(message) : message);
}

/** One request the raw fetch below Devin's transport received. `held`: it went out through a barrier of the call's hold. */
type DevinSend =
	| { op: "auth" | "assign"; key: string; held: boolean }
	| { op: "chat"; key: string; held: boolean; userJwt: string | undefined; assignment: string | undefined };

/** What a chat carried: its key, the key its user JWT was minted from, and its assignment JWT. */
interface DevinChat {
	key: string;
	userJwt: string | undefined;
	assignment: string | undefined;
}

function chatFor(key: string): DevinChat {
	return { key, userJwt: key, assignment: assignmentFor(key) };
}

interface DevinEdge {
	fetch: FetchImpl;
	sends: DevinSend[];
	chats(): DevinChat[];
	assignments(): Array<{ key: string; held: boolean }>;
}

/**
 * Devin's edge as the raw fetch below the transport: the JWTs it hands out name the key they came
 * from. `react` sees each request as it arrives, after the earlier ones, and may answer it instead.
 */
function devinEdge(
	hold: ScriptedHold,
	react?: (send: DevinSend, sends: DevinSend[]) => Response | undefined,
): DevinEdge {
	const sends: DevinSend[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const held = hold.takeHeld();
		const url = requestUrl(input);
		const body = init?.body as Uint8Array;
		let send: DevinSend;
		if (url.includes("GetUserJwt")) {
			send = { op: "auth", key: fromBinary(GetUserJwtRequestSchema, body).metadata?.apiKey ?? "", held };
		} else if (url.includes("AssignModel")) {
			send = { op: "assign", key: fromBinary(AssignModelRequestSchema, body).metadata?.apiKey ?? "", held };
		} else {
			const chat = devinChatRequest(body);
			send = {
				op: "chat",
				key: chat.metadata?.apiKey ?? "",
				held,
				userJwt: userJwtKey(chat.metadata?.userJwt),
				assignment: chat.modelAssignmentJwt,
			};
		}
		sends.push(send);
		hold.log.push(send.op);
		const reaction = react?.(send, sends);
		if (reaction) return reaction;
		if (send.op === "auth") {
			return new Response(
				toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: userJwtFor(send.key) })),
			);
		}
		if (send.op === "assign") {
			const assignment = create(ModelAssignmentSchema, {
				modelUid: ["model", send.key].join(":"),
				assignmentJwt: assignmentFor(send.key),
			});
			return new Response(toBinary(AssignModelResponseSchema, create(AssignModelResponseSchema, { assignment })));
		}
		const payload = toBinary(
			GetChatMessageResponseSchema,
			create(GetChatMessageResponseSchema, { deltaText: "ok", stopReason: StopReason.STOP_PATTERN }),
		);
		const frame = new Uint8Array(5 + payload.length);
		new DataView(frame.buffer).setUint32(1, payload.length, false);
		frame.set(payload, 5);
		return new Response(frame);
	};
	return {
		fetch,
		sends,
		chats: () =>
			sends.flatMap(send =>
				send.op === "chat" ? [{ key: send.key, userJwt: send.userJwt, assignment: send.assignment }] : [],
			),
		assignments: () => sends.flatMap(send => (send.op === "assign" ? [{ key: send.key, held: send.held }] : [])),
	};
}

/** Sends a chat that drew a 503 once more, as a caller's transport wrapper: the later send of the same request. */
function resendChatOn503(): TransportWrapper {
	return next => async (input, init) => {
		const response = await next(input, init);
		if (response.status !== 503 || !requestUrl(input).includes("GetChatMessage")) return response;
		await response.arrayBuffer();
		return next(input, init);
	};
}

function devinCall(
	keyed: KeyedProvider,
	hold: ScriptedHold,
	edge: DevinEdge,
	wrapTransport?: TransportWrapper,
): Promise<AssistantMessage> {
	return streamSimple(devinModel(), context, {
		apiKey: keyed.resolver,
		beforeDispatch: hold.hold,
		fetch: edge.fetch,
		...(wrapTransport ? { wrapTransport } : {}),
	}).result();
}

/** One authorizer pass of the router model with `key`: AssignModel, then the chat. */
function devinPass(key: string): Array<Pick<DevinSend, "op" | "key">> {
	return [
		{ op: "assign", key },
		{ op: "chat", key },
	];
}

function opsAndKeys(sends: DevinSend[]): Array<Pick<DevinSend, "op" | "key">> {
	return sends.map(({ op, key }) => ({ op, key }));
}

// ---------------------------------------------------------------------------
// GitLab Duo
// ---------------------------------------------------------------------------

/** The direct-access token GitLab's exchange answers for `pat`. */
function directTokenFor(pat: string): string {
	return ["direct", pat].join(":");
}

function instanceFor(pat: string): string {
	return ["instance", pat].join(":");
}

function anthropicAnswer(): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "message-duo",
				type: "message",
				role: "assistant",
				content: [],
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

interface GitLabModelSend {
	authorization: string | null;
	instance: string | null;
}

interface GitLabEdge {
	fetch: FetchImpl;
	/** The PAT each token exchange carried. */
	exchanges: string[];
	sends: GitLabModelSend[];
}

/** GitLab's token exchange and the AI gateway's Anthropic proxy as the raw fetch; `react` may answer the `n`th model send instead. */
function gitlabEdge(hold: ScriptedHold, react?: (n: number) => Response | undefined): GitLabEdge {
	const exchanges: string[] = [];
	const sends: GitLabModelSend[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const headers = sentHeaders(input, init);
		if (new URL(requestUrl(input)).pathname === "/api/v4/ai/third_party_agents/direct_access") {
			const pat = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
			exchanges.push(pat);
			hold.log.push("exchange");
			return Response.json({ token: directTokenFor(pat), headers: { "X-Gitlab-Instance-Id": instanceFor(pat) } });
		}
		sends.push({ authorization: headers.get("authorization"), instance: headers.get("x-gitlab-instance-id") });
		hold.log.push("send");
		return react?.(sends.length) ?? anthropicAnswer();
	};
	return { fetch, exchanges, sends };
}

function gitlabSendFor(pat: string): GitLabModelSend {
	return { authorization: `Bearer ${directTokenFor(pat)}`, instance: instanceFor(pat) };
}

function gitlabCall(keyed: KeyedProvider, hold: ScriptedHold, edge: GitLabEdge): Promise<AssistantMessage> {
	const model = getGitLabDuoModels().find(candidate => candidate.id === "duo-chat-sonnet-4-5");
	if (!model) throw new Error("GitLab Duo model duo-chat-sonnet-4-5 is missing");
	return streamSimple(model, context, {
		apiKey: keyed.resolver,
		beforeDispatch: hold.hold,
		fetch: edge.fetch,
	}).result();
}

// ---------------------------------------------------------------------------
// Codex SSE and V2 Codex-transport compaction
// ---------------------------------------------------------------------------

interface CodexSend {
	credential: string | undefined;
	account: string | null;
	residency: string | null;
}

/** What a Codex request carries for token `n`: the token, and the account and residency it names. */
function codexSendFor(n: number): CodexSend {
	return { credential: codexToken(n), account: ["acct", n].join("-"), residency: n === 1 ? "us" : "eu" };
}

function codexEdge(hold: ScriptedHold, answer: (n: number) => Response): { fetch: FetchImpl; sends: CodexSend[] } {
	const sends: CodexSend[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const headers = sentHeaders(input, init);
		sends.push({
			credential: headers.get("authorization")?.replace(/^Bearer /, ""),
			account: headers.get("chatgpt-account-id"),
			residency: headers.get("x-openai-internal-codex-residency"),
		});
		hold.log.push("send");
		return answer(sends.length);
	};
	return { fetch, sends };
}

function codexModel(keyed: KeyedProvider): Model {
	const model = keyed.registry.find(PROVIDER, "codex-model");
	if (!model) throw new Error(`Expected the Codex model: ${JSON.stringify(keyed.registry.getError())}`);
	return model;
}

function codexCall(keyed: KeyedProvider, hold: ScriptedHold, fetch: FetchImpl): Promise<AssistantMessage> {
	return streamSimple(codexModel(keyed), context, {
		apiKey: keyed.resolver,
		beforeDispatch: hold.hold,
		preferWebsockets: false,
		fetch,
	}).result();
}

const codexAnswer = (): Response => sse(textEvents("ok", "resp_codex"));

const compactionAnswer = (): Response =>
	sse([
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "compaction", encrypted_content: "summary" },
		},
		{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
	]);

/** A whole-history V2 compaction of the Codex provider's model, which goes through the Codex transport. */
function compactThroughCodex(keyed: KeyedProvider, hold: ScriptedHold, fetch: FetchImpl): Promise<unknown> {
	const model: Model = { ...codexModel(keyed), remoteCompaction: { enabled: true, v2StreamingEnabled: true } };
	const preparation: CompactionPreparation = {
		firstKeptEntryId: "kept",
		messagesToSummarize: [{ role: "user", content: "summarize this", timestamp: 1 }],
		turnPrefixMessages: [],
		recentMessages: [],
		isSplitTurn: false,
		tokensBefore: 1_000,
		fileOps: createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: true },
	};
	return compact(preparation, model, keyed.resolver, undefined, undefined, {
		beforeDispatch: hold.hold,
		preferWebsockets: false,
		fetch,
	});
}

// ---------------------------------------------------------------------------
// C9 (S, held later send)
// ---------------------------------------------------------------------------

describe("C9 S row, held later send: the first send goes out unheld and draws a status the stack sends again; the later send is held while the key ages", () => {
	for (const limited of [true, false]) {
		test(
			limited
				? "Devin chat: the later chat carries the new key with a user JWT and an assignment JWT minted from it"
				: "Devin chat without apiKeyMaxAgeSeconds: the held later chat resolves nothing and carries what S sends",
			async () => {
				const keyed = await keyedProvider(limited);
				const hold = new ScriptedHold({ whileParked: () => age(keyed.source, 2) });
				const edge = devinEdge(hold, (send, sends) => {
					if (send.op !== "chat" || sends.filter(earlier => earlier.op === "chat").length !== 1) return undefined;
					hold.closed = true;
					return serviceUnavailable();
				});
				const result = await devinCall(keyed, hold, edge, resendChatOn503());

				const first = keyed.source.token(1);
				expect(hold.throughLastPark()).toEqual(["hold", "auth", "hold", "hold", "assign", "chat", "park"]);
				expect(edge.chats()).toEqual([chatFor(first), chatFor(limited ? keyed.source.token(2) : first)]);
				expect(result.stopReason).toBe("stop");
				if (!limited) {
					expect(opsAndKeys(edge.sends)).toEqual([
						{ op: "auth", key: first },
						...devinPass(first),
						...devinPass(first),
					]);
					expect(hold.log).toEqual([
						"hold",
						"auth",
						"hold",
						"hold",
						"assign",
						"chat",
						"park",
						"hold",
						"assign",
						"chat",
					]);
					expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
				}
			},
		);
	}

	for (const limited of [true, false]) {
		test(
			limited
				? "GitLab Duo: the Anthropic client's retry after a 503 carries a token minted from the new PAT"
				: "GitLab Duo without apiKeyMaxAgeSeconds: the held retry resolves nothing and carries the first token",
			async () => {
				const keyed = await keyedProvider(limited);
				const hold = new ScriptedHold({ whileParked: () => age(keyed.source, 2) });
				const edge = gitlabEdge(hold, n => {
					if (n !== 1) return undefined;
					hold.closed = true;
					return serviceUnavailable();
				});
				const result = await gitlabCall(keyed, hold, edge);

				const first = keyed.source.token(1);
				const later = limited ? keyed.source.token(2) : first;
				expect(hold.throughLastPark()).toEqual(["hold", "hold", "exchange", "hold", "send", "park"]);
				expect(edge.sends).toEqual([gitlabSendFor(first), gitlabSendFor(later)]);
				expect(edge.exchanges.at(-1)).toBe(later);
				expect(result.stopReason).toBe("stop");
				if (!limited) {
					expect(edge.exchanges).toEqual([first]);
					expect(hold.log).toEqual(["hold", "hold", "exchange", "hold", "send", "park", "send"]);
					expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
				}
			},
		);
	}

	for (const limited of [true, false]) {
		test(
			limited
				? "Codex SSE: the retry after a 429 carries the new token with its own account and residency"
				: "Codex SSE without apiKeyMaxAgeSeconds: the held retry resolves nothing and carries the first token",
			async () => {
				const keyed = await keyedProvider(limited, codexToken);
				const hold = new ScriptedHold({ whileParked: () => age(keyed.source, 2) });
				const edge = codexEdge(hold, n => {
					if (n !== 1) return codexAnswer();
					hold.closed = true;
					return new Response(
						JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests" } }),
						{
							status: 429,
							headers: { "content-type": "application/json", "retry-after": "0" },
						},
					);
				});
				const result = await codexCall(keyed, hold, edge.fetch);

				expect(hold.throughLastPark()).toEqual(["hold", "hold", "send", "park"]);
				expect(edge.sends).toEqual([codexSendFor(1), codexSendFor(limited ? 2 : 1)]);
				expect(result.stopReason).toBe("stop");
				if (!limited) {
					expect(hold.log).toEqual(["hold", "hold", "send", "park", "send"]);
					expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
				}
			},
		);
	}
});

// ---------------------------------------------------------------------------
// C9 (S, held first send)
// ---------------------------------------------------------------------------

describe("C9 S row, held first send: Devin chat on a router model (barriers in order: the chokepoint, T, AssignModel inside T's wire step)", () => {
	test("no park: with the key aged while the chokepoint's hold answers at once, the chat goes as built and nothing is resolved again", async () => {
		const keyed = await keyedProvider(true);
		const hold = new ScriptedHold({ onAsk: ask => ask === 1 && age(keyed.source, 2) });
		const edge = devinEdge(hold);
		const result = await devinCall(keyed, hold, edge);

		const first = keyed.source.token(1);
		expect(edge.chats()).toEqual([chatFor(first)]);
		expect(opsAndKeys(edge.sends)).toEqual([{ op: "auth", key: first }, ...devinPass(first)]);
		expect(hold.log).toEqual(["hold", "auth", "hold", "hold", "assign", "chat"]);
		expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
		expect(result.stopReason).toBe("stop");
	});

	interface DevinVariant {
		name: string;
		parkOn: (ask: number) => boolean;
		/** Where the parks held the call. */
		barriers: string[];
		/** The token the chat carries: the one the key aged to in the last park. */
		sent: number;
		/** For an AssignModel variant: AssignModel's held request goes out once in the pass. */
		assignModelHeldOnce?: boolean;
		/** For the two-park variant: the call-start GetUserJwt carries the key resolved early after the chokepoint park. */
		earlyAuth?: number;
	}

	const variants: DevinVariant[] = [
		{ name: "parked at the chokepoint", parkOn: onAsks(1), barriers: ["park"], sent: 2 },
		{
			name: "parked at T (a gate that closes after the chokepoint answered)",
			parkOn: onAsks(2),
			barriers: ["hold", "auth", "park"],
			sent: 2,
		},
		{
			name: "AssignModel (a), an as-built first round: AssignModel's hold parks",
			parkOn: onAsks(3),
			barriers: ["hold", "auth", "hold", "park"],
			sent: 2,
			assignModelHeldOnce: true,
		},
		{
			name: "AssignModel (b), a round that applied an early resolution after a chokepoint park: AssignModel's hold parks",
			parkOn: onAsks(1, 3),
			barriers: ["park", "auth", "hold", "park"],
			sent: 3,
			assignModelHeldOnce: true,
		},
		{
			name: "AssignModel (e), a hold that parks every time it is asked",
			parkOn: () => true,
			barriers: ["park", "auth", "park", "park"],
			sent: 4,
			assignModelHeldOnce: true,
		},
		{
			name: "two parks: after a chokepoint park GetUserJwt resolves early, then T parks",
			parkOn: onAsks(1, 2),
			barriers: ["park", "auth", "park"],
			sent: 3,
			earlyAuth: 2,
		},
	];

	for (const variant of variants) {
		for (const limited of [true, false]) {
			test(
				limited
					? `${variant.name}: the chat carries the key resolved after the last park, with JWTs minted from it`
					: `${variant.name}, without apiKeyMaxAgeSeconds: nothing is resolved again and the chat carries what S sends`,
				async () => {
					const keyed = await keyedProvider(limited);
					const hold = new ScriptedHold({ parkOn: variant.parkOn, whileParked: ager(keyed.source) });
					const edge = devinEdge(hold);
					const result = await devinCall(keyed, hold, edge);

					const first = keyed.source.token(1);
					expect(hold.throughLastPark()).toEqual(variant.barriers);
					expect(edge.chats()).toEqual([chatFor(limited ? keyed.source.token(variant.sent) : first)]);
					expect(result.stopReason).toBe("stop");
					if (!limited) {
						expect(opsAndKeys(edge.sends)).toEqual([{ op: "auth", key: first }, ...devinPass(first)]);
						expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
						return;
					}
					if (variant.assignModelHeldOnce) {
						expect(edge.assignments().filter(assignment => assignment.held)).toHaveLength(1);
					}
					if (variant.earlyAuth !== undefined) {
						expect(edge.sends[0]).toEqual({
							op: "auth",
							key: keyed.source.token(variant.earlyAuth),
							held: false,
						});
					}
				},
			);
		}
	}

	for (const limited of [true, false]) {
		test(
			limited
				? "AssignModel (c), a later send whose round rereads in T's own preparation: AssignModel's hold parks in that pass, and the later chat carries the key resolved after it"
				: "AssignModel (c) without apiKeyMaxAgeSeconds: the later pass resolves nothing and its chat carries what S sends",
			async () => {
				const keyed = await keyedProvider(limited);
				// Ask 4 is T's round for the later send; ask 5 is that pass's AssignModel.
				const hold = new ScriptedHold({ parkOn: onAsks(5), whileParked: () => age(keyed.source, 3) });
				const edge = devinEdge(hold, (send, sends) => {
					if (send.op !== "chat" || sends.filter(earlier => earlier.op === "chat").length !== 1) return undefined;
					// The key is already past the limit when the later send's round prepares.
					age(keyed.source, 2);
					return serviceUnavailable();
				});
				const result = await devinCall(keyed, hold, edge, resendChatOn503());

				const first = keyed.source.token(1);
				expect(hold.throughLastPark()).toEqual(["hold", "auth", "hold", "hold", "assign", "chat", "hold", "park"]);
				expect(edge.chats()).toEqual([chatFor(first), chatFor(limited ? keyed.source.token(3) : first)]);
				// One held AssignModel in each authorizer pass: the first send's and the later send's.
				expect(edge.assignments().filter(assignment => assignment.held)).toHaveLength(2);
				expect(result.stopReason).toBe("stop");
				if (!limited) {
					expect(opsAndKeys(edge.sends)).toEqual([
						{ op: "auth", key: first },
						...devinPass(first),
						...devinPass(first),
					]);
					expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
				}
			},
		);
	}

	for (const limited of [true, false]) {
		test(
			limited
				? "AssignModel (d), a first-send round repeated after a gate closed during it: AssignModel's hold parks in the repeated round, and the chat carries the key resolved after it"
				: "AssignModel (d) without apiKeyMaxAgeSeconds: the repeated round resolves nothing and the chat carries what S sends",
			async () => {
				const keyed = await keyedProvider(limited);
				// Ask 4 is T's repeated round, parked by the closed gate; ask 5 is that round's AssignModel.
				const hold = new ScriptedHold({ parkOn: onAsks(5), whileParked: ager(keyed.source) });
				const edge = devinEdge(hold, (send, sends) => {
					if (send.op === "assign" && sends.filter(earlier => earlier.op === "assign").length === 1) {
						hold.closed = true;
					}
					return undefined;
				});
				const result = await devinCall(keyed, hold, edge);

				const first = keyed.source.token(1);
				expect(hold.throughLastPark()).toEqual(["hold", "auth", "hold", "hold", "assign", "park", "park"]);
				expect(edge.chats()).toEqual([chatFor(limited ? keyed.source.token(3) : first)]);
				// One held AssignModel in each authorizer pass: the first round's and the repeated round's.
				expect(edge.assignments().filter(assignment => assignment.held)).toHaveLength(2);
				expect(result.stopReason).toBe("stop");
				if (!limited) {
					expect(opsAndKeys(edge.sends)).toEqual([
						{ op: "auth", key: first },
						{ op: "assign", key: first },
						...devinPass(first),
					]);
					expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
				}
			},
		);
	}

	describe("AssignModel (f), an as-built first round whose key changes while AssignModel's hold is parked", () => {
		test("a second AssignModel goes out unheld with the new key, and the chat carries the new key, user JWT and assignment JWT", async () => {
			const keyed = await keyedProvider(true);
			const hold = new ScriptedHold({ parkOn: onAsks(3), whileParked: () => age(keyed.source, 2) });
			const edge = devinEdge(hold);
			const result = await devinCall(keyed, hold, edge);

			const [first, second] = [keyed.source.token(1), keyed.source.token(2)];
			expect(hold.throughLastPark()).toEqual(["hold", "auth", "hold", "park"]);
			expect(edge.assignments()).toEqual([
				{ key: first, held: true },
				{ key: second, held: false },
			]);
			expect(edge.chats()).toEqual([chatFor(second)]);
			expect(result.stopReason).toBe("stop");
		});

		test("with the key unchanged across the park, no second AssignModel goes out and the chat keeps the first key", async () => {
			const keyed = await keyedProvider(true);
			const hold = new ScriptedHold({ parkOn: onAsks(3), whileParked: () => age(keyed.source, 1) });
			const edge = devinEdge(hold);
			const result = await devinCall(keyed, hold, edge);

			const first = keyed.source.token(1);
			expect(hold.throughLastPark()).toEqual(["hold", "auth", "hold", "park"]);
			expect(edge.assignments()).toEqual([{ key: first, held: true }]);
			expect(edge.chats()).toEqual([chatFor(first)]);
			expect(result.stopReason).toBe("stop");
		});

		test("a second AssignModel that answers 503 ends the call before the chat, and the final message carries the credential-preparation bit", async () => {
			const keyed = await keyedProvider(true);
			const hold = new ScriptedHold({ parkOn: onAsks(3), whileParked: () => age(keyed.source, 2) });
			const edge = devinEdge(hold, (send, sends) =>
				send.op === "assign" && sends.filter(earlier => earlier.op === "assign").length === 2
					? serviceUnavailable()
					: undefined,
			);
			const result = await devinCall(keyed, hold, edge);

			expect(hold.throughLastPark()).toEqual(["hold", "auth", "hold", "park"]);
			expect(edge.assignments()).toEqual([
				{ key: keyed.source.token(1), held: true },
				{ key: keyed.source.token(2), held: false },
			]);
			expect(edge.chats()).toEqual([]);
			expect(result.stopReason).toBe("error");
			expect(AIError.is(result.errorId ?? 0, AIError.Flag.CredentialPreparation)).toBe(true);
		});
	});
});

describe("C9 S row, held first send: GitLab Duo (barriers in order: the chokepoint, the token exchange, T of the model send)", () => {
	test("no park: with the key aged while the chokepoint's hold answers at once, the model send goes as built and nothing is resolved again", async () => {
		const keyed = await keyedProvider(true);
		const hold = new ScriptedHold({ onAsk: ask => ask === 1 && age(keyed.source, 2) });
		const edge = gitlabEdge(hold);
		const result = await gitlabCall(keyed, hold, edge);

		const first = keyed.source.token(1);
		expect(edge.sends).toEqual([gitlabSendFor(first)]);
		expect(edge.exchanges).toEqual([first]);
		expect(hold.log).toEqual(["hold", "hold", "exchange", "hold", "send"]);
		expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
		expect(result.stopReason).toBe("stop");
	});

	interface GitLabVariant {
		name: string;
		parkOn: (ask: number) => boolean;
		/** Where the parks held the call. */
		barriers: string[];
		/** The token the model send's credential is minted from: the one the key aged to in the last park. */
		sent: number;
		/** The PAT each exchange carried, by token. */
		exchanges: number[];
	}

	const variants: GitLabVariant[] = [
		{ name: "parked at the chokepoint", parkOn: onAsks(1), barriers: ["park"], sent: 2, exchanges: [2] },
		{
			name: "parked at the token exchange's hold",
			parkOn: onAsks(2),
			barriers: ["hold", "park"],
			sent: 2,
			exchanges: [1, 2],
		},
		{
			name: "parked at T of the model send",
			parkOn: onAsks(3),
			barriers: ["hold", "hold", "exchange", "park"],
			sent: 2,
			exchanges: [1, 2],
		},
		{
			name: "two parks: after a chokepoint park the exchange resolves early, then parks at its held barrier",
			parkOn: onAsks(1, 2),
			barriers: ["park", "park"],
			sent: 3,
			exchanges: [2, 3],
		},
	];

	for (const variant of variants) {
		for (const limited of [true, false]) {
			test(
				limited
					? `${variant.name}: the model send carries a token minted from the PAT resolved after the last park`
					: `${variant.name}, without apiKeyMaxAgeSeconds: nothing is resolved again and the model send carries the first token`,
				async () => {
					const keyed = await keyedProvider(limited);
					const hold = new ScriptedHold({ parkOn: variant.parkOn, whileParked: ager(keyed.source) });
					const edge = gitlabEdge(hold);
					const result = await gitlabCall(keyed, hold, edge);

					const first = keyed.source.token(1);
					expect(hold.throughLastPark()).toEqual(variant.barriers);
					expect(edge.sends).toEqual([gitlabSendFor(limited ? keyed.source.token(variant.sent) : first)]);
					expect(edge.exchanges).toEqual(limited ? variant.exchanges.map(n => keyed.source.token(n)) : [first]);
					expect(result.stopReason).toBe("stop");
					if (!limited) expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
				},
			);
		}
	}
});

describe("C9 S row, held first send: Codex SSE (barriers in order: the chokepoint, T)", () => {
	test("no park: with the key aged while the chokepoint's hold answers at once, the request goes as built and nothing is resolved again", async () => {
		const keyed = await keyedProvider(true, codexToken);
		const hold = new ScriptedHold({ onAsk: ask => ask === 1 && age(keyed.source, 2) });
		const edge = codexEdge(hold, codexAnswer);
		const result = await codexCall(keyed, hold, edge.fetch);

		expect(edge.sends).toEqual([codexSendFor(1)]);
		expect(hold.log).toEqual(["hold", "hold", "send"]);
		expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
		expect(result.stopReason).toBe("stop");
	});

	const variants = [
		{ name: "parked at the chokepoint", parkOn: onAsks(1), barriers: ["park"] },
		{
			name: "parked at T (a gate that closes after the chokepoint answered)",
			parkOn: onAsks(2),
			barriers: ["hold", "park"],
		},
	];

	for (const variant of variants) {
		for (const limited of [true, false]) {
			test(
				limited
					? `${variant.name}: the request carries the token resolved after the park, with its own account and residency`
					: `${variant.name}, without apiKeyMaxAgeSeconds: nothing is resolved again and the request carries the first token`,
				async () => {
					const keyed = await keyedProvider(limited, codexToken);
					const hold = new ScriptedHold({ parkOn: variant.parkOn, whileParked: ager(keyed.source) });
					const edge = codexEdge(hold, codexAnswer);
					const result = await codexCall(keyed, hold, edge.fetch);

					expect(hold.throughLastPark()).toEqual(variant.barriers);
					expect(edge.sends).toEqual([codexSendFor(limited ? 2 : 1)]);
					expect(result.stopReason).toBe("stop");
					if (!limited) expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
				},
			);
		}
	}
});

describe("C9 S row, held first send: V2 compaction through the Codex transport (barriers in order: the outer compaction barrier, T)", () => {
	test("no park: with the key aged while the outer barrier's hold answers at once, the request goes as built and nothing is resolved again", async () => {
		const keyed = await keyedProvider(true, codexToken);
		const hold = new ScriptedHold({ onAsk: ask => ask === 1 && age(keyed.source, 2) });
		const edge = codexEdge(hold, compactionAnswer);
		await compactThroughCodex(keyed, hold, edge.fetch);

		expect(edge.sends).toEqual([codexSendFor(1)]);
		expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
	});

	for (const limited of [true, false]) {
		test(
			limited
				? "parked only at the outer barrier, answering at once when T asks: the request carries the token resolved after the park, with its own account and residency"
				: "parked only at the outer barrier, without apiKeyMaxAgeSeconds: nothing is resolved again and the request carries the first token",
			async () => {
				const keyed = await keyedProvider(limited, codexToken);
				const hold = new ScriptedHold({ parkOn: onAsks(1), whileParked: ager(keyed.source) });
				const edge = codexEdge(hold, compactionAnswer);
				await compactThroughCodex(keyed, hold, edge.fetch);

				expect(hold.throughLastPark()).toEqual(["park"]);
				expect(edge.sends).toEqual([codexSendFor(limited ? 2 : 1)]);
				if (!limited) expect([keyed.source.runs(), keyed.resolutions()]).toEqual([1, 1]);
			},
		);
	}
});
