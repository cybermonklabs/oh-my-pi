/**
 * `retry.rateLimitMaxTotalDelayMs` as an ACP client meets it. The sessions come from the factory `omp acp` uses, over
 * the protocol's own connection, each in a project directory with settings of its own; as in that program, all of
 * them share one record of the models that cool. Only the models' replies are scripted, and waits advance a fake clock.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Api } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { refusedOrAnswered } from "./helpers/rate-limit-refusal";
import { rejectionOf } from "./helpers/rejection";

const API: Api = "test-acp-rate-limit-total";
const PROVIDER = "limits";
const ROUTE = `${PROVIDER}/model-a`;
const TOTAL_MS = 5_000;
/** How a stored cooldown says that a rate limit caused it. */
const RATE_LIMITED_KEY = ',"rateLimited":true';
/** A session whose turns leave model-a for model-b at its first refusal, and so record that model-a cools. */
const WALKS = { rateLimitWalksChain: true, fallbackChains: { [ROUTE]: [`${PROVIDER}/model-b`] } };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

/** One `omp acp` program: `refusals` are the waits model-a's next requests are refused with, in order (`null`: none stated). */
async function startProgram(refusals: Array<number | null>) {
	mockSchedulerWaitWithClock();
	const temp = await TempDir.create("@acp-rate-limit-total-");
	const previousAgentDir = getAgentDir();
	const agentDir = temp.join("agent");
	await fs.mkdir(agentDir);
	setAgentDir(agentDir);
	const authStorage = createInMemoryAuthStorage();
	const settings = await Settings.loadIsolated({ cwd: temp.path(), agentDir });
	cleanups.push(async () => {
		settings.cancelPendingSaves();
		AgentStorage.close();
		closeSessionIndex();
		authStorage.close();
		setAgentDir(previousAgentDir);
		await temp.remove();
	});

	const connect = () => {
		const modelRegistry = new ModelRegistry(authStorage, temp.join("models.yml"));
		modelRegistry.registerProvider(PROVIDER, {
			baseUrl: "http://127.0.0.1:1/v1",
			apiKey: "test-key",
			api: API,
			models: ["model-a", "model-b"].map(id => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 1024,
			})),
			streamSimple: model => {
				requests.push(model.id);
				return refusedOrAnswered(model, model.id === "model-a" ? refusals.shift() : undefined);
			},
		});
		const factory = createAcpSessionFactory({
			baseOptions: {
				agentDir,
				model: modelRegistry.find(PROVIDER, "model-a"),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				rules: [],
				enableLsp: false,
				skipPythonPreflight: true,
			},
			settings,
			authStorage,
			modelRegistry,
			parsedArgs: { invalidFlagValues: [] },
			rawArgs: [],
			createSession: createAgentSession,
		});
		const toAgent = new TransformStream<Uint8Array>();
		const toClient = new TransformStream<Uint8Array>();
		const client = new ClientSideConnection(
			() => ({
				requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: async () => {},
			}),
			ndJsonStream(toAgent.writable, toClient.readable),
		);
		const server = createAcpConnection(ndJsonStream(toClient.writable, toAgent.readable), factory);
		let open = true;
		const stop = async () => {
			if (!open) return;
			open = false;
			await toAgent.writable.close();
			await server.closed;
			await toClient.writable.close();
			await client.closed;
		};
		cleanups.push(stop);
		return { client, stop };
	};
	const requests: string[] = [];
	let program = connect();

	return {
		/** The models asked since the last call, in order. */
		asked: () => requests.splice(0),
		/**
		 * Ends the program and starts another over the same stored sessions, with a record of cooling models of its own.
		 * `stored` rewrites the session files in between.
		 */
		async restart(stored?: (text: string) => string) {
			await program.stop();
			for await (const file of new Bun.Glob("**/*.jsonl").scan({ cwd: agentDir, absolute: true })) {
				if (stored) await Bun.write(file, stored(await Bun.file(file).text()));
			}
			program = connect();
		},
		/** A project directory whose configuration sets `retry`. */
		async project(name: string, retry: Record<string, unknown>): Promise<string> {
			const cwd = temp.join(name);
			await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
			await Bun.write(
				path.join(cwd, ".omp", "config.yml"),
				JSON.stringify({ compaction: { enabled: false }, retry: { maxDelayMs: 15_000, baseDelayMs: 1, ...retry } }),
			);
			return cwd;
		},
		async open(cwd: string, resume?: string) {
			const { client } = program;
			await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
			if (resume) await client.resumeSession({ sessionId: resume, cwd, mcpServers: [] });
			const sessionId = resume ?? (await client.newSession({ cwd, mcpServers: [] })).sessionId;
			return { sessionId, prompt: () => client.prompt({ sessionId, prompt: [{ type: "text", text: "Answer." }] }) };
		},
	};
}

/** Runs `turn` and gives its outcome with the clock time it took. */
async function timed<T>(turn: Promise<T>): Promise<{ outcome: T; tookMs: number }> {
	const startedAt = Date.now();
	return { outcome: await turn, tookMs: Date.now() - startedAt };
}

