import { afterEach, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

// `openai` has a key and lists only its own models. OpenRouter and Kilo bundle the flat id `openai/gpt-audio`
// and have no key. A selector for a model openai does not list must not start on such a copy.
const REQUESTED = "openai/gpt-audio";
// The first launch in a process loads the bundled catalog, which can outlast bun's 5 s default.
setDefaultTimeout(30_000);

interface Launch {
	args: string[];
	openaiLists?: string[];
	chain?: string[];
	/** Providers keyed besides `openai`. */
	keyed?: string[];
}

interface Outcome {
	/** The model the session started on, as `provider/id`. */
	started: string | undefined;
	/** Whether the session marks the model it serves as a fallback for the requested one. */
	isFallback: boolean | undefined;
	/** The startup notice: why no model started, or which model serves in place of the requested one. */
	message: string | undefined;
	/** The first prompt's error, for a session that started on a provider other than `openai`. */
	promptError: string | undefined;
	/** The hosts of the providers that carry `openai/gpt-audio` as a flat id. */
	aggregatorHosts: string[];
	/** Requests other than a model list (a turn) sent to those hosts. */
	aggregatorTurns: string[];
}

const tempDirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	AgentStorage.close();
	for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
});

/** Runs the `--model` launch (parseArgs, buildSessionOptions, createAgentSession); prompts a session off `openai`. */
function launch({ args, openaiLists = ["gpt-4o", "gpt-4o-mini"], chain, keyed = [] }: Launch): Promise<Outcome> {
	return withoutAmbientCredentials(async () => {
		const tempDir = path.join(os.tmpdir(), `pi-qualified-selector-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		tempDirs.push(tempDir);
		const requests: Array<{ method: string; url: string }> = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			requests.push({ method: init?.method ?? (input instanceof Request ? input.method : "GET"), url });
			const { hostname, pathname } = new URL(url);
			if (hostname === "api.openai.com" && pathname === "/v1/models") {
				return Response.json({
					object: "list",
					data: openaiLists.map(id => ({ id, object: "model", owned_by: "openai" })),
				});
			}
			return new Response("", { status: 404 });
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl as typeof fetch);
		vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => {
			throw new Error(`launch exited with ${code}`);
		});
		const authStorage = createInMemoryAuthStorage();
		for (const provider of ["openai", ...keyed]) authStorage.keys.setRuntime(provider, `${provider}-key`);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { fetch: fetchImpl });
		const settings = Settings.isolated(chain ? { "retry.fallbackChains": { [REQUESTED]: chain } } : {});
		const options = await buildSessionOptions(
			parseArgs(args),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			settings,
		);
		const { session, modelFallbackMessage } = await createAgentSession({
			...options,
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			extensions: [],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		try {
			const started = session.model ? `${session.model.provider}/${session.model.id}` : undefined;
			const promptError =
				started === undefined || session.model?.provider === "openai"
					? undefined
					: await session.prompt("Say pong.").then(
							() => undefined,
							(error: unknown) => String(error),
						);
			const aggregatorHosts = [
				...new Set(
					modelRegistry
						.getAll()
						.filter(model => model.id === REQUESTED)
						.map(model => new URL(model.baseUrl).hostname),
				),
			];
			const aggregatorTurns = requests
				.filter(request => request.method !== "GET" && aggregatorHosts.includes(new URL(request.url).hostname))
				.map(request => `${request.method} ${request.url}`);
			return {
				started,
				isFallback: session.servingModel?.isFallback,
				message: modelFallbackMessage,
				promptError,
				aggregatorHosts,
				aggregatorTurns,
			};
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});
}

/** The selector was refused: no model started, no turn reached an aggregator, and the notice names the selector. */
function expectRefused(outcome: Outcome) {
	expect(outcome.aggregatorHosts).toContain("openrouter.ai");
	expect({
		started: outcome.started,
		promptError: outcome.promptError,
		aggregatorTurns: outcome.aggregatorTurns,
	}).toEqual({ started: undefined, promptError: undefined, aggregatorTurns: [] });
	expect(outcome.message).toContain(`"${REQUESTED}"`);
	expect(outcome.message).not.toContain("No API key found");
}

describe("a provider-qualified selector the named provider does not list", () => {
	test("starts on no keyless aggregator's flat id for `--model openai/<id>`", async () => {
		expectRefused(await launch({ args: ["--model", REQUESTED] }));
	});

	test("starts on no keyless aggregator's flat id for `--provider openai --model <id>`", async () => {
		expectRefused(await launch({ args: ["--provider", "openai", "--model", "gpt-audio"] }));
	});

	test("is refused when its fallback chain is empty", async () => {
		expectRefused(await launch({ args: ["--model", REQUESTED], chain: [] }));
	});

	test("is refused when no entry of its fallback chain can serve", async () => {
		// One entry openai does not list, and one on a provider with no key.
		const chain = ["openai/gpt-planted-unserved-9", "anthropic/claude-sonnet-4-5"];
		expectRefused(await launch({ args: ["--model", REQUESTED], chain }));
	});

	test("is served by its fallback chain's entry with credentials, as a fallback with a notice", async () => {
		const outcome = await launch({ args: ["--model", REQUESTED], chain: ["openai/gpt-4o"] });
		expect([outcome.started, outcome.isFallback, outcome.aggregatorTurns]).toEqual(["openai/gpt-4o", true, []]);
		expect(outcome.message).toContain(`"${REQUESTED}"`);
		expect(outcome.message).not.toContain("No API key found");
	});

	test("starts on the named provider's model once that provider lists it", async () => {
		// The control: openai's own list has `gpt-chat-latest`, which OpenRouter and Kilo also carry as a flat id.
		const outcome = await launch({
			args: ["--model", "openai/gpt-chat-latest"],
			openaiLists: ["gpt-4o", "gpt-chat-latest"],
		});
		expect(outcome.started).toBe("openai/gpt-chat-latest");
	});

	test("starts on an aggregator's copy that the selector names outright", async () => {
		// The control: `openrouter/openai/gpt-audio` asks for OpenRouter's copy, key or not.
		const outcome = await launch({ args: ["--model", `openrouter/${REQUESTED}`] });
		expect(outcome.started).toBe(`openrouter/${REQUESTED}`);
	});

	test("records the turn a keyed aggregator's copy sends", async () => {
		// The control for `aggregatorTurns`: a turn to an aggregator's host is seen when one is sent.
		const outcome = await launch({ args: ["--model", `openrouter/${REQUESTED}`], keyed: ["openrouter"] });
		expect(outcome.started).toBe(`openrouter/${REQUESTED}`);
		expect(outcome.aggregatorTurns.some(turn => turn.startsWith("POST https://openrouter.ai/"))).toBe(true);
	});
});
