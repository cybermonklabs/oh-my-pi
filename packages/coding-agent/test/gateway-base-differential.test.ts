import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const GW = "https://gateway.example/v1";
const CATALOG = "https://catalog.stencil.so/models.json.zstd";
const KEY = "api" + "Key";
const ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"ANTHROPIC_BASE_URL",
	"OPENAI_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
	"NODE_EXTRA_CA_CERTS",
	"TOGETHER_API_KEY",
];

interface DiffCase {
	name: string;
	provider: string;
	entry: Record<string, unknown>;
	body: unknown;
	/**
	 * A listed id that must be offered after a list request reached the fixture. Set for every
	 * case whose base lists today: a failed request or a missing id stops the record, so an empty
	 * observation can never become the baseline. Absent only for a recorded-only case (below).
	 */
	positive?: string;
}

const CASES: readonly DiffCase[] = [
	// Built-in openai, anthropic and google at a redirected endpoint list it at a326c403
	// (`redirected-endpoint-roster.test.ts`). Anthropic's list URL keeps a trailing `/v1`
	// (`openai-compat.ts` `toAnthropicDiscoveryBaseUrl`), so it is `${GW}/models`; Gemini's native
	// list is `${GW}/models` too. Both end in `/models` under the fixture's matcher.
	{
		name: "built-in Anthropic versioned",
		provider: "anthropic",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ type: "model", id: "claude-review-diff", display_name: "Review" }], has_more: false },
		positive: "claude-review-diff",
	},
	{
		name: "built-in OpenAI compatible",
		provider: "openai",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	{
		name: "built-in Gemini native",
		provider: "google",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { models: [{ name: "models/gemini-review-diff", supportedGenerationMethods: ["generateContent"] }] },
		positive: "gemini-review-diff",
	},
	{
		name: "configured OpenAI protocol",
		provider: "team-openai",
		entry: { api: "openai-completions", baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	{
		name: "aggregator",
		provider: "together",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "meta-llama/Llama-9-70B-Instruct-Turbo" }] },
		positive: "meta-llama/Llama-9-70B-Instruct-Turbo",
	},
	{
		name: "local server",
		provider: "vllm",
		entry: { baseUrl: GW, [KEY]: "fixture-key" },
		body: { data: [{ id: "review-local-diff" }] },
		positive: "review-local-diff",
	},
	// A conflicting `gateway` key is inert (plan §1.2): the base ignores it, the cut drops it
	// with a report. Each entry is otherwise valid, so it lists as the base does.
	{
		name: "conflicting OpenAI API",
		provider: "openai",
		entry: { api: "openai-completions", baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	{
		name: "conflicting Google native API",
		provider: "google",
		entry: { api: "google-generative-ai", baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm" },
		body: { models: [{ name: "models/gemini-review-diff", supportedGenerationMethods: ["generateContent"] }] },
		positive: "gemini-review-diff",
	},
	{
		name: "conflicting provider",
		provider: "team-openai",
		entry: { api: "openai-completions", baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm" },
		body: { data: [{ id: "gpt-review-diff" }] },
		positive: "gpt-review-diff",
	},
	// A provider-level `discovery:` needs an `api` (models-config.ts `validateDiscoveryApi`), so
	// this entry names anthropic's own. Its list goes to `${GW}/models` or `${GW}/v1/models`;
	// both start with GW and end in `/models`.
	{
		name: "conflicting discovery",
		provider: "anthropic",
		entry: {
			api: "anthropic-messages",
			baseUrl: GW,
			[KEY]: "fixture-key",
			gateway: "litellm",
			discovery: { type: "openai-models-list" },
		},
		body: { data: [{ id: "claude-review-diff" }] },
		positive: "claude-review-diff",
	},
	// Recorded only. Without an `api`, a provider-level `discovery:` fails validation and a326c403
	// skips the whole provider entry (models-config.ts `validateDiscoveryApi`,
	// `dropInvalidModelsConfigEntries`), so anthropic keeps its vendor address and sends nothing to
	// the fixture: the first red run (Job infra-gateway-red-fp65b) saw zero fixture requests for this
	// configuration. The cut must keep that whole-entry skip, so it is recorded, not asserted.
	{
		name: "invalid discovery entry without api",
		provider: "anthropic",
		entry: { baseUrl: GW, [KEY]: "fixture-key", gateway: "litellm", discovery: { type: "openai-models-list" } },
		body: { data: [{ id: "claude-review-diff" }] },
	},
];

/**
 * The cluster runs this same file on a326c403 first with GATEWAY_DIFF_RECORD_FILE,
 * then on the candidate with GATEWAY_DIFF_BASELINE_FILE. The baseline is external:
 * no test invocation may silently create or replace the file it compares against.
 */
describe("gateway cut differential against a326c403", () => {
	let dir: string;
	let env: Array<[string, string | undefined]>;
	beforeEach(() => {
		resetSettingsForTest();
		env = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		dir = path.join(os.tmpdir(), `gateway-differential-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
	});
	afterEach(() => {
		resetSettingsForTest();
		for (const [name, value] of env) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	});

	/** One case's observations, each case in its own config, cache and credential store. */
	async function observe(item: DiffCase) {
		const caseDir = path.join(dir, item.name.replace(/[^a-z0-9]+/gi, "-"));
		fs.mkdirSync(caseDir, { recursive: true });
		const modelsPath = path.join(caseDir, "models.json");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [item.provider]: item.entry } }));
		const auth = await AuthStorage.create(path.join(caseDir, "agent.db"), {
			configValueResolver: resolveConfigValue,
		});
		try {
			// Every request but the catalog's, by origin and path (no query, no headers), so a
			// request that left the fixture is recorded too.
			const requests: string[] = [];
			const fixtureRequests: string[] = [];
			const fetch: FetchImpl = async input => {
				const url = String(input);
				if (url === CATALOG) return new Response("", { status: 503 });
				const parsed = new URL(url);
				requests.push(`${parsed.origin}${parsed.pathname}`);
				if (!url.startsWith(GW) || !parsed.pathname.endsWith("/models")) return new Response("", { status: 404 });
				fixtureRequests.push(parsed.pathname);
				return Response.json(item.body);
			};
			const view = (current: ModelRegistry) =>
				current
					.getAvailableForProviders(new Set([item.provider]), "all")
					.map(model => ({
						id: model.id,
						wire: model.requestModelId ?? model.id,
						api: model.api,
						kind: model.kind ?? "chat",
					}))
					.sort((left, right) => left.id.localeCompare(right.id) || left.api.localeCompare(right.api));
			const registry = new ModelRegistry(auth, modelsPath, { fetch });
			await registry.refreshProvider(item.provider, "online");
			const live = view(registry);
			const offline: FetchImpl = async () => new Response("", { status: 503 });
			const restart = new ModelRegistry(auth, modelsPath, { fetch: offline });
			const beforeRefresh = view(restart);
			await restart.refreshProvider(item.provider, "online");
			const afterRefresh = view(restart);
			return { requests, fixtureRequests, live, beforeRefresh, afterRefresh };
		} finally {
			auth.close();
		}
	}

	const record = process.env.GATEWAY_DIFF_RECORD_FILE;
	const baseline = process.env.GATEWAY_DIFF_BASELINE_FILE;
	// Its oracle is the a326c403 record: a plain run, with neither variable set, has none and skips it.
	test.skipIf(!record && !baseline)(
		"successful provider protocols and restarts have the base's full observations (needs GATEWAY_DIFF_BASELINE_FILE, or GATEWAY_DIFF_RECORD_FILE on a326c403)",
		async () => {
			const observed: Record<string, unknown> = {};
			const failures: string[] = [];
			// Every case runs before any assertion, so one failing case cannot hide another.
			for (const item of CASES) {
				try {
					const result = await observe(item);
					observed[item.name] = result;
					if (item.positive === undefined) continue;
					if (result.fixtureRequests.length === 0) {
						failures.push(
							`${item.name}: no list request reached the fixture (requests: ${JSON.stringify(result.requests)})`,
						);
					}
					if (!result.live.some(model => model.id === item.positive)) {
						failures.push(`${item.name}: listed ${item.positive} is not offered`);
					}
				} catch (error) {
					failures.push(`${item.name}: threw ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			expect(failures).toEqual([]);
			expect(Object.keys(observed).sort()).toEqual(CASES.map(item => item.name).sort());
			if (!!record === !!baseline)
				throw new Error("Set exactly one of GATEWAY_DIFF_RECORD_FILE or GATEWAY_DIFF_BASELINE_FILE");
			if (record) {
				// Use only in the pinned a326c403 control Job; wx prevents replacing evidence.
				fs.writeFileSync(record, `${JSON.stringify(observed, null, 2)}\n`, { flag: "wx" });
			} else {
				const frozen = JSON.parse(fs.readFileSync(baseline!, "utf8")) as Record<string, unknown>;
				expect(Object.keys(frozen).sort()).toEqual(CASES.map(item => item.name).sort());
				// Keyed by case name, so a difference names its case.
				expect(observed).toEqual(frozen);
			}
		},
	);

	// This control is meaningful only on the a326c403 record run: later code
	// deliberately changes the behavior of an eligible opt-in.
	if (process.env.GATEWAY_DIFF_RECORD_FILE) {
		test("K7 on a326c403: the unknown key is ignored for each native protocol", async () => {
			const cases = [
				{
					provider: "anthropic",
					body: { data: [{ type: "model", id: "claude-review-base", display_name: "Control" }], has_more: false },
					positive: "claude-review-base",
				},
				{ provider: "openai", body: { data: [{ id: "gpt-review-base" }] }, positive: "gpt-review-base" },
				{
					provider: "google",
					body: {
						models: [{ name: "models/gemini-review-base", supportedGenerationMethods: ["generateContent"] }],
					},
					positive: "gemini-review-base",
				},
			] as const;
			const auth = await AuthStorage.create(path.join(dir, "agent.db"), { configValueResolver: resolveConfigValue });
			try {
				for (const item of cases) {
					const observations: Array<{ requests: string[]; ids: string[] }> = [];
					for (const flag of [false, true]) {
						const caseDir = path.join(dir, `${item.provider}-${flag}`);
						fs.mkdirSync(caseDir, { recursive: true });
						const file = path.join(caseDir, "models.json");
						fs.writeFileSync(
							file,
							JSON.stringify({
								providers: {
									[item.provider]: {
										baseUrl: GW,
										[KEY]: "fixture-key",
										...(flag ? { gateway: "litellm" } : {}),
									},
								},
							}),
						);
						const requests: string[] = [];
						const fetch: FetchImpl = async input => {
							const url = String(input);
							if (url === CATALOG) return new Response("", { status: 503 });
							if (!url.startsWith(GW) || !new URL(url).pathname.endsWith("/models"))
								return new Response("", { status: 404 });
							requests.push(new URL(url).pathname);
							return Response.json(item.body);
						};
						const current = new ModelRegistry(auth, file, { fetch });
						await current.refreshProvider(item.provider, "online");
						const ids = current
							.getAvailableForProviders(new Set([item.provider]), "all")
							.map(model => model.id)
							.sort();
						expect(requests.length).toBeGreaterThan(0);
						expect(ids).toContain(item.positive);
						observations.push({ requests, ids });
					}
					expect(observations[1]).toEqual(observations[0]);
				}
			} finally {
				auth.close();
			}
		});
	}
});
