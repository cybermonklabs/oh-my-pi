import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as os from "node:os";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSkillDescriptionCompressor } from "@oh-my-pi/pi-coding-agent/extensibility/skill-descriptions";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createProductionChildEnv } from "../../../scripts/test-env";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
const SYNTHETIC_CREDENTIAL = "synthetic-not-a-credential";

const fixture = path.join(import.meta.dir, "fixtures/cost-gate-skill-description.ts");

async function run(mode: "supplied" | "root" | "metered" | "queued"): Promise<{ calls: number; spent: number }> {
	// Production fixtures get a private home and no machine credentials or test-runtime marker.
	const child = Bun.spawn([process.execPath, fixture, mode], {
		env: {
			...createProductionChildEnv(),
			// Share only Bun's transpiler cache, not the developer's configuration or state.
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(os.homedir(), ".bun", "install", "cache", "@t@"),
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) throw new Error(stderr);
		return JSON.parse(stdout);
	} finally {
		child.kill();
		await child.exited;
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	unregisterCustomApis("cost-gate-attempt-test");
});

it.each([
	["supplied", 0, 1],
	["root", 0, 1],
	["metered", 1, 1.25],
	["queued", 1, 1],
] as const)(
	"applies the session-tree budget to startup skill compression: %s",
	async (mode, calls, spent) => {
		expect(await run(mode)).toEqual({ calls, spent });
	},
	15_000,
);

// Failure mode: the gate is checked only when the request enters the provider, so a gate the first attempt's spend
// closed lets the provider's retry of that request out.
it.each(["openai-completions", "test-skill-gate-entry"] as const)(
	"checks the cost gate at each send attempt of a skill description: %s",
	async api => {
		using dir = TempDir.createSync("omp-skill-gate-attempt-");
		const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		try {
			const settings = Settings.isolated({ "session.maxCost": 1, "marketplace.autoUpdate": "off" });
			settings.setModelRole("smol", "gated/probe");
			const gate = new CostGate(settings, 0, () => {});
			const posts: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async input => {
					posts.push(String(input));
					// The throttled first attempt's spend closes the gate while the provider waits to retry it.
					gate.record(1);
					return new Response("throttled", { status: 429, headers: { "retry-after": "0" } });
				}),
			);
			if (api === "test-skill-gate-entry") {
				// A custom API keeps its admission at provider entry and retries its own POST.
				registerCustomApi(
					api,
					(model, _context, options) => {
						const stream = new AssistantMessageEventStream();
						const send = options?.fetch ?? globalThis.fetch;
						void (async () => {
							try {
								for (let attempt = 0; attempt < 2; attempt++) {
									await send(`${model.baseUrl}/chat/completions`, { method: "POST", body: "{}" });
								}
								const message = createAssistantMessage("Use when checking attribution.");
								stream.push({ type: "done", reason: "stop", message });
							} catch (error) {
								stream.fail(error);
							}
						})();
						return stream;
					},
					"cost-gate-attempt-test",
				);
			}
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { settings });
			registry.registerProvider("gated", {
				api,
				baseUrl: "https://gated.invalid/v1",
				apiKey: SYNTHETIC_CREDENTIAL,
				models: [
					{
						id: "probe",
						name: "Probe",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 4096,
						maxTokens: 1024,
					},
				],
			});
			const compressor = createSkillDescriptionCompressor(registry, settings, { getCostGate: () => gate });
			const outcome = await compressor
				.compress("attribution", "Plan migrations.", "Compress this.")
				.catch((error: unknown) => error);
			expect(posts).toEqual(["https://gated.invalid/v1/chat/completions"]);
			expect(outcome).toBeInstanceOf(CostCapError);
		} finally {
			auth.close();
		}
	},
);
