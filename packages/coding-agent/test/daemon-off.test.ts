import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";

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
	/** `env`: `OMP_DAEMON=off`; `config`: `daemon.enabled: false` in the user's config.yml; unset: the default. */
	off?: "env" | "config";
	/** Configure the `probe` MCP server, with its tool offered top-level (`tools.commands: false`) rather than as a bash command. */
	mcp?: boolean;
	args?: string[];
	/** The whole argument list after the CLI entry, in place of the agent flags and `args`. */
	argv?: string[];
	/** More environment for the process. */
	env?: Record<string, string>;
	/** Kill the process after this many milliseconds. */
	timeoutMs?: number;
	/** Working directory of the process; default the temp dir. */
	cwd?: string;
	/** More keys for the user's settings. */
	config?: Record<string, unknown>;
	/**
	 * Write this text as the user's legacy `settings.json` and no `config.yml`; the user's settings then
	 * go to an explicit overlay.
	 */
	legacySettings?: string;
}

/** A clean home whose one model is served at `baseUrl`, and the environment that uses it with a private daemon dir. */
async function prepareHome(temp: TempDir, launch: Launch) {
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
		providers: { maxInFlightRequests: { loopback: 1 } },
		...launch.config,
	};
	if (launch.mcp) {
		const probe = { type: "stdio", command: process.execPath, args: [mcpFixture], env: { SRV_NAME: "probe" } };
		await Bun.write(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { probe } }));
	}
	const overlay = temp.join("user-overlay.yml");
	if (launch.legacySettings === undefined) {
		await Bun.write(path.join(agentDir, "config.yml"), JSON.stringify(config));
	} else {
		await Bun.write(path.join(agentDir, "settings.json"), launch.legacySettings);
		await Bun.write(overlay, JSON.stringify(config));
	}
	const env: Record<string, string | undefined> = {
		PATH: Bun.env.PATH,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: Bun.env.TMPDIR,
		OMP_DAEMON_DIR: daemonDir,
		NO_COLOR: "1",
		NODE_ENV: "test",
		...launch.env,
	};
	if (launch.off === "env") env.OMP_DAEMON = "off";
	if (launch.legacySettings !== undefined) env.PI_CONFIG_FILES = overlay;
	return { env, daemonDir };
}

/** Runs `omp -p` in a clean home whose one model is served at `baseUrl`, with a private daemon dir. */
async function runCli(temp: TempDir, launch: Launch) {
	const { env, daemonDir } = await prepareHome(temp, launch);
	const argv = launch.argv ?? ["--no-title", "--no-lsp", "--no-extensions", ...(launch.args ?? ["-p", "go"])];
	const proc = Bun.spawn([process.execPath, cliEntry, ...argv], {
		cwd: launch.cwd ?? temp.path(),
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const timer = launch.timeoutMs === undefined ? undefined : setTimeout(() => proc.kill("SIGKILL"), launch.timeoutMs);
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]).finally(() => clearTimeout(timer));
	return { exitCode, stdout, stderr, daemonDir, killed: proc.signalCode === "SIGKILL" };
}

/** The run left no daemon: no process that carries its dir, and no daemon dir at all. */
function expectNoDaemon(daemonDir: string) {
	expect(processesOf(daemonDir).map(({ cmdline }) => cmdline.replaceAll("\0", " "))).toEqual([]);
	expect(fs.existsSync(daemonDir) ? fs.readdirSync(daemonDir, { recursive: true }) : "no daemon dir").toBe(
		"no daemon dir",
	);
}

/**
 * A private daemon dir holding a token and a listening socket at the daemon endpoint, so a client
 * that ignores the off switch dials it: counts every connection made to that socket.
 */
function daemonSentinel(daemonDir: string) {
	fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(daemonDir, "token"), "sentinel-token", { mode: 0o600 });
	let accepted = 0;
	const listener = Bun.listen({
		unix: ipcEndpoint(daemonDir, "daemon"),
		socket: {
			open(socket) {
				accepted++;
				socket.end();
			},
			data() {},
		},
	});
	const files = () => fs.readdirSync(daemonDir, { recursive: true }).sort();
	const before = files();
	return {
		/** Connections made to the sentinel so far. */
		dialed: () => accepted,
		/** The run dialed nothing and left only the sentinel's own files and no daemon process. */
		expectUntouched() {
			expect(processesOf(daemonDir).map(({ cmdline }) => cmdline.replaceAll("\0", " "))).toEqual([]);
			expect({ accepted, files: files() }).toEqual({ accepted: 0, files: before });
		},
		stop: () => listener.stop(true),
	};
}

