import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const mcpFixture = path.join(import.meta.dir, "fixtures", "readiness-mcp.ts");
const OFF_NOTICE = "because the omp daemon is turned off";

interface ToolSpec {
	function: {
		name: string;
		parameters?: { required?: string[]; properties?: Record<string, { type?: unknown }> };
	};
}

interface ChatRequest {
	messages: { role: string; content?: unknown }[];
	tools?: ToolSpec[];
}

/** One scripted model turn: a call of the first offered tool that `pick` accepts, with `args`. */
interface ToolTurn {
	pick: (name: string) => boolean;
	args: Record<string, unknown>;
}

/**
 * A loopback OpenAI-compatible provider that answers the n-th request of a tool loop (n = the tool
 * results it already holds) with the n-th scripted tool call, then with the text `done`.
 */
function scriptedProvider(turns: ToolTurn[]) {
	const requests: ChatRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({ data: [] });
			const body = (await request.json()) as ChatRequest;
			requests.push(body);
			const step = body.messages.filter(message => message.role === "tool").length;
			const turn = body.tools && step < turns.length ? turns[step] : undefined;
			const tool = turn && body.tools?.find(spec => turn.pick(spec.function.name));
			let delta: Record<string, unknown> = { role: "assistant", content: "done" };
			if (turn) {
				if (!tool) {
					const offered = body.tools?.map(spec => spec.function.name).join(", ");
					return new Response(`no offered tool matches turn ${step}; offered: ${offered}`, { status: 400 });
				}
				const args: Record<string, unknown> = { ...turn.args };
				const schema = tool.function.parameters;
				for (const key of schema?.required ?? []) {
					if (!(key in args) && schema?.properties?.[key]?.type === "string") args[key] = "check";
				}
				const call = { index: 0, id: `call_${step}`, type: "function" };
				delta = {
					role: "assistant",
					tool_calls: [{ ...call, function: { name: tool.function.name, arguments: JSON.stringify(args) } }],
				};
			}
			const chunk = {
				id: "chunk",
				object: "chat.completion.chunk",
				created: 1,
				model: "loopback-model",
				choices: [{ index: 0, delta, finish_reason: turn ? "tool_calls" : "stop" }],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	/** The text of every tool result the provider received, in order. */
	const toolResults = () =>
		(requests.at(-1)?.messages ?? [])
			.filter(message => message.role === "tool")
			.map(message => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
	return { server, requests, toolResults };
}

const bashTurn = (args: Record<string, unknown>): ToolTurn => ({ pick: name => name === "bash", args });
const evalTurn: ToolTurn = {
	pick: name => name === "eval",
	args: { language: "js", code: "console.log(['eval', 'ok'].join('-'))" },
};
const mcpTurn: ToolTurn = { pick: name => name.startsWith("mcp") && name.endsWith("probe_marker"), args: {} };

/** Every process whose environment holds `OMP_DAEMON_DIR=<dir>`: what the run left behind. */
function processesOf(dir: string): { pid: number; cmdline: string }[] {
	if (!fs.existsSync("/proc/self/environ")) return [];
	const found: { pid: number; cmdline: string }[] = [];
	for (const entry of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const environ = fs.readFileSync(`/proc/${entry}/environ`, "utf8").split("\0");
			if (!environ.includes(`OMP_DAEMON_DIR=${dir}`)) continue;
			found.push({ pid: Number(entry), cmdline: fs.readFileSync(`/proc/${entry}/cmdline`, "utf8") });
		} catch {}
	}
	return found;
}

const daemonDirs: string[] = [];

afterEach(() => {
	for (const dir of daemonDirs.splice(0)) {
		for (const { pid } of processesOf(dir)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}
});

interface Launch {
	baseUrl: URL;
	/** `env`: `OMP_DAEMON=off`; `config`: `daemon.enabled: false` in the user's config.yml. */
	off: "env" | "config";
	/** Configure the `probe` MCP server, with its tool offered top-level (`tools.commands: false`) rather than as a bash command. */
	mcp?: boolean;
	args?: string[];
}

/** Runs `omp -p` in a clean home whose one model is served at `baseUrl`, with a private daemon dir. */
async function runCli(temp: TempDir, launch: Launch) {
	const home = temp.join("home");
	const daemonDir = temp.join("daemon");
	daemonDirs.push(daemonDir);
	const agentDir = path.join(home, ".omp", "agent");
	const loopback = {
		baseUrl: `${launch.baseUrl.origin}/v1`,
		api: "openai-completions",
		auth: "none",
		models: [{ id: "loopback-model", reasoning: false }],
	};
	await Bun.write(path.join(agentDir, "models.yml"), JSON.stringify({ providers: { loopback } }));
	const config = {
		daemon: launch.off === "config" ? { enabled: false } : undefined,
		tools: { commands: !launch.mcp },
	};
	if (launch.mcp) {
		const probe = { type: "stdio", command: process.execPath, args: [mcpFixture], env: { SRV_NAME: "probe" } };
		await Bun.write(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { probe } }));
	}
	await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify(config));
	const env: Record<string, string | undefined> = {
		PATH: Bun.env.PATH,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: Bun.env.TMPDIR,
		OMP_DAEMON_DIR: daemonDir,
		NO_COLOR: "1",
		NODE_ENV: "test",
	};
	if (launch.off === "env") env.OMP_DAEMON = "off";
	const proc = Bun.spawn(
		[process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", ...(launch.args ?? ["-p", "go"])],
		{ cwd: temp.path(), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr, daemonDir };
}

/** The run left no daemon: no process that carries its dir, and no daemon dir at all. */
function expectNoDaemon(daemonDir: string) {
	expect(processesOf(daemonDir).map(({ cmdline }) => cmdline.replaceAll("\0", " "))).toEqual([]);
	expect(fs.existsSync(daemonDir) ? fs.readdirSync(daemonDir, { recursive: true }) : "no daemon dir").toBe(
		"no daemon dir",
	);
}

describe("omp with the daemon turned off", () => {
	test("a bash step runs and the run leaves no daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-bash-");
		const { server, toolResults } = scriptedProvider([bashTurn({ command: "echo bash-$((40 + 2))" })]);
		try {
			const result = await runCli(temp, { baseUrl: server.url, off: "env" });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(toolResults().join("\n")).toContain("bash-42");
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 90_000);

	test("an eval step runs and the run leaves no daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-eval-");
		const { server, toolResults } = scriptedProvider([evalTurn]);
		try {
			const result = await runCli(temp, { baseUrl: server.url, off: "env" });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(toolResults().join("\n")).toContain("eval-ok");
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 90_000);

	test("an MCP tool answers from a server the agent runs itself, and the run leaves no daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-mcp-");
		const { server, toolResults } = scriptedProvider([mcpTurn]);
		try {
			const result = await runCli(temp, { baseUrl: server.url, off: "env", mcp: true });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(toolResults().join("\n")).toContain("MARKER_OK::probe");
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 90_000);

	test("bash, eval and MCP steps in one session, turned off in config.yml, leave no daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-session-");
		const { server, toolResults } = scriptedProvider([bashTurn({ command: "echo bash-ok" }), evalTurn, mcpTurn]);
		try {
			const result = await runCli(temp, { baseUrl: server.url, off: "config", mcp: true });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			const results = toolResults();
			expect(results).toHaveLength(3);
			expect(results[0]).toContain("bash-ok");
			expect(results[1]).toContain("eval-ok");
			expect(results[2]).toContain("MARKER_OK::probe");
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 120_000);

	test("a named service step gets the one-line off message and starts nothing", async () => {
		using temp = TempDir.createSync("omp-daemon-off-service-");
		const { server, toolResults } = scriptedProvider([bashTurn({ command: "sleep 30", name: "web" })]);
		try {
			const result = await runCli(temp, { baseUrl: server.url, off: "env" });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(toolResults().join("\n")).toContain(`Named services: unavailable, ${OFF_NOTICE}`);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 90_000);

	test("omp ps says the daemon is off, exits 1 and starts none", async () => {
		using temp = TempDir.createSync("omp-daemon-off-ps-");
		const { server } = scriptedProvider([]);
		try {
			for (const off of ["env", "config"] as const) {
				const result = await runCli(temp, { baseUrl: server.url, off, args: ["ps", "stop", "web"] });
				expect(result.stderr).toContain(`omp ps: unavailable, ${OFF_NOTICE}`);
				expect(result.exitCode).toBe(1);
				expectNoDaemon(result.daemonDir);
			}
		} finally {
			server.stop(true);
		}
	}, 90_000);
});