describe("a model another ACP session's rate limit cools", () => {
	// The session that is refused has no limit on its waits; its project's settings leave it off.
	it("ends the turn of a session with a limit when the cooldown is longer than the limit", async () => {
		const program = await startProgram([14]);
		const off = await program.open(await program.project("off", WALKS));
		const on = await program.open(await program.project("on", { rateLimitMaxTotalDelayMs: TOTAL_MS }));
		const refusedAt = Date.now();
		expect((await off.prompt()).stopReason).toBe("end_turn");
		expect(program.asked()).toEqual(["model-a", "model-b"]);

		const { outcome, tookMs } = await timed(rejectionOf(on.prompt()));

		expect(program.asked()).toEqual([]);
		expect(tookMs).toBeLessThan(TOTAL_MS);
		expect(outcome).toMatchObject({
			data: {
				code: "model_cooldown",
				retryable: true,
				route: ROUTE,
				// The cause reads the same whichever session recorded it.
				message: expect.stringMatching(/\(error: 429 .*ms left of retry\.rateLimitMaxTotalDelayMs \(5000ms\)/),
			},
		});
		const { retryAtMs } = (outcome as { data: { retryAtMs: number } }).data;
		expect(retryAtMs).toBeGreaterThanOrEqual(refusedAt + 14_000);
		expect(retryAtMs).toBeLessThan(refusedAt + 19_000);
	});

	it("counts the wait for a cooldown that fits, so a refusal after it does not wait again", async () => {
		const program = await startProgram([3, 3]);
		const off = await program.open(await program.project("off", WALKS));
		const on = await program.open(await program.project("on", { rateLimitMaxTotalDelayMs: TOTAL_MS }));
		await off.prompt();
		program.asked();

		const { outcome, tookMs } = await timed(rejectionOf(on.prompt()));

		expect(program.asked()).toEqual(["model-a"]);
		expect(outcome).toMatchObject({ data: { httpStatus: 429, retryable: true } });
		expect(tookMs).toBeLessThan(TOTAL_MS);
	});

	it("is waited for by a session without a limit", async () => {
		const program = await startProgram([14]);
		const off = await program.open(await program.project("off", WALKS));
		const other = await program.open(await program.project("other", {}));
		await off.prompt();
		program.asked();

		const { outcome, tookMs } = await timed(other.prompt());

		expect(program.asked()).toEqual(["model-a"]);
		expect(outcome.stopReason).toBe("end_turn");
		expect(tookMs).toBeGreaterThan(10_000);
	});

	it.each([
		{ writer: "this version", withFlag: true },
		{ writer: "a version that did not name the rate limit", withFlag: false },
	])(
		"still cools for a rate limit after a restart resumes the session that was refused, stored by $writer",
		async ({ withFlag }) => {
			const program = await startProgram([14]);
			const cwd = await program.project("off", WALKS);
			const { sessionId, prompt } = await program.open(cwd);
			await prompt();
			await program.project("off", { rateLimitMaxTotalDelayMs: TOTAL_MS });
			let flags = 0;
			await program.restart(text => {
				flags += text.split(RATE_LIMITED_KEY).length - 1;
				return withFlag ? text : text.replaceAll(RATE_LIMITED_KEY, "");
			});
			expect(flags).toBe(1);
			program.asked();

			const resumed = await program.open(cwd, sessionId);
			expect(await rejectionOf(resumed.prompt())).toMatchObject({ data: { code: "model_cooldown", route: ROUTE } });
			expect(program.asked()).toEqual([]);
		},
	);
});

describe("the error of an ACP prompt whose turn ends after a provider's rate limit", () => {
	it.each([
		["the limit on the turn's waits ended it", {}],
		["that limit and the number of attempts ended it together", { maxRetries: 1 }],
	])("names the time to try again when %s", async (_end, attempts) => {
		const program = await startProgram([3, 3, null]);
		const on = await program.open(await program.project("on", { rateLimitMaxTotalDelayMs: TOTAL_MS, ...attempts }));

		const { outcome, tookMs } = await timed(rejectionOf(on.prompt()));
		const endedAt = Date.now();

		expect(program.asked()).toEqual(["model-a", "model-a"]);
		expect(tookMs).toBeGreaterThanOrEqual(3_000);
		expect(outcome).toMatchObject({
			data: {
				httpStatus: 429,
				retryable: true,
				provider: PROVIDER,
				model: "model-a",
			},
		});
		const { retryAtMs } = (outcome as { data: { retryAtMs: number } }).data;
		expect(retryAtMs).toBeLessThanOrEqual(endedAt + 3_000);
		expect(retryAtMs).toBeGreaterThan(endedAt);

		// The next turn ends after a refusal that named no time: it does not get the earlier turn's.
		const next = await rejectionOf(on.prompt());
		expect(program.asked()).toEqual(["model-a"]);
		expect(next).toMatchObject({ data: { httpStatus: 429, retryable: true } });
		expect(next).not.toHaveProperty("data.retryAtMs");
	});

	it.each([
		["in a session without a limit", [3], { maxDelayMs: 2_000 }],
		[
			"when the attempts ended it and the next wait fits",
			[1, 1],
			{ maxRetries: 1, rateLimitMaxTotalDelayMs: TOTAL_MS },
		],
	])("names no time %s", async (_case, refusals, retry) => {
		const program = await startProgram([...refusals]);
		const session = await program.open(await program.project("project", retry));

		const outcome = await rejectionOf(session.prompt());

		expect(program.asked()).toHaveLength(refusals.length);
		expect(outcome).toMatchObject({ data: { httpStatus: 429, retryable: true } });
		expect(Object.keys((outcome as { data: object }).data).sort()).toEqual([
			"httpStatus",
			"message",
			"model",
			"provider",
			"retryable",
		]);
	});
});
