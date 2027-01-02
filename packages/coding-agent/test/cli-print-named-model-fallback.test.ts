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

interface ToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

/** One streamed turn that makes `calls`, such as `yield` with an `--output-schema` run's answer. */
function streamedCalls(calls: ToolCall[]): Response {
	const toolCalls = calls.map((call, index) => ({
		index,
		id: `call_${index + 1}`,
		type: "function",
		function: { name: call.name, arguments: JSON.stringify(call.arguments) },
	}));
	const chunk = {
		id: "loopback",
		object: "chat.completion.chunk",
		created: 0,
		model: "loopback",
		choices: [{ index: 0, delta: { role: "assistant", tool_calls: toolCalls }, finish_reason: "tool_calls" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

/** A file edit: an armed prewalk hands the run to its target once it succeeds. */
const WRITE_NOTE: ToolCall[] = [{ name: "write", arguments: { path: "notes.txt", content: "note" } }];
/** A plan written and proposed in one turn: `--plan-yolo` approves it and hands the run to its target. */
const PROPOSE_PLAN: ToolCall[] = [
	{ name: "write", arguments: { path: "local://demo-plan.md", content: "# Demo plan\n\n1. Write the note." } },
	{ name: "propose", arguments: { title: "demo" } },
];

const SCHEMA = JSON.stringify({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"] });

/** A `session_stop` hook that asks for another turn after a failed one, with the built-in continuation. */
const stopHookContinuation = () => `pi.on("session_stop", event =>
	event.last_assistant_message?.stopReason === "error" ? { continue: true, additionalContext: "Try again." } : undefined,
);`;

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
	/** Flat ids `other` lists beside `default-model`, as an aggregator lists other providers' models. */
	otherFlatIds?: string[];
	/** `bad` answers READY from its second request on, so an earlier refusal can be followed by an answer. */
	badRecovers?: boolean;
	/**
	 * `bad`'s reply to each of its chat requests in order (READY text after the list); overrides `badRecovers`. A `stall`
	 * opens the stream and sends nothing more.
	 */
	badTurns?: Array<"answer" | "refuse" | "yield" | "stall">;
	/** Turn `retry` off: a turn then fails on its first refusal. */
	noRetry?: boolean;
	/** CLI arguments before `-p`, such as `--provider`. */
	args?: string[];
	/** Positional prompts; one `Answer READY` by default. */
	prompts?: string[];
	/** The discovery provider `late`, with no key and no `auth: none`: discovery reports it unauthenticated. */
	lateWithoutKey?: boolean;
	/** Providers whose every chat request is refused with a 401, as `bad`'s are. */
	refusing?: string[];
	/** Further loopback providers by name, each with the ids it lists. */
	loopbackProviders?: Record<string, string[]>;
	/** Tool calls each named provider's first chat request streams back, before any other rule for it. */
	scriptedCalls?: Record<string, ToolCall[]>;
	/** `--tools` instead of `--no-tools` (`read` with an extension). */
	tools?: string[];
	/** Body of an extension's default export (`pi` in scope), loaded with `-e`; `origin` is the loopback's. */
	extension?: (origin: string) => string;
}

/**
 * Runs `omp -p --model <selector>` against loopback providers: `bad/primary` refuses every request with a 401 and
 * `other/default-model` answers READY. With `anthropic`, the built-in `anthropic` provider answers READY at the
 * loopback too, with Anthropic's server-side fallback turned on. Returns which providers received a chat request,
 * in order, with each request's body and `authorization` header.
 */
async function runPrint(selector: string, config: PrintRun) {
	using tempDir = TempDir.createSync("omp-print-named-model-");
	const requests: string[] = [];
	const bodies: Record<string, unknown>[] = [];
	const authorizations: Array<string | null> = [];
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
				authorizations.push(request.headers.get("authorization"));
				return anthropicAnswer("READY");
			}
			if (!pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
			requests.push(provider);
			bodies.push(JSON.parse(body));
			authorizations.push(request.headers.get("authorization"));
			const badRequest = requests.filter(name => name === "bad").length;
			const scripted = config.scriptedCalls?.[provider];
			if (scripted && requests.filter(name => name === provider).length === 1) return streamedCalls(scripted);
			const badTurn = provider === "bad" ? config.badTurns?.[badRequest - 1] : undefined;
			if (badTurn === "yield") return streamedCalls([{ name: "yield", arguments: { data: { answer: "READY" } } }]);
			if (badTurn === "stall") {
				return new Response(new ReadableStream({ start() {} }), {
					headers: { "content-type": "text/event-stream" },
				});
			}
			const badRefuses =
				provider === "bad" &&
				(badTurn === "refuse" || (config.badTurns === undefined && (!config.badRecovers || badRequest === 1)));
			if (badRefuses || config.refusing?.includes(provider)) {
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
			other: provider("other", ["default-model", ...(config.otherFlatIds ?? [])]),
			bad: provider("bad", [config.badId ?? "primary"]),
			...Object.fromEntries(
				Object.entries(config.loopbackProviders ?? {}).map(([name, ids]) => [name, provider(name, ids)]),
			),
			...(config.anthropic
				? { anthropic: { baseUrl: `${server.url.origin}/anthropic`, apiKey: "sk-ant-api03-loopback" } }
				: {}),
			...(config.lateWithoutKey
				? {
						late: {
							baseUrl: `${server.url.origin}/late`,
							api: "openai-completions",
							discovery: { type: "openai-models-list" },
						},
					}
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
		const extensionPath = tempDir.join("extension.ts");
		if (config.extension) {
			await Bun.write(extensionPath, `export default function (pi) {\n${config.extension(server.url.origin)}\n}\n`);
		}
		const proc = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"--no-title",
				"--no-lsp",
				"--no-extensions",
				// `--no-tools` refuses `-e`.
				...(config.extension ? ["-e", extensionPath] : []),
				...(config.extension || config.tools ? ["--tools", config.tools?.join(",") ?? "read"] : ["--no-tools"]),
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
			return { exitCode, stdout, stderr, requests, bodies, authorizations };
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

	test("a model list walks its later entries with no configured chain, and names the one that answered", async () => {
		const result = await runPrint("bad/primary,other/default-model", {});
		expect(result.requests).toEqual(["bad", "other"]);
		expect(result.stdout).toContain("READY");
		expect(result.stderr.split("\n").filter(line => line.includes("other/default-model"))).toHaveLength(1);
		expect(result.exitCode).toBe(0);
	}, 30_000);

	test("JSON mode also names the later list entry that answered on stderr", async () => {
		const result = await runPrint("bad/primary,other/default-model", { args: ["--mode", "json"] });
		expect(result.requests).toEqual(["bad", "other"]);
		expect(result.stderr).toContain("Answered by fallback model other/default-model");
		expect(result.exitCode).toBe(0);
	}, 30_000);

	test("--provider with a model list starts on the first entry the provider lists, as before", async () => {
		const result = await runPrint("missing,other/default-model", { args: ["--provider", "bad"] });
		expect(result.requests).toEqual(["other"]);
		expect(result.stdout).toContain("READY");
		expect(result.exitCode).toBe(0);
	}, 30_000);

	test("a model list whose entries all fail exits with the last entry's error", async () => {
		const result = await runPrint("bad/primary,other/default-model", { refusing: ["other"] });
		expect(result.requests).toEqual(["bad", "other"]);
		expect(result.stdout).not.toContain("READY");
		expect(result.stderr).toContain(REFUSAL);
		expect(result.exitCode).toBe(1);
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

	test("a literal comma id with an upstream pin is one model, sent with its pin", async () => {
		const result = await runPrint("openrouter/one,two@cerebras", {
			loopbackProviders: { openrouter: ["one,two", "one"] },
			refusing: ["openrouter"],
		});
		expect(result.requests).toEqual(["openrouter"]);
		expect(result.bodies[0]?.model).toBe("one,two");
		expect(result.bodies[0]?.provider).toEqual({ only: ["cerebras"] });
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("--provider never runs another provider's flat id with the same text", async () => {
		const result = await runPrint("primary", {
			args: ["--provider", "bad"],
			badId: "other-id",
			otherFlatIds: ["bad/primary"],
		});
		expect(result.requests).toEqual([]);
		expect(result.stderr).toContain('Model "bad/primary" not found');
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

	test("a /retry that --max-time cuts before the model replies leaves the retried failure the result", async () => {
		const result = await runPrint("bad/primary", {
			badTurns: ["refuse", "stall"],
			noRetry: true,
			args: ["--max-time", "5s"],
			prompts: ["First", "/retry"],
		});
		expect(result.requests).toEqual(["bad", "bad"]);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a role run's /retry that --max-time cuts before the model replies leaves the retried failure the result", async () => {
		const result = await runPrint("@council", {
			modelRoles: { council: "bad/primary" },
			badTurns: ["answer", "refuse", "stall"],
			noRetry: true,
			args: ["--max-time", "5s"],
			prompts: ["First", "Second", "/retry"],
		});
		expect(result.requests).toEqual(["bad", "bad", "bad"]);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.stdout).not.toContain("READY");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a role run's /retry past --max-time that settles no reply does not report an earlier answer", async () => {
		// `Second` stalls until the deadline cuts it; the `/retry` after the deadline settles no reply of its own.
		const result = await runPrint("@council", {
			modelRoles: { council: "bad/primary" },
			badTurns: ["answer", "stall", "stall"],
			noRetry: true,
			args: ["--max-time", "5s"],
			prompts: ["First", "Second", "/retry"],
		});
		expect(result.requests.slice(0, 2)).toEqual(["bad", "bad"]);
		expect(result.stdout).not.toContain("READY");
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

	test.each<{ handoff: string[]; calls: ToolCall[] }>([
		{ handoff: ["--prewalk"], calls: WRITE_NOTE },
		{ handoff: ["--prewalk-into", "other/default-model"], calls: WRITE_NOTE },
		{ handoff: ["--plan-yolo"], calls: PROPOSE_PLAN },
	])(
		"$handoff into another model sends it no request, and the run exits 1",
		async ({ handoff, calls }) => {
			const result = await runPrint("bad/primary", {
				args: handoff,
				badTurns: ["answer"],
				scriptedCalls: { bad: calls },
				tools: ["write"],
				modelRoles: { smol: "other/default-model" },
			});
			expect(result.requests).not.toContain("other");
			expect(result.stderr).toContain("This run is held to bad/primary; it sent no request to other/default-model.");
			expect(result.exitCode).toBe(1);
		},
		30_000,
	);

	test.each<{ handoff: string[]; calls: ToolCall[] }>([
		{ handoff: ["--prewalk-into", "bad/primary"], calls: WRITE_NOTE },
		{ handoff: ["--plan-yolo", "--plan-yolo-into", "bad/primary"], calls: PROPOSE_PLAN },
	])(
		"$handoff into the named model itself goes on, and the named model answers",
		async ({ handoff, calls }) => {
			const result = await runPrint("bad/primary", {
				args: handoff,
				badTurns: ["answer"],
				scriptedCalls: { bad: calls },
				tools: ["write"],
			});
			expect(new Set(result.requests)).toEqual(new Set(["bad"]));
			expect(result.stderr).not.toContain("held to");
			expect(result.stdout).toContain("READY");
			expect(result.exitCode).toBe(0);
		},
		30_000,
	);

	test("--prewalk-into the named model itself is no handoff, so the run goes on", async () => {
		const result = await runPrint("bad/primary", { args: ["--prewalk-into", "bad/primary"] });
		expect(result.requests).toEqual(["bad"]);
		expect(result.stderr).not.toContain("held to");
		expect(result.stderr).toContain(REFUSAL);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a session_stop hook's turn after a failed prompt does not replace the failure", async () => {
		const result = await runPrint("bad/primary", {
			badRecovers: true,
			noRetry: true,
			extension: stopHookContinuation,
		});
		expect(result.requests).toEqual(["bad", "bad"]);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.stdout).not.toContain("READY");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a turn a session_stop hook's message asks for after a failed prompt does not replace the failure", async () => {
		const result = await runPrint("bad/primary", {
			badRecovers: true,
			noRetry: true,
			extension: () => `pi.on("session_stop", event => {
				if (event.last_assistant_message?.stopReason === "error") {
					pi.sendMessage({ customType: "x", content: "Try again.", display: false }, { triggerTurn: true });
				}
			});`,
		});
		expect(result.requests).toEqual(["bad", "bad"]);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.stdout).not.toContain("READY");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a hook's turn after a schema reminder's failed turn does not replace the failure", async () => {
		// The prompt answers without `yield`; the reminder's turn gets a 401; the hook's turn then yields.
		const result = await runPrint("bad/primary", {
			badTurns: ["answer", "refuse", "yield"],
			noRetry: true,
			args: ["--output-schema", SCHEMA],
			extension: stopHookContinuation,
		});
		expect(result.requests.slice(0, 3)).toEqual(["bad", "bad", "bad"]);
		expect(result.stderr).toContain(REFUSAL);
		expect(result.stdout).not.toContain("READY");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test.each<{ name: string; selector: string }>([
		{ name: "role", selector: "@council" },
		{ name: "model list", selector: "bad/primary,other/default-model" },
	])(
		"a $name run still reports a hook's yield after a schema reminder's failed turn, as before",
		async ({ selector }) => {
			const result = await runPrint(selector, {
				modelRoles: { council: "bad/primary" },
				badTurns: ["answer", "refuse", "yield"],
				noRetry: true,
				args: ["--output-schema", SCHEMA],
				extension: stopHookContinuation,
			});
			expect(result.requests.slice(0, 3)).toEqual(["bad", "bad", "bad"]);
			expect(result.stdout).toContain("READY");
			expect(result.exitCode).toBe(0);
		},
		30_000,
	);

	test.each(["other/default-model:eea", "bad/primary:eea"])(
		"an invalid suffix on %s is refused, not dropped",
		async selector => {
			const result = await runPrint(selector, {});
			expect(result.requests).toEqual([]);
			expect(result.stderr).toContain(`Model "${selector}" not found`);
			expect(result.exitCode).toBe(1);
		},
		30_000,
	);

	test("an extension's model switch during the run sends no request to the other model", async () => {
		const result = await runPrint("bad/primary", {
			badTurns: ["answer"],
			noRetry: true,
			extension: () => `let switched = false;
			pi.on("session_stop", async (_event, ctx) => {
				if (switched) return undefined;
				switched = true;
				await pi.setModel(ctx.modelRegistry.find("other", "default-model"));
				return { continue: true, additionalContext: "Go on." };
			});`,
		});
		expect(result.requests).toEqual(["bad"]);
		expect(result.stderr).toContain("held to bad/primary");
		expect(result.stderr).toContain("other/default-model");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("an extension's switch to the named model on another upstream route sends no request there", async () => {
		const result = await runPrint("openrouter/one@cerebras", {
			loopbackProviders: { openrouter: ["one"] },
			noRetry: true,
			extension: () => `let switched = false;
			pi.on("session_stop", async (_event, ctx) => {
				if (switched) return undefined;
				switched = true;
				const model = ctx.modelRegistry.find("openrouter", "one");
				await pi.setModel({ ...model, compat: { ...model.compat, openRouterRouting: { only: ["sambanova"] } } });
				return { continue: true, additionalContext: "Go on." };
			});`,
		});
		expect(result.requests).toEqual(["openrouter"]);
		expect(result.bodies[0]?.provider).toEqual({ only: ["cerebras"] });
		expect(result.stderr).toContain("held to openrouter/one@cerebras");
		expect(result.stderr).toContain("openrouter/one@sambanova");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("--prewalk-into the named model on another upstream route sends no request there, and the run exits 1", async () => {
		const result = await runPrint("openrouter/one@cerebras", {
			loopbackProviders: { openrouter: ["one"] },
			scriptedCalls: { openrouter: WRITE_NOTE },
			tools: ["write"],
			args: ["--prewalk-into", "openrouter/one@sambanova"],
		});
		expect(result.bodies.map(body => body.provider)).toEqual(result.bodies.map(() => ({ only: ["cerebras"] })));
		expect(result.stderr).toContain("held to openrouter/one@cerebras");
		expect(result.stderr).toContain("openrouter/one@sambanova");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("--prewalk-into the named model with its upstream slug in other case is no handoff", async () => {
		const result = await runPrint("openrouter/one@cerebras", {
			loopbackProviders: { openrouter: ["one"] },
			args: ["--prewalk-into", "openrouter/one@Cerebras"],
		});
		expect(result.stderr).not.toContain("held to");
		// The prewalk into the held model itself makes its own requests; each one goes to the pinned route.
		expect(new Set(result.requests)).toEqual(new Set(["openrouter"]));
		expect(result.bodies.map(body => body.provider)).toEqual(result.bodies.map(() => ({ only: ["cerebras"] })));
		expect(result.stdout).toContain("READY");
		expect(result.exitCode).toBe(0);
	}, 30_000);
});

describe("print mode with a --model that only an extension registers", () => {
	// `ext` lists the literal id `one,two` and `one`; the run names `ext/one,two` before the extension loads.
	const extProvider = (origin: string) =>
		`pi.registerProvider("ext", { baseUrl: "${origin}/ext/v1", apiKey: "EXT_KEY", api: "openai-completions", models: ${JSON.stringify(["one,two", "one"].map(loopbackModel))} });`;

	test("a literal comma id is one model, not a list", async () => {
		const result = await runPrint("ext/one,two", {
			extension: extProvider,
			refusing: ["ext"],
			chains: { default: ["other/default-model"] },
		});
		expect(result.requests).toEqual(["ext"]);
		expect(result.bodies[0]?.model).toBe("one,two");
		expect(result.stderr).toContain(REFUSAL);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("a handoff into another model sends it no request once a comma selector turns out to name one model", async () => {
		const result = await runPrint("ext/one,two", {
			extension: extProvider,
			scriptedCalls: { ext: WRITE_NOTE },
			tools: ["read", "write"],
			args: ["--prewalk-into", "other/default-model"],
		});
		expect(result.requests).not.toContain("other");
		expect(result.stderr).toContain("This run is held to ext/one,two; it sent no request to other/default-model.");
		expect(result.exitCode).toBe(1);
	}, 30_000);

	// `ext` lists `one` and `two`; a handoff target naming `ext` stays unresolved until the extension loads.
	const extOneTwo = (origin: string) =>
		`pi.registerProvider("ext", { baseUrl: "${origin}/ext/v1", apiKey: "EXT_KEY", api: "openai-completions", models: ${JSON.stringify(["one", "two"].map(loopbackModel))} });`;

	test.each<{ name: string; args: string[] }>([
		{ name: "--prewalk-into the named model in other case", args: ["--prewalk-into", "ext/ONE"] },
		{ name: "--prewalk into a role that is the named model", args: ["--prewalk"] },
	])(
		"$name, resolved once the extension loads, is no handoff, so the named model answers",
		async ({ args }) => {
			const result = await runPrint("ext/one", { extension: extOneTwo, args, modelRoles: { smol: "ext/one" } });
			expect(result.stderr).not.toContain("held to");
			expect(result.requests).toEqual(["ext"]);
			expect(result.bodies[0]?.model).toBe("one");
			expect(result.stdout).toContain("READY");
			expect(result.exitCode).toBe(0);
		},
		30_000,
	);

	test("a handoff target that resolves to another model once the extension loads gets no request", async () => {
		const result = await runPrint("ext/one", {
			extension: extOneTwo,
			scriptedCalls: { ext: WRITE_NOTE },
			tools: ["read", "write"],
			args: ["--prewalk-into", "ext/two"],
		});
		expect(result.bodies.map(body => body.model)).not.toContain("two");
		expect(result.stderr).toContain("This run is held to ext/one; it sent no request to ext/two.");
		expect(result.exitCode).toBe(1);
	}, 30_000);
});

describe("print mode with a --model whose provider an extension registers after startup matched another provider's copy", () => {
	// At startup no provider answers to `late`, so `late/one` matches `other`'s flat id `late/one`; the extension then
	// registers `late` with `ids`.
	const lateProvider = (ids: string[]) => (origin: string) =>
		`pi.registerProvider("late", { baseUrl: "${origin}/late/v1", apiKey: "LATE_KEY", api: "openai-completions", models: ${JSON.stringify(ids.map(loopbackModel))} });`;

	test("the provider's own model answers, not the copy", async () => {
		const result = await runPrint("late/one", { otherFlatIds: ["late/one"], extension: lateProvider(["one"]) });
		expect(result.requests).toEqual(["late"]);
		expect(result.bodies[0]?.model).toBe("one");
		expect(result.stdout).toContain("READY");
		expect(result.exitCode).toBe(0);
	}, 30_000);

	test("a provider without the model fails before any request, naming both providers", async () => {
		const result = await runPrint("late/one", { otherFlatIds: ["late/one"], extension: lateProvider(["two"]) });
		expect(result.requests).toEqual([]);
		expect(result.stderr.split("\n").filter(line => line.startsWith("Error:"))).toEqual([
			'Error: --model late/one: provider late has no model "one"; the startup match was other/late/one',
		]);
		expect(result.exitCode).toBe(1);
	}, 30_000);

	test("--api-key goes to the provider's own model, not the copy's provider", async () => {
		const result = await runPrint("late/one", {
			otherFlatIds: ["late/one"],
			extension: lateProvider(["one"]),
			args: ["--api-key", "late-loopback-key"],
		});
		expect(result.requests).toEqual(["late"]);
		expect(result.authorizations).toEqual(["Bearer late-loopback-key"]);
		expect(result.exitCode).toBe(0);
	}, 30_000);
});

test.each<{ name: string; selector: string; args: string[] }>([
	{ name: "--provider", selector: "one", args: ["--provider", "late"] },
	{ name: "a provider prefix", selector: "late/one", args: [] },
])(
	"print mode reports a discovery provider's missing key with $name, not a missing model",
	async ({ selector, args }) => {
		const result = await runPrint(selector, { args, lateWithoutKey: true });
		expect(result.requests).toEqual([]);
		expect(result.stderr).toContain("No API key found for late");
		expect(result.exitCode).toBe(1);
	},
	30_000,
);

test("--api-key is the named discovery provider's key before its list is fetched, never a copy's", async () => {
	// The test runtime refuses the registry's network, so "could not be fetched" shows that late's list was requested
	// with a key; without one the run stops on "No API key found for late" before any request.
	const result = await runPrint("late/one", {
		lateWithoutKey: true,
		otherFlatIds: ["late/one"],
		args: ["--api-key", "late-loopback-key"],
	});
	expect(result.stderr).toContain("late's model list could not be fetched");
	expect(result.stderr).not.toContain("No API key found for late");
	expect(result.requests).toEqual([]);
	expect(result.exitCode).toBe(1);
}, 30_000);