/** Stderr is exactly one line that says the daemon is off, with no stack. */
function expectOneOffLine(stderr: string) {
	expect(stderr.trim().split("\n")).toHaveLength(1);
	expect(stderr).toContain(OFF_NOTICE);
}

/** A named pipe no one writes: a process that opens it to read blocks. */
function namedPipe(temp: TempDir): string {
	const pipe = temp.join("unwritten.pipe");
	const made = Bun.spawnSync(["mkfifo", pipe]);
	if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr.toString()}`);
	return pipe;
}

/** A project dir under `temp` whose own `.omp/config.yml` turns the daemon off. */
function projectTurnedOff(temp: TempDir): string {
	const target = temp.join("target");
	fs.mkdirSync(path.join(target, ".omp"), { recursive: true });
	fs.writeFileSync(path.join(target, ".omp", "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
	return target;
}

/** The transcript a run in `project`, with the daemon off by env, recorded there; returns its path. */
async function seedSession(temp: TempDir, baseUrl: URL, project: string): Promise<string> {
	const seeded = await runCli(temp, { baseUrl, off: "env", cwd: project });
	expect(seeded, seeded.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
	const sessions = temp.join("home", ".omp", "agent", "sessions");
	const [file] = fs
		.readdirSync(sessions, { recursive: true, encoding: "utf8" })
		.filter(name => name.endsWith(".jsonl"));
	if (!file) throw new Error("the seeding run recorded no session");
	return path.join(sessions, file);
}

/** An ACP client that allows each permission request once and ignores session updates. */
const acpClient: Client = {
	requestPermission: async ({ options }) => ({
		outcome: { outcome: "selected", optionId: options.find(option => option.kind === "allow_once")?.optionId ?? "" },
	}),
	sessionUpdate: async () => {},
};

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

	test("a limited provider request completes with the daemon off", async () => {
		using temp = TempDir.createSync("omp-daemon-off-limited-provider-");
		const { server, requests } = scriptedProvider([]);
		try {
			const result = await runCli(temp, { baseUrl: server.url, off: "config" });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(requests).toHaveLength(1);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 20_000);

	test("the daemon worker entry refuses in one line, exits 1 and creates nothing", async () => {
		using temp = TempDir.createSync("omp-daemon-off-worker-");
		const { server } = scriptedProvider([]);
		try {
			for (const off of ["env", "config"] as const) {
				const result = await runCli(temp, { baseUrl: server.url, off, argv: ["__omp_worker_daemon"] });
				expectOneOffLine(result.stderr);
				expect(result.exitCode).toBe(1);
				expectNoDaemon(result.daemonDir);
			}
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("omp --smoke-test says the daemon is off in one line and exits 1", async () => {
		using temp = TempDir.createSync("omp-daemon-off-smoke-");
		const { server } = scriptedProvider([]);
		try {
			const result = await runCli(temp, { baseUrl: server.url, off: "env", argv: ["--smoke-test"] });
			expectOneOffLine(result.stderr);
			expect(result.exitCode).toBe(1);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 60_000);
});

describe("omp commands with daemon.enabled false in config.yml only", () => {
	const commands: { name: string; argv: (temp: TempDir) => string[] }[] = [
		{ name: "omp images status", argv: () => ["images", "status", "--json"] },
		{ name: "omp session lease", argv: () => ["session", "lease", "--json", "--", "a-session-id"] },
		{
			name: "omp mv",
			argv: temp => {
				fs.mkdirSync(temp.join("source"), { recursive: true });
				return ["mv", temp.join("source"), temp.join("destination")];
			},
		},
		{ name: "omp tiny-models download", argv: () => ["tiny-models", "download", "lfm2.5-230m", "--json"] },
	];

	for (const command of commands) {
		test(`${command.name} neither dials nor starts a daemon`, async () => {
			using temp = TempDir.createSync("omp-daemon-off-command-");
			const { server } = scriptedProvider([]);
			const sentinel = daemonSentinel(temp.join("daemon"));
			try {
				await runCli(temp, { baseUrl: server.url, off: "config", argv: command.argv(temp) });
				sentinel.expectUntouched();
			} finally {
				sentinel.stop();
				server.stop(true);
			}
		}, 60_000);
	}

	test("omp tiny-models download prints the refusal in its JSON, no stack, and exits 1", async () => {
		using temp = TempDir.createSync("omp-daemon-off-tiny-");
		const { server } = scriptedProvider([]);
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				off: "config",
				argv: ["tiny-models", "download", "lfm2.5-230m", "--json"],
			});
			expect(JSON.parse(result.stdout)).toEqual({
				results: [
					{
						model: "lfm2.5-230m",
						ok: false,
						error: expect.stringContaining(`tiny-models download: unavailable, ${OFF_NOTICE}`),
					},
				],
			});
			expect(result.stderr).not.toMatch(/\n\s+at /);
			expect(result.exitCode).toBe(1);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("omp gc --archive archives an old transcript without dialing the daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-gc-");
		const { server } = scriptedProvider([]);
		const sentinel = daemonSentinel(temp.join("daemon"));
		const id = Bun.randomUUIDv7();
		const journal = temp.join("home", ".omp", "agent", "sessions", "project", `${id}.jsonl`);
		const old = new Date(Date.now() - 90 * 86_400_000);
		const records = [
			{ type: "session", version: 3, id, timestamp: old.toISOString(), cwd: temp.path() },
			{ type: "message", message: { role: "assistant", content: [] } },
		];
		await Bun.write(journal, records.map(record => `${JSON.stringify(record)}\n`).join(""));
		fs.utimesSync(journal, old, old);
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				off: "config",
				argv: [
					"gc",
					"--archive",
					"--apply",
					"--cold-archive-after-days",
					"1",
					"--retain-newest-global",
					"0",
					"--retain-newest-per-cwd",
					"0",
					"--json",
				],
			});
			expect(result.exitCode, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({ archive: { archived: 1 } });
			expect(fs.existsSync(journal)).toBe(false);
			sentinel.expectUntouched();
		} finally {
			sentinel.stop();
			server.stop(true);
		}
	}, 60_000);

	test("omp session lease reads no config from the session ids after --", async () => {
		using temp = TempDir.createSync("omp-daemon-off-lease-ids-");
		const { server } = scriptedProvider([]);
		const sentinel = daemonSentinel(temp.join("daemon"));
		const overlay = temp.join("enable.yml");
		await Bun.write(overlay, JSON.stringify({ daemon: { enabled: true } }));
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				off: "config",
				argv: ["session", "lease", "--json", "--", "--config", overlay],
			});
			expect(result.exitCode, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({ held: [] });
			sentinel.expectUntouched();
		} finally {
			sentinel.stop();
			server.stop(true);
		}
	}, 60_000);

	test("omp session lease does not open a pipe named as a session id after --", async () => {
		using temp = TempDir.createSync("omp-daemon-off-lease-pipe-");
		const { server } = scriptedProvider([]);
		const pipe = namedPipe(temp);
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				off: "config",
				argv: ["session", "lease", "--json", "--", "--config", pipe],
				timeoutMs: 20_000,
			});
			expect({ killed: result.killed, exitCode: result.exitCode }, result.stderr).toEqual({
				killed: false,
				exitCode: 0,
			});
			expect(JSON.parse(result.stdout)).toMatchObject({ held: [] });
		} finally {
			server.stop(true);
		}
	}, 60_000);
});

describe("omp commands that select another project decide from that project's config", () => {
	test("omp images status --dir starts no daemon when the target project turns it off", async () => {
		using temp = TempDir.createSync("omp-daemon-off-images-dir-");
		const { server } = scriptedProvider([]);
		const target = projectTurnedOff(temp);
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				argv: ["images", "status", "--dir", target, "--json"],
				timeoutMs: 30_000,
			});
			expect(result.killed, result.stderr).toBe(false);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("omp ps --dir says the daemon is off when the target project turns it off", async () => {
		using temp = TempDir.createSync("omp-daemon-off-ps-dir-");
		const { server } = scriptedProvider([]);
		const target = projectTurnedOff(temp);
		try {
			const result = await runCli(temp, { baseUrl: server.url, argv: ["ps", "--dir", target, "--json"] });
			expect(result.stderr).toContain(`omp ps: unavailable, ${OFF_NOTICE}`);
			expect(result.exitCode).toBe(1);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("omp acp --cwd serves a limited provider request and leaves no daemon when the target project turns it off", async () => {
		using temp = TempDir.createSync("omp-daemon-off-acp-cwd-");
		const { server, requests } = scriptedProvider([]);
		const target = projectTurnedOff(temp);
		const { env, daemonDir } = await prepareHome(temp, { baseUrl: server.url });
		const proc = Bun.spawn([process.execPath, cliEntry, "acp", "--cwd", target], {
			cwd: temp.path(),
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		try {
			const stdin = new WritableStream<Uint8Array>({
				async write(chunk) {
					proc.stdin.write(chunk);
					await proc.stdin.flush();
				},
			});
			const connection = new ClientSideConnection(() => acpClient, ndJsonStream(stdin, proc.stdout));
			await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await connection.newSession({ cwd: target, mcpServers: [] });
			await connection.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
			expect(requests).toHaveLength(1);
			await proc.stdin.end();
			expect(await proc.exited).toBe(0);
			expectNoDaemon(daemonDir);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
			server.stop(true);
		}
	}, 60_000);
});

describe("omp commands that make no daemon decision", () => {
	test("omp tiny-models list reads no config overlay", async () => {
		using temp = TempDir.createSync("omp-daemon-off-tiny-list-");
		const { server } = scriptedProvider([]);
		const pipe = namedPipe(temp);
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				argv: ["tiny-models", "list", "--json"],
				env: { PI_CONFIG_FILES: pipe },
				timeoutMs: 20_000,
			});
			expect({ killed: result.killed, exitCode: result.exitCode }, result.stderr).toEqual({
				killed: false,
				exitCode: 0,
			});
			expect(JSON.parse(result.stdout)).toBeTruthy();
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 60_000);
});

describe("omp with daemon.enabled false in config.yml and a --config overlay that turns it on", () => {
	test("the run starts one daemon that serves it and leaves no launch claim", async () => {
		using temp = TempDir.createSync("omp-daemon-overlay-on-");
		const { server, requests } = scriptedProvider([]);
		const overlay = temp.join("enable.yml");
		await Bun.write(overlay, JSON.stringify({ daemon: { enabled: true } }));
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				off: "config",
				args: ["--config", overlay, "-p", "go"],
			});
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(requests).toHaveLength(1);
			const daemons = processesOf(result.daemonDir).filter(({ cmdline }) => cmdline.includes("__omp_worker_daemon"));
			expect(daemons).toHaveLength(1);
			expect(fs.existsSync(path.join(result.daemonDir, "launch.claim"))).toBe(false);
		} finally {
			server.stop(true);
		}
	}, 60_000);
});

describe("omp switching into a project that turns the daemon off, from a default-on parent", () => {
	test("omp --resume of a session in that project serves a limited provider request and leaves no daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-resume-");
		const { server, requests } = scriptedProvider([]);
		const target = projectTurnedOff(temp);
		try {
			const session = await seedSession(temp, server.url, target);
			const result = await runCli(temp, {
				baseUrl: server.url,
				args: ["--resume", session, "--model", "loopback/loopback-model", "-p", "Resume in the recorded workspace"],
			});
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(requests).toHaveLength(2);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("omp --resume of a session in that project dials no running daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-resume-dial-");
		const { server, requests } = scriptedProvider([]);
		const target = projectTurnedOff(temp);
		try {
			const session = await seedSession(temp, server.url, target);
			const sentinel = daemonSentinel(temp.join("daemon"));
			try {
				const result = await runCli(temp, {
					baseUrl: server.url,
					args: [
						"--resume",
						session,
						"--model",
						"loopback/loopback-model",
						"-p",
						"Resume in the recorded workspace",
					],
				});
				expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
				expect(requests).toHaveLength(2);
				sentinel.expectUntouched();
			} finally {
				sentinel.stop();
			}
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("omp acp with session/new in that project serves a limited provider request and leaves no daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-acp-new-");
		const { server, requests } = scriptedProvider([]);
		const target = projectTurnedOff(temp);
		const { env, daemonDir } = await prepareHome(temp, { baseUrl: server.url });
		const proc = Bun.spawn(
			[process.execPath, cliEntry, "acp", "--no-session", "--no-title", "--no-lsp", "--no-extensions"],
			{ cwd: temp.path(), env, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
		);
		try {
			const stdin = new WritableStream<Uint8Array>({
				async write(chunk) {
					proc.stdin.write(chunk);
					await proc.stdin.flush();
				},
			});
			const connection = new ClientSideConnection(() => acpClient, ndJsonStream(stdin, proc.stdout));
			await connection.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await connection.newSession({ cwd: target, mcpServers: [] });
			await connection.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
			expect(requests).toHaveLength(1);
			await proc.stdin.end();
			expect(await proc.exited).toBe(0);
			expectNoDaemon(daemonDir);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
			server.stop(true);
		}
	}, 60_000);

	test("omp mv of that project moves it and dials no running daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-mv-source-");
		const { server } = scriptedProvider([]);
		projectTurnedOff(temp);
		const sentinel = daemonSentinel(temp.join("daemon"));
		try {
			const result = await runCli(temp, { baseUrl: server.url, argv: ["mv", "./target", "./moved"] });
			expect(result.exitCode, result.stderr).toBe(0);
			expect(fs.existsSync(temp.join("moved", ".omp", "config.yml"))).toBe(true);
			expect(fs.existsSync(temp.join("target"))).toBe(false);
			sentinel.expectUntouched();
		} finally {
			sentinel.stop();
			server.stop(true);
		}
	}, 60_000);
});

describe("omp with settings that cannot be read", () => {
	test("the daemon worker entry refuses in one line and creates nothing when an explicit overlay is missing", async () => {
		using temp = TempDir.createSync("omp-daemon-off-worker-overlay-");
		const { server } = scriptedProvider([]);
		try {
			for (const off of ["config", undefined] as const) {
				const result = await runCli(temp, {
					baseUrl: server.url,
					off,
					argv: ["__omp_worker_daemon"],
					env: { PI_CONFIG_FILES: temp.join("missing.yml") },
					timeoutMs: 20_000,
				});
				expect({ off, killed: result.killed, exitCode: result.exitCode }).toEqual({
					off,
					killed: false,
					exitCode: 1,
				});
				expectOneOffLine(result.stderr);
				expectNoDaemon(result.daemonDir);
			}
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("omp --smoke-test refuses in one line when an explicit overlay is missing", async () => {
		using temp = TempDir.createSync("omp-daemon-off-smoke-overlay-");
		const { server } = scriptedProvider([]);
		try {
			const result = await runCli(temp, {
				baseUrl: server.url,
				argv: ["--smoke-test"],
				env: { PI_CONFIG_FILES: temp.join("missing.yml") },
				timeoutMs: 60_000,
			});
			expectOneOffLine(result.stderr);
			expect(result.exitCode).toBe(1);
			expectNoDaemon(result.daemonDir);
		} finally {
			server.stop(true);
		}
	}, 90_000);

	test("a run in a project whose settings.json cannot be parsed serves a limited provider request and dials no running daemon", async () => {
		using temp = TempDir.createSync("omp-daemon-off-broken-layer-");
		const { server, requests } = scriptedProvider([]);
		const project = temp.join("project");
		fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
		fs.writeFileSync(path.join(project, ".omp", "settings.json"), "{ not json");
		const sentinel = daemonSentinel(temp.join("daemon"));
		try {
			const result = await runCli(temp, { baseUrl: server.url, cwd: project });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(requests).toHaveLength(1);
			sentinel.expectUntouched();
		} finally {
			sentinel.stop();
			server.stop(true);
		}
	}, 60_000);

	/**
	 * A run in a project whose `.omp/settings.json` is replaced by `make`; `daemon` says whether it may
	 * dial the daemon (the sentinel counts a dial) or must leave it untouched.
	 */
	async function runInProject(
		temp: TempDir,
		make: (file: string) => void,
		daemon: "dialed" | "untouched",
		launch: Partial<Launch> = {},
	) {
		const { server, requests } = scriptedProvider([]);
		const project = temp.join("project");
		fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
		const file = path.join(project, ".omp", "settings.json");
		make(file);
		const sentinel = daemonSentinel(temp.join("daemon"));
		try {
			const result = await runCli(temp, { baseUrl: server.url, cwd: project, timeoutMs: 45_000, ...launch });
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "done\n" });
			expect(requests).toHaveLength(1);
			if (daemon === "dialed") expect(sentinel.dialed()).toBeGreaterThan(0);
			else sentinel.expectUntouched();
		} finally {
			sentinel.stop();
			server.stop(true);
			fs.rmSync(file, { recursive: true, force: true });
		}
	}

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a project settings.json that exists but cannot be read (mode 000) turns the daemon off",
		async () => {
			using temp = TempDir.createSync("omp-daemon-off-mode-000-");
			const unreadable = (file: string) => {
				fs.writeFileSync(file, JSON.stringify({ daemon: { enabled: false } }));
				fs.chmodSync(file, 0o000);
			};
			await runInProject(temp, unreadable, "untouched");
		},
		60_000,
	);

	test("a directory in place of the project settings.json turns the daemon off", async () => {
		using temp = TempDir.createSync("omp-daemon-off-settings-dir-");
		await runInProject(temp, file => fs.mkdirSync(file), "untouched");
	}, 60_000);

	test("a legacy user settings.json that cannot be parsed, with no user config.yml, turns the daemon off", async () => {
		using temp = TempDir.createSync("omp-daemon-off-legacy-");
		await runInProject(temp, () => {}, "untouched", { legacySettings: "{ not json" });
	}, 60_000);

	test("an unparsable settings file of a disabled provider leaves the daemon on", async () => {
		using temp = TempDir.createSync("omp-daemon-off-disabled-provider-");
		await runInProject(temp, file => fs.writeFileSync(file, "{ not json"), "dialed", {
			config: { disabledProviders: ["native"] },
		});
	}, 60_000);
});
