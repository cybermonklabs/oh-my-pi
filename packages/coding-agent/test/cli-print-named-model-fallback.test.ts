import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

function loopbackModel(id: string) {
	return {
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 131072,
		maxTokens: 1024,
	};
}

const REFUSAL = "API keys are not supported by this API. Expected OAuth2 access token";

function streamedAnswer(text: string): Response {
	const base = { id: "loopback", object: "chat.completion.chunk", created: 0, model: "loopback" };
	const chunks = [
		{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
		{
			...base,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		},
	];
	const body = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function anthropicAnswer(text: string): Response {
	const usage = { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const message = { id: "msg_1", type: "message", role: "assistant", content: [], model: "loopback", usage };
	const events: Array<Record<string, unknown>> = [
		{ type: "message_start", message: { ...message, stop_reason: null, stop_sequence: null } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

interface PrintRun {
	/** `modelRoles` entries beside the `other/default-model` default. */
	modelRoles?: Record<string, string>;
	/** `retry.fallbackChains` entries. */
	chains?: Record<string, string[]>;
	/** Serve the built-in `anthropic` provider at the loopback, with its server-side fallback on. */
	anthropic?: boolean;
	/** The id `bad` lists; `primary` by default. */
	badId?: string;
	/** List the flat id `bad/primary` on `other`, as an aggregator lists another provider's model. */
	flatIdOnOther?: boolean;
	/** `bad` answers READY from its second request on, so an earlier refusal can be followed by an answer. */
	badRecovers?: boolean;
	/** Turn `retry` off: a turn then fails on its first refusal. */
	noRetry?: boolean;
	/** CLI arguments before `-p`, such as `--provider`. */
	args?: string[];
	/** Positional prompts; one `Answer READY` by default. */
	prompts?: string[];
}

/**
 * Runs `omp -p --model <selector>` against loopback providers: `bad/primary` refuses every request with a 401 and
 * `other/default-model` answers READY. With `anthropic`, the built-in `anthropic` provider answers READY at the
 * loopback too, with Anthropic's server-side fallback turned on. Returns which providers received a chat request,
 * in order, and the request bodies.
 */
async function runPrint(selector: string, config: PrintRun) {
	using tempDir = TempDir.createSync("omp-print-named-model-");
	const requests: string[] = [];
	const bodies: Record<string, unknown>[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			const body = await request.text();
			const provider = pathname.split("/")[1] ?? "";
			if (pathname.endsWith("/v1/messages")) {
				requests.push(provider);
				bodies.push(JSON.parse(body));
				return anthropicAnswer("READY");
			}
			if (!pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
			requests.push(provider);
			bodies.push(JSON.parse(body));
			if (provider === "bad" && (!config.badRecovers || requests.filter(name => name === "bad").length === 1)) {
				return Response.json({ error: { message: REFUSAL, code: 401 } }, { status: 401 });
			}
			return streamedAnswer("READY");
		},
	});
	try {
		const provider = (name: string, ids: string[]) => ({
			baseUrl: `${server.url.origin}/${name}/v1`,
			api: "openai-completions",
			auth: "none",
			models: ids.map(loopbackModel),
		});
		const agent = tempDir.join("home", ".omp", "agent");
		const providers = {
			other: provider("other", ["default-model", ...(config.flatIdOnOther ? ["bad/primary"] : [])]),
			bad: provider("bad", [config.badId ?? "primary"]),
			...(config.anthropic
				? { anthropic: { baseUrl: `${server.url.origin}/anthropic`, apiKey: "sk-ant-api03-loopback" } }
				: {}),
		};
		await Bun.write(path.join(agent, "models.yml"), JSON.stringify({ providers }));
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "other/default-model", ...config.modelRoles },
				retry: config.noRetry
					? { enabled: false }
					: { enabled: true, maxRetries: 1, modelFallback: true, fallbackChains: config.chains ?? {} },
				...(config.anthropic ? { providers: { anthropic: { serverSideFallback: true } } } : {}),
				compaction: { enabled: false },
				task: { crossInstance: false },
			}),
		);
		const home = tempDir.join("home");
		const proc = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"--no-title",
				"--no-lsp",
				"--no-extensions",
				"--no-tools",
				"--no-session",
				...(config.args ?? []),
				"-p",
				"--model",
				selector,
				...(config.prompts ?? ["Answer READY"]),
			],
			{
				cwd: tempDir.path(),
				env: {
					PATH: Bun.env.PATH,
					HOME: home,
					USERPROFILE: home,
					TMPDIR: Bun.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				// Killed before the 30 s test timeout, so a hung run fails its test instead of outliving it.
				timeout: 25_000,
			},
		);
		try {
			const [exitCode, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			return { exitCode, stdout, stderr, requests, bodies };
		} finally {
			proc.kill();
			await proc.exited;
		}
	} finally {
		server.stop(true);
	}
}

describe("print mode with --model", () => {
	test("one named model ends the run with its own error instead of answering with its fallback chain's model", async () => {
		const result = await runPrint("bad/primary", { chains: { "bad/primary": ["other/default-model"] } });
		expect(result.requests).toEqual(["bad"]);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.stdout).not.toContain("READY");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("the default role's chain does not take over a named model either", async () => {
		const result = await runPrint("bad/primary", { chains: { default: ["other/default-model"] } });
		expect(result.requests).toEqual(["bad"]);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("one named Anthropic model is not offered Anthropic's server-side fallback models", async () => {
		const result = await runPrint("anthropic/claude-fable-5", { anthropic: true });
		expect(result.requests).toEqual(["anthropic"]);
		expect(result.bodies[0]?.fallbacks).toBeUndefined();
		expect(result.stdout).toContain("READY");
		expect(result.exitCode).toBe(0);
	}, 30_000);

	test("a role still walks its own chain", async () => {
		const result = await runPrint("@council", {
			modelRoles: { council: "bad/primary" },
			chains: { council: ["other/default-model"] },
		});
		expect(result.requests).toEqual(["bad", "other"]);
		expect(result.stdout).toContain("READY");
		expect(result.exitCode).toBe(0);
	}, 30_000);

	test("a model list still walks to a fallback", async () => {
		const result = await runPrint("bad/primary,other/default-model", {
			chains: { "bad/primary": ["other/default-model"] },
		});
		expect(result.requests).toEqual(["bad", "other"]);
		expect(result.stdout).toContain("READY");
		expect(result.exitCode).toBe(0);
	}, 30_000);

	test("a named model whose provider has no credential fails with an error line, not a stack trace", async () => {
		const result = await runPrint("anthropic/claude-sonnet-4-6", {});
		expect(result.requests).toEqual([]);
		expect(result.stderr).toContain("Error: No API key found for anthropic.");
		expect(result.stderr).not.toMatch(/^\s+at /m);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a named model whose literal id holds a comma is one model, not a list", async () => {
		const result = await runPrint("bad/one,two", { badId: "one,two", chains: { default: ["other/default-model"] } });
		expect(result.requests).toEqual(["bad"]);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("--provider refuses another provider's flat id with the same text", async () => {
		const result = await runPrint("primary", { args: ["--provider", "bad"], badId: "other-id", flatIdOnOther: true });
		expect(result.requests).toEqual([]);
		expect(result.stderr).toContain("belongs to another provider");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("JSON mode keeps the failure event and also writes the named model's error to stderr", async () => {
		const result = await runPrint("bad/primary", {
			args: ["--mode", "json"],
			chains: { default: ["other/default-model"] },
		});
		expect(result.requests).toEqual(["bad"]);
		expect(result.stdout).toContain(REFUSAL);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a failed prompt ends the run even when a later prompt would be answered", async () => {
		const result = await runPrint("bad/primary", { badRecovers: true, noRetry: true, prompts: ["First", "Second"] });
		expect(result.requests).toEqual(["bad"]);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a role run still sends its later prompts after a failed one, as before", async () => {
		const result = await runPrint("@council", {
			modelRoles: { council: "bad/primary" },
			badRecovers: true,
			noRetry: true,
			prompts: ["First", "Second"],
		});
		expect(result.requests).toEqual(["bad", "bad"]);
		expect(result.stdout).toContain("READY");
	}, 30_000);

	test.each<{ handoff: string[] }>([
		{ handoff: ["--prewalk"] },
		{ handoff: ["--prewalk-into", "other/default-model"] },
		{ handoff: ["--plan-yolo"] },
	])(
		"$handoff into another model is refused before any request",
		async ({ handoff }) => {
			const result = await runPrint("bad/primary", { args: handoff, modelRoles: { smol: "other/default-model" } });
			expect(result.requests).toEqual([]);
			expect(result.stderr).toContain(`Error: ${handoff[0]} hands the run to another model`);
			expect(result.exitCode).toBe(1);
		},
		30_000,
	);

	test("--prewalk-into the named model itself is no handoff, so the run goes on", async () => {
		const result = await runPrint("bad/primary", { args: ["--prewalk-into", "bad/primary"] });
		expect(result.requests).toEqual(["bad"]);
		expect(result.stderr).not.toContain("hands the run to another model");
		expect(result.stderr).toContain(REFUSAL);
		expect(result.exitCode).toBe(1);
	}, 30_000);
});
