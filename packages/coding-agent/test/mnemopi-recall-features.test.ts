import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import type { MnemopiOptions } from "@oh-my-pi/pi-mnemopi";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MnemopiBank } from "@oh-my-pi/pi-coding-agent/mnemopi/bank";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { cfgMnemopiRecallRelevance } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import {
	type MnemopiSessionStateApi,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { MainThreadLink, WorkerThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import {
	type RpcApi,
	type RpcEndpoint,
	type RpcFrame,
	RpcLink,
	type RpcMethod,
} from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { WorkerPeer } from "@oh-my-pi/pi-coding-agent/thread/services";
import { memoryThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/memory";
import { RemoteMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/thread/services/memory-remote";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { TempDir } from "@oh-my-pi/pi-utils";
import { memoryRelevanceJudge } from "./helpers/memory-relevance-judge";

/** A hosted embedding model name: it routes to the embedding API, not to the local model. */
const HOSTED_EMBEDDING_MODEL = "openai/text-embedding-3-small";
/**
 * A loopback embedding service in place of the default hosted route. `OPENROUTER_BASE_URL` points the default URL
 * here before the store worker starts, so a bank with a hosted model name and no URL of its own sends its query
 * embeddings here. A fetch spy on this thread cannot see the worker's requests: the server records their bodies.
 */
const embeddingRequests: string[] = [];
const embeddingServer = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const body = await request.text();
		if (new URL(request.url).pathname.endsWith("/embeddings")) embeddingRequests.push(body);
		const embedding = Array.from({ length: 384 }, () => 0.01);
		return Response.json({ data: [{ object: "embedding", index: 0, embedding }], model: HOSTED_EMBEDDING_MODEL });
	},
});
process.env.OPENROUTER_BASE_URL = `${embeddingServer.url.origin}/api/v1`;
afterAll(() => embeddingServer.stop(true));

/**
 * A custom embedding provider in a bank's runtime options. It crosses to the store worker as a remote function and
 * runs on this thread, so each text the worker embeds through it lands in `providerTexts`.
 */
const providerTexts: string[] = [];
async function embedOnThisThread(texts: readonly string[]): Promise<number[][][]> {
	providerTexts.push(...texts);
	return [texts.map(() => Array.from({ length: 384 }, () => 0.01))];
}
// The thread link carries plain data, not an async iterable: the provider returns its one batch in an array, which
// the worker iterates as it would the batches.
const customEmbeddingProvider = embedOnThisThread as unknown as NonNullable<
	Exclude<NonNullable<MnemopiOptions["embeddings"]>, false>["provider"]
>;

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const SESSION_ID = "recall-features-session";
const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

function startSession(overrides: Record<string, unknown>): { state: MnemopiSessionState; tools: ToolSession } {
	const dir = TempDir.createSync("mnemopi-recall-features-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		...overrides,
	});
	const state = new MnemopiSessionState({
		sessionId: SESSION_ID,
		config: loadMnemopiConfig(settings, dir.path()),
		session: {
			sessionId: SESSION_ID,
			settings,
			modelRegistry: {
				getApiKeyForProvider: async () => undefined,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: { getEntries: () => [], getCwd: () => dir.path() } as never,
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
	setMnemopiSessionState(state.session as never, state);
	states.push(state);
	const tools = {
		cwd: dir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => SESSION_ID,
		getSessionSpawns: () => null,
		getHindsightSessionState: () => undefined,
		getMnemopiSessionState: () => state,
	} as unknown as ToolSession;
	return { state, tools };
}

async function retain(tools: ToolSession, ...contents: string[]): Promise<void> {
	await MemoryRetainTool.createIf(tools)!.execute("retain", { items: contents.map(content => ({ content })) });
}

async function recallText(tools: ToolSession, query: string): Promise<string> {
	const [block] = (await MemoryRecallTool.createIf(tools)!.execute("recall", { query })).content;
	if (block?.type !== "text") throw new Error("memory recall returned no text block");
	return block.text;
}

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose();
	for (const dir of dirs.splice(0)) await dir.remove();
});

it.each([false, true])("follows graph-linked memories only with polyphonic recall (%s)", async polyphonicRecall => {
	const { tools } = startSession({ "mnemopi.polyphonicRecall": polyphonicRecall, "mnemopi.proactiveLinking": true });
	const owner = "Alice owns the durable launch checklist";
	const linked = "The durable launch checklist lives in the Notion workspace";
	await retain(tools, owner, linked);
	const text = await recallText(tools, "Alice");
	expect(text).toContain(owner);
	if (polyphonicRecall) expect(text).toContain(linked);
	else expect(text).not.toContain("Notion workspace");
});

it.each([false, true])("only enhanced recall uses the per-instance query cache (%s)", async enhancedRecall => {
	const { state, tools } = startSession({ "mnemopi.enhancedRecall": enhancedRecall });
	await retain(tools, "The deploy runbook lives in the ops wiki");
	const memory = state.getScopedRecallTargets()[0].memory;
	// Each recall bumps the row's recall count; a cache hit replays the first recall's
	// results, recorded before that bump, while a fresh ranking reads the bumped count.
	const counts: number[] = [];
	for (let i = 0; i < 2; i++) {
		const [hit] = await memory.recallEnhanced("deploy runbook", 5);
		counts.push(Number(hit?.recall_count));
	}
	expect(counts).toEqual(enhancedRecall ? [0, 0] : [0, 1]);
});

describe("a remote compaction's memory recall under its send policy", () => {
	/** A remote compaction attempt's send policy. The recall sends nothing through it: only its presence counts. */
	const policy: SendPolicy = {
		admit: () => {},
		admitCredential: () => {},
		refuse: error => {
			throw error;
		},
		refusal: () => undefined,
	};
	const messages = [{ role: "user", content: "espresso launch checklist" }] as never;

	/**
	 * A session whose recall relevance is `relevance`, with the relevance judge fixture. Its query embeddings go nowhere
	 * (`"none"`), to an embedding service at the bank's own URL (`"remote-url"`), or, with no URL of its own, to the
	 * default route: for a hosted model name (`"hosted-default"`), or for the default local model name, which the
	 * worker's environment routes to the embedding API (`"default-model"`); or to a custom provider in the bank's
	 * runtime options (`"provider"`). With `aliasOf`, the session is an alias of that parent and recalls through its
	 * banks. Its notices land in `notices`.
	 */
	function compactionRecallSession(
		relevance: "on" | "off",
		embeddings: "none" | "remote-url" | "hosted-default" | "default-model" | "provider" = "none",
		aliasOf?: MnemopiSessionStateApi,
	) {
		const dir = TempDir.createSync("mnemopi-recall-features-");
		dirs.push(dir);
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "global",
			"mnemopi.dbPath": dir.join("mnemopi.db"),
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.recallRelevance": relevance,
		});
		const loaded = loadMnemopiConfig(settings, dir.path());
		const providerOptions =
			embeddings === "remote-url"
				? { ...loaded.providerOptions, noEmbeddings: false, embeddingApiUrl: "http://127.0.0.1:9/v1" }
				: embeddings === "hosted-default"
					? {
							...loaded.providerOptions,
							noEmbeddings: false,
							embeddingModel: HOSTED_EMBEDDING_MODEL,
							embeddingApiUrl: undefined,
						}
					: embeddings === "default-model"
						? { ...loaded.providerOptions, noEmbeddings: false, embeddingApiUrl: undefined }
						: embeddings === "provider"
							? {
									...loaded.providerOptions,
									noEmbeddings: false,
									embeddingApiUrl: undefined,
									embeddings: { ...loaded.providerOptions.embeddings, provider: customEmbeddingProvider },
								}
							: loaded.providerOptions;
		const config = { ...loaded, providerOptions };
		const notices: { level: string; message: string }[] = [];
		const judge = memoryRelevanceJudge();
		const state = new MnemopiSessionState({
			sessionId: SESSION_ID,
			config,
			aliasOf,
			automaticRecallJudge: judge,
			session: {
				sessionId: SESSION_ID,
				settings,
				modelRegistry: {
					getApiKeyForProvider: async () => undefined,
					resolver: () => async () => undefined,
				} as never,
				sessionManager: { getEntries: () => [], getCwd: () => dir.path() } as never,
				emitNotice: (level: string, message: string) => notices.push({ level, message }),
				getHindsightSessionState: () => undefined,
				subscribe: () => () => {},
			} as never,
		});
		setMnemopiSessionState(state.session as never, state);
		states.push(state);
		return { state, notices, judge, settings };
	}

	// The relevance judge's requests go through the session's judge chain, which the compaction does not own.
	it.each([
		{ name: "under the policy, a required relevance check skips the recall with a notice", guarded: true },
		{ name: "control: with no policy, the judge reads the recalled memory", guarded: false },
	])("$name", async ({ guarded }) => {
		const { state, notices, judge } = compactionRecallSession("on");
		await state.rememberScoped("espresso launch checklist lives in the ops wiki", { source: "test", extract: false });
		const context = await state.recallForCompaction(messages, undefined, guarded ? policy : undefined);
		if (guarded) {
			expect({ context, judged: judge.requests, notices }).toEqual({
				context: undefined,
				judged: [],
				notices: [
					{
						level: "warning",
						message:
							"Memory recall skipped for the remote compaction: its relevance check sends through a transport the compaction does not own.",
					},
				],
			});
		} else {
			expect(context).toContain("ops wiki");
			expect(judge.requests.length).toBeGreaterThan(0);
			expect(notices).toEqual([]);
		}
	});

	// Relevance can turn on while the recall waits on the bank: the judge the check then requires is not asked under
	// the policy, and the recall is skipped with the same notice as a check required before it.
	it.each([
		{
			name: "(P22) under the policy, relevance turned on during the bank recall asks no judge, with a notice",
			guarded: true,
		},
		{
			name: "(P22) control: with no policy, relevance turned on during the bank recall asks the judge",
			guarded: false,
		},
	])("$name", async ({ guarded }) => {
		const { state, notices, judge, settings } = compactionRecallSession("off");
		await state.rememberScoped("espresso launch checklist lives in the ops wiki", { source: "test", extract: false });
		const memory = state.getScopedRecallTargets()[0]!.memory;
		const real = memory.recallEnhanced.bind(memory);
		const recalls = spyOn(memory, "recallEnhanced").mockImplementation(async (...args) => {
			// The session's settings hold "off" as a runtime override, which only a runtime override replaces.
			cfgMnemopiRecallRelevance.override(settings, "on");
			return real(...args);
		});
		try {
			const context = await state.recallForCompaction(messages, undefined, guarded ? policy : undefined);
			expect(recalls).toHaveBeenCalled();
			if (guarded) {
				expect({ context, judged: judge.requests, notices }).toEqual({
					context: undefined,
					judged: [],
					notices: [
						{
							level: "warning",
							message:
								"Memory recall skipped for the remote compaction: its relevance check sends through a transport the compaction does not own.",
						},
					],
				});
			} else {
				expect(judge.requests.length).toBeGreaterThan(0);
				expect(context).toContain("ops wiki");
			}
		} finally {
			recalls.mockRestore();
		}
	});

	// A query embedding service is a transport the compaction does not own: under the policy the recall asks no
	// embedding and ranks by keywords.
	it.each([
		{
			name: "under the policy, no query embedding is asked: the recall ranks by keywords, with a notice",
			guarded: true,
		},
		{ name: "control: with no policy, the recall asks the query embedding", guarded: false },
	])("$name", async ({ guarded }) => {
		const { state, notices } = compactionRecallSession("off", "remote-url");
		const embed = spyOn(MnemopiBank.prototype, "embedQuery").mockResolvedValue(null);
		try {
			await state.recallForCompaction(messages, undefined, guarded ? policy : undefined);
			if (guarded) {
				expect({ embeddings: embed.mock.calls.length, notices }).toEqual({
					embeddings: 0,
					notices: [
						{
							level: "info",
							message:
								"Memory recall for the remote compaction ranks by keywords alone: its query embedding goes to a service the compaction does not own.",
						},
					],
				});
			} else {
				expect(embed.mock.calls.length).toBeGreaterThan(0);
				expect(notices).toEqual([]);
			}
		} finally {
			embed.mockRestore();
		}
	});

	// The bank's model is a hosted one that takes the default URL: nothing in the session's options names an embedding
	// service, but the worker's query embedding goes to one. Each row asks its own query, since the worker caches
	// query vectors.
	it.each([
		{
			name: "(P20) under the policy, a bank whose hosted model takes the default URL sends no query embedding, with a notice",
			guarded: true,
		},
		{
			name: "(P20) control: with no policy, the same bank's query embedding reaches the default route",
			guarded: false,
		},
	])("$name", async ({ guarded }) => {
		const { state, notices } = compactionRecallSession("off", "hosted-default");
		const query = [{ role: "user", content: `deploy runbook owner ${guarded ? "guarded" : "control"}` }] as never;
		const before = embeddingRequests.length;
		await state.recallForCompaction(query, undefined, guarded ? policy : undefined);
		const sent = embeddingRequests.slice(before);
		if (guarded) {
			expect({ sent, notices }).toEqual({
				sent: [],
				notices: [
					{
						level: "info",
						message:
							"Memory recall for the remote compaction ranks by keywords alone: its query embedding goes to a service the compaction does not own.",
					},
				],
			});
		} else {
			expect(sent.length).toBeGreaterThan(0);
			expect(sent[0]).toContain(HOSTED_EMBEDDING_MODEL);
		}
	});

	// The bank names the default local model and no URL, so the session's options show no embedding service; the
	// worker's environment still routes its embeddings to the API. Only a decision made where the worker embeds sees it.
	it.each([
		{
			name: "(P20e) under the policy, a local model name the worker routes to the embedding API sends no query embedding",
			guarded: true,
		},
		{
			name: "(P20e) control: with no policy, the same bank's query embedding reaches the API route",
			guarded: false,
		},
	])("$name", async ({ guarded }) => {
		const { state } = compactionRecallSession("off", "default-model");
		const query = [{ role: "user", content: `release owner ${guarded ? "guarded" : "control"}` }] as never;
		const before = embeddingRequests.length;
		await state.recallForCompaction(query, undefined, guarded ? policy : undefined);
		const sent = embeddingRequests.slice(before);
		if (guarded) expect(sent).toEqual([]);
		else expect(sent.length).toBeGreaterThan(0);
	});

	// The bank's runtime options hold a custom embedding provider, a branch the embedding takes before it routes by
	// model name. Nothing proves the provider keeps the query in this process. Each row asks its own query.
	it.each([
		{
			name: "(P20o) under the policy, a bank's custom embedding provider embeds no query, with a notice",
			guarded: true,
		},
		{ name: "(P20o) control: with no policy, the bank's custom embedding provider embeds the query", guarded: false },
	])("$name", async ({ guarded }) => {
		const { state, notices } = compactionRecallSession("off", "provider");
		const query = [{ role: "user", content: `provider runbook ${guarded ? "guarded" : "control"}` }] as never;
		const before = providerTexts.length;
		await state.recallForCompaction(query, undefined, guarded ? policy : undefined);
		const embedded = providerTexts.slice(before);
		if (guarded) {
			expect({ embedded, notices }).toEqual({
				embedded: [],
				notices: [
					{
						level: "info",
						message:
							"Memory recall for the remote compaction ranks by keywords alone: its query embedding goes to a service the compaction does not own.",
					},
				],
			});
		} else {
			expect(embedded.length).toBeGreaterThan(0);
			expect(notices).toEqual([]);
		}
	});

	// A bank whose query embedding stays in this process (the built-in local model) keeps its vector under the policy.
	// The store worker loads no local model under the test runtime, so the bank's local answer stands in for it.
	it("(P20l) control: under the policy, a bank's local query vector ranks the recall, with no notice", async () => {
		const { state, notices } = compactionRecallSession("off");
		const vector = Array.from({ length: 384 }, () => 0.02);
		const local = spyOn(MnemopiBank.prototype, "embedLocalQuery").mockResolvedValue({ vector, remote: false });
		const recalls = spyOn(MnemopiBank.prototype, "recallEnhanced").mockResolvedValue([]);
		try {
			await state.recallForCompaction(messages, undefined, policy);
			const queryEmbeddings = recalls.mock.calls.map(([, , options]) => options?.queryEmbedding);
			expect(local).toHaveBeenCalled();
			expect(queryEmbeddings.length).toBeGreaterThan(0);
			expect({ queryEmbeddings, notices }).toEqual({
				queryEmbeddings: queryEmbeddings.map(() => vector),
				notices: [],
			});
		} finally {
			local.mockRestore();
			recalls.mockRestore();
		}
	});

	/**
	 * `parent` as a subagent on another thread holds it: an object that forwards each call to it and is not a
	 * {@link MnemopiSessionState}, so an alias of it has no banks of its own and recalls through this boundary.
	 */
	function acrossThreads(parent: MnemopiSessionState): MnemopiSessionStateApi {
		const forwarding = new Proxy(
			{},
			{
				get: (_target, key) => {
					const value: unknown = Reflect.get(parent, key);
					return typeof value === "function" ? value.bind(parent) : value;
				},
			},
		);
		// A test double of the cross-thread parent: the forwarding proxy answers every member of the API.
		const remoteParent = forwarding as unknown as MnemopiSessionStateApi;
		return remoteParent;
	}

	// An alias recalls through its parent's banks. Here the parent's banks embed through the hosted default route while
	// the alias's own options name no embedding service. Each row asks its own query, since the worker caches vectors.
	it.each([
		{
			name: "(P21) under the policy, an in-process alias of a hosted parent sends no query embedding",
			guarded: true,
			remote: false,
		},
		{
			name: "(P21) control: with no policy, the in-process alias asks the parent's hosted embedding",
			guarded: false,
			remote: false,
		},
		{
			name: "(P21p) under the policy, an alias recalling through the parent boundary sends no query embedding",
			guarded: true,
			remote: true,
		},
		{
			name: "(P21p) control: with no policy, the alias recalling through the parent boundary asks it",
			guarded: false,
			remote: true,
		},
	])("$name", async ({ guarded, remote }) => {
		const { state: parent } = compactionRecallSession("off", "hosted-default");
		const { state: alias } = compactionRecallSession("off", "none", remote ? acrossThreads(parent) : parent);
		const words = `alias runbook ${remote ? "remote" : "local"} ${guarded ? "guarded" : "control"}`;
		const query = [{ role: "user", content: words }] as never;
		const before = embeddingRequests.length;
		await alias.recallForCompaction(query, undefined, guarded ? policy : undefined);
		const sent = embeddingRequests.slice(before);
		if (guarded) expect(sent).toEqual([]);
		else expect(sent.length).toBeGreaterThan(0);
	});

	/** One side of a {@link MessageChannel} as a thread link's endpoint. */
	function portEndpoint(port: MessagePort): RpcEndpoint {
		return {
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		};
	}

	/**
	 * Runs `use` with `parent` as a subagent worker gets it: the memory thread service of each side installed on a
	 * main and a worker link joined by a message channel, and the parent read across it, so it arrives as the remote
	 * state that service builds. Each call it makes goes over the link to the service that serves `parent`.
	 */
	async function overTheWire<T>(
		parent: MnemopiSessionState,
		use: (remote: RemoteMnemopiSessionState) => Promise<T>,
	): Promise<T> {
		type ParentApi = { parent: RpcMethod<[], unknown> };
		const channel = new MessageChannel();
		const mainLink = new RpcLink<ParentApi, RpcApi>(portEndpoint(channel.port1), { name: "main-memory" });
		const workerLink = new RpcLink<RpcApi, ParentApi>(portEndpoint(channel.port2), { name: "worker-memory" });
		// The test's two links stand in for the thread links the worker pool makes.
		const mainThreadLink = mainLink as unknown as MainThreadLink;
		const workerThreadLink = workerLink as unknown as WorkerThreadLink;
		const peer: WorkerPeer = { threadId: "w1", link: mainThreadLink };
		try {
			memoryThreadService.installMain?.(peer);
			memoryThreadService.installWorker?.(workerThreadLink);
			mainLink.handle("parent", () => parent);
			const remote = await workerLink.call("parent");
			if (!(remote instanceof RemoteMnemopiSessionState)) {
				throw new Error("the parent did not cross as a remote state");
			}
			return await use(remote);
		} finally {
			workerLink.close();
			mainLink.close();
			channel.port1.close();
		}
	}

	// The alias holds no banks: the memory thread service runs its recall on the hosted owner, which must get the
	// policy's ranking. The owner says it ranked by keywords; the alias cannot. Each row asks its own query.
	it.each([
		{
			name: "(P21h) under the policy, an alias recalling over the memory thread service sends no query embedding; its owner notes keyword ranking",
			guarded: true,
		},
		{
			name: "(P21h) control: with no policy, the owner the memory thread service serves embeds the alias's query at its endpoint",
			guarded: false,
		},
	])("$name", async ({ guarded }) => {
		const { state: owner, notices: ownerNotices } = compactionRecallSession("off", "hosted-default");
		const words = `wire runbook hosted ${guarded ? "guarded" : "control"}`;
		const query = [{ role: "user", content: words }] as never;
		const before = embeddingRequests.length;
		const aliasNotices = await overTheWire(owner, async remote => {
			const { state: alias, notices } = compactionRecallSession("off", "none", remote);
			await alias.recallForCompaction(query, undefined, guarded ? policy : undefined);
			return notices;
		});
		const sent = embeddingRequests.slice(before);
		if (guarded) {
			expect({ sent, ownerNotices, aliasNotices }).toEqual({
				sent: [],
				ownerNotices: [
					{
						level: "info",
						message:
							"Memory recall for the remote compaction ranks by keywords alone: its query embedding goes to a service the compaction does not own.",
					},
				],
				aliasNotices: [],
			});
		} else {
			expect(sent.length).toBeGreaterThan(0);
			expect(sent[0]).toContain(HOSTED_EMBEDDING_MODEL);
			expect({ ownerNotices, aliasNotices }).toEqual({ ownerNotices: [], aliasNotices: [] });
		}
	});

	// An owner whose banks embed with the built-in local model keeps that vector for the alias's recall under the
	// policy. The store worker loads no local model under the test runtime, so the bank's local answer stands in.
	it("(P21h) under the policy, an owner's local bank ranks the alias's recall over the memory thread service by its local vector", async () => {
		const { state: owner, notices: ownerNotices } = compactionRecallSession("off");
		const vector = Array.from({ length: 384 }, () => 0.03);
		const local = spyOn(MnemopiBank.prototype, "embedLocalQuery").mockResolvedValue({ vector, remote: false });
		const recalls = spyOn(MnemopiBank.prototype, "recallEnhanced").mockResolvedValue([]);
		const before = embeddingRequests.length;
		try {
			const query = [{ role: "user", content: "wire runbook local guarded" }] as never;
			const aliasNotices = await overTheWire(owner, async remote => {
				const { state: alias, notices } = compactionRecallSession("off", "none", remote);
				await alias.recallForCompaction(query, undefined, policy);
				return notices;
			});
			const queryEmbeddings = recalls.mock.calls.map(([, , options]) => options?.queryEmbedding);
			expect(local).toHaveBeenCalled();
			expect(queryEmbeddings.length).toBeGreaterThan(0);
			expect({ queryEmbeddings, sent: embeddingRequests.slice(before), ownerNotices, aliasNotices }).toEqual({
				queryEmbeddings: queryEmbeddings.map(() => vector),
				sent: [],
				ownerNotices: [],
				aliasNotices: [],
			});
		} finally {
			local.mockRestore();
			recalls.mockRestore();
		}
	});
});
