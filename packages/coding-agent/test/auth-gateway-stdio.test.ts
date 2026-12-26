import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	createSelectorRouter,
	selectorCandidates,
	stdioModelResolver,
} from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-stdio";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withoutAmbientCredentials } from "./helpers/ambient-credentials";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

const fast = getBundledModel("google", "gemini-3.5-flash")!;
const mini = getBundledModel("openai", "gpt-4o-mini")!;
const vertex = getBundledModel("google-vertex", "gemini-3.5-flash")!;
const models = [fast, mini, vertex];
// Every model here has credentials, so no selector names another provider's copy the gateway refuses.
const registry = {
	getAll: () => models,
	getAvailable: () => models,
	find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
	hasProvider: (provider: string) => models.some(model => model.provider === provider),
	hasConfiguredAuth: () => true,
	hasConfiguredProviderNameAuth: () => true,
};
const key = (model: typeof fast) => `${model.provider}/${model.id}`;

describe("auth-gateway stdio model selectors", () => {
	function candidates(selector: string, config: Parameters<typeof Settings.isolated>[0] = {}, primary?: typeof fast) {
		const settings = Settings.isolated(config);
		if (primary) settings.setModelRole("smol", key(primary));
		return selectorCandidates(selector, settings, registry);
	}

	const inherited = { default: [key(vertex)] };
	const roleChain = { smol: [key(vertex), key(fast)] };

	it("uses the first resolvable selector, with role defaults only supplying the primary", () => {
		expect(candidates("@commit")).toEqual([]);
		expect(candidates("@smol")).toEqual([fast]);
		expect(candidates("@smol", {}, vertex)).toEqual([vertex]);
		expect(candidates("@commit,@smol", { "retry.fallbackChains": roleChain }, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": roleChain })).toEqual([fast, vertex]);
	});

	it("inherits default chains only when the role has no explicit chain", () => {
		expect(candidates("@smol", { "retry.fallbackChains": inherited })).toEqual([fast, vertex]);
		expect(candidates("@smol", { "retry.fallbackChains": { ...inherited, smol: [] } })).toEqual([fast]);
		expect(candidates("@smol", { "retry.modelFallback": false, "retry.fallbackChains": inherited })).toEqual([fast]);
	});

	it("prefers a model-keyed chain to the role chain for configured or default primaries", () => {
		const config = { "retry.fallbackChains": { smol: [key(mini)], [key(fast)]: [key(vertex)] } };
		expect(candidates("@smol", config, fast)).toEqual([fast, vertex]);
		expect(candidates("@smol", config)).toEqual([fast, vertex]);
	});

	it("expands role fallbacks transitively without retrying models in a cycle", () => {
		expect(
			candidates("@smol", {
				"retry.fallbackChains": {
					smol: [key(vertex)],
					[key(vertex)]: [key(mini), key(fast)],
					[key(mini)]: [key(vertex)],
				},
			}),
		).toEqual([fast, vertex, mini]);
	});

	it("follows a concrete model's own chain and stops at the first resolvable entry", () => {
		expect(candidates(key(fast))).toEqual([fast]);
		expect(
			candidates(`${key(mini)},${key(fast)}`, { "retry.fallbackChains": { [key(mini)]: [key(vertex)] } }),
		).toEqual([mini, vertex]);
	});

	describe("on a judge route", () => {
		const jev = getBundledModel("typesafe", "jev-1.14.0")!;
		const catalog = [...models, jev];
		const byKind = (kind: ModelKind | "all" = "chat") =>
			kind === "all" ? catalog : catalog.filter(model => modelKind(model) === kind);
		// The selector resolver also asks the registry for exact models, providers and credentials; every model here
		// has credentials.
		const kinded = {
			getAll: byKind,
			getAvailable: byKind,
			find: (provider: string, id: string) => catalog.find(model => model.provider === provider && model.id === id),
			hasProvider: (provider: string) => catalog.some(model => model.provider === provider),
			hasConfiguredAuth: () => true,
			hasConfiguredProviderNameAuth: () => true,
		};

		it("resolves a judge model id and the judge role to the judge runner", () => {
			const settings = Settings.isolated({});
			expect(selectorCandidates(key(jev), settings, kinded, "judge")).toEqual([jev]);
			expect(selectorCandidates("@judge", settings, kinded, "judge")).toEqual([jev]);
		});

		it("keeps judge models out of chat routes", () => {
			expect(selectorCandidates(key(jev), Settings.isolated({}), kinded)).toEqual([]);
		});
	});
});

// The real `omp auth-gateway stdio` process, with `review` on the disabled `litprov` and its chain naming `fallprov`: the
// request runs on the chain's entry, the process names the disabled provider and the entry on stderr, and stdout stays
// the JSON protocol.
it.skipIf(process.platform === "win32")(
	"names a disabled role and the entry serving its stdio request on stderr, without changing JSON output",
	async () => {
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return Response.json({ data: [] });
				const body = (await request.json()) as { model: string };
				requests.push(body.model);
				const events = [
					{ type: "message_start", message: { id: "msg_review", usage: { input_tokens: 1, output_tokens: 0 } } },
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "end_turn" },
						usage: { input_tokens: 1, output_tokens: 1 },
					},
					{ type: "message_stop" },
				];
				return new Response(
					events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		using agentDir = TempDir.createSync("@omp-gw-disabled-role-");
		const model = (id: string) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		});
		const provider = (apiKey: string, id: string) => ({
			api: "anthropic-messages",
			apiKey,
			baseUrl: server.url.origin,
			models: [model(id)],
		});
		await Bun.write(
			agentDir.join("models.yml"),
			Bun.YAML.stringify({
				providers: { litprov: provider("LIT_KEY", "lit-router"), fallprov: provider("FALL_KEY", "fall-model") },
			}),
		);
		await Bun.write(
			agentDir.join("config.yml"),
			Bun.YAML.stringify({
				modelRoles: { review: "litprov/lit-router" },
				retry: { fallbackChains: { review: ["fallprov/fall-model"] } },
				disabledProviders: ["litprov"],
			}),
		);
		const requestPath = agentDir.join("request.jsonl");
		await Bun.write(
			requestPath,
			`${JSON.stringify({
				id: "review",
				path: "/v1/messages",
				body: { model: "@review", max_tokens: 64, stream: false, messages: [{ role: "user", content: "hi" }] },
			})}\n`,
		);
		try {
			const proc = Bun.spawn([process.execPath, cliEntry, "auth-gateway", "stdio"], {
				cwd: agentDir.path(),
				env: {
					PATH: process.env.PATH ?? "",
					HOME: agentDir.path(),
					TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
					PI_CODING_AGENT_DIR: agentDir.path(),
					LIT_KEY: "test-key",
					FALL_KEY: "test-key",
				},
				stdin: Bun.file(requestPath),
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			const protocol = stdout.trim().split("\n");
			expect({
				exitCode,
				requests,
				protocolLines: protocol.map(line => JSON.parse(line)).length,
				ok: protocol[1]?.includes('"status":200') ?? false,
				disabledNamed: stderr.includes('provider "litprov" is disabled'),
				entryNamed: stderr.includes('entry "fallprov/fall-model"'),
			}).toEqual({
				exitCode: 0,
				requests: ["fall-model"],
				protocolLines: 2,
				ok: true,
				disabledNamed: true,
				entryNamed: true,
			});
		} finally {
			server.stop(true);
		}
	},
	60_000,
);

// A selector whose only match is another provider's copy without credentials runs on its own chain, as a session
// starts on it: `openai` is keyed and lists its other models, and only the unkeyed kilo copy matches the selector.
describe("auth-gateway stdio, a selector whose only match is refused", () => {
	const flat = getBundledModels("kilo").find(
		model => model.id.startsWith("openai/") && !getBundledModel("openai", model.id.slice(7) as never),
	);
	if (!flat) throw new Error("Expected a bundled kilo row named openai/<id> that openai lacks");
	const entry = getBundledModels("openai").find(model => model.id.startsWith("gpt-") && !/[:@]/.test(model.id))!;
	const candidatesWith = (chain: string[]) =>
		withoutAmbientCredentials(() => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-gateway-refused-"));
			const authStorage = createInMemoryAuthStorage();
			try {
				authStorage.keys.setRuntime("openai", "openai-key");
				const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
					fetch: async () => new Response("", { status: 404 }),
				});
				const settings = Settings.isolated({ "retry.fallbackChains": { [flat.id]: chain } });
				return selectorCandidates(flat.id, settings, modelRegistry).map(key);
			} finally {
				authStorage.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

	it("runs on the selector's chain entry", async () => {
		expect(await candidatesWith([key(entry)])).toEqual([key(entry)]);
	});

	it("offers nothing where the chain is empty", async () => {
		expect(await candidatesWith([])).toEqual([]);
	});
});

// `/v1/models` lists what the gateway routes: with the router's settings disabling anthropic (keyed, as openai is),
// no anthropic model; the control, with nothing disabled, lists anthropic's models.
describe("auth-gateway stdio, the model listing", () => {
	const listed = (disabledProviders: string[]) =>
		withoutAmbientCredentials(async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-gateway-listing-"));
			const authStorage = createInMemoryAuthStorage();
			const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
				fetch: async () => new Response("", { status: 404 }),
			});
			const router = createSelectorRouter(authStorage, Settings.isolated({ disabledProviders }), modelRegistry);
			try {
				authStorage.keys.setRuntime("anthropic", "anthropic-key");
				authStorage.keys.setRuntime("openai", "openai-key");
				const response = await router.route(new Request("http://127.0.0.1/v1/models"));
				const body = (await response.json()) as { data: Array<{ id: string }> };
				const providers = body.data.map(row => row.id.split("/")[0]);
				return {
					status: response.status,
					anthropic: providers.filter(provider => provider === "anthropic").length,
					openai: providers.filter(provider => provider === "openai").length,
				};
			} finally {
				router.close();
				authStorage.close();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

	it("lists no model on a provider the router's settings disable", async () => {
		const listing = await listed(["anthropic"]);
		expect({ status: listing.status, anthropic: listing.anthropic }).toEqual({ status: 200, anthropic: 0 });
		expect(listing.openai).toBeGreaterThan(0);
	});

	it("lists the provider's models where nothing is disabled", async () => {
		const listing = await listed([]);
		expect(listing.status).toBe(200);
		expect(listing.anthropic).toBeGreaterThan(0);
		expect(listing.openai).toBeGreaterThan(0);
	});
});

describe("auth-gateway stdio model resolver", () => {
	// A video job id is stateless: a fresh process must poll it without having submitted it.
	it("resolves an unrouted id only to the available video model it names", () => {
		const video = getBundledModel("openrouter", "alibaba/wan-2.6")!;
		const catalog = [fast, video];
		const resolve = stdioModelResolver(new Map(), {
			getAvailable: (kind: ModelKind | "all" = "chat") => catalog.filter(model => modelKind(model) === kind),
		});
		expect(resolve(key(video))).toBe(video);
		expect(resolve(key(fast))).toBeUndefined();
	});
});

describe.skipIf(process.platform === "win32")("auth-gateway stdio process", () => {
	// Responses used to be cut off at 128 KiB when stdin ended before the reader caught up.
	it("delivers a response larger than the pipe buffer whole after its input ends", async () => {
		using agentDir = TempDir.createSync("@omp-gw-stdio-");
		const id = "x".repeat(300_000);
		const requestPath = agentDir.join("request.jsonl");
		await Bun.write(requestPath, `${JSON.stringify({ id, path: "/v1/unknown" })}\n`);
		// `sleep` keeps the reply unread until the gateway has had time to quit; nothing it emits marks that.
		const script = `"${process.execPath}" "${cliEntry}" auth-gateway stdio < "${requestPath}" | (sleep 3; cat)`;
		const proc = Bun.spawn(["bash", "-c", script], {
			cwd: agentDir.path(),
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir.path() },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const output = await new Response(proc.stdout).text();
		expect(await proc.exited).toBe(0);
		const lines = output.trim().split("\n");
		expect(JSON.parse(lines.at(-1)!).id).toBe(id);
	}, 30_000);
});
