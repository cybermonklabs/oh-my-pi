/**
 * `omp acp` has no local terminal overlay, so a `pty: true` bash call from the model must still run
 * its command and hand the output back.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { FileLock, IpcConnection, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { type FileLockHandle, TempDir, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import type { Subprocess } from "bun";
import { DAEMON_IDLE_EXIT_GRACE_ENV, DAEMON_WORKER_ARG } from "../src/daemon/protocol";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
/** For the daemon's start and the three ACP requests; the rest of the test's 60 s is for the teardown. */
const WORK_DEADLINE_MS = 40_000;
/** How long the daemon has to exit on SIGTERM before it is killed. */
const DAEMON_STOP_MS = 5_000;

interface ChatRequest {
	messages: { role: string; content: unknown }[];
}

/** A loopback OpenAI-compatible provider that calls `bash` with `args` once, then ends the turn. */
function bashCallingProvider(args: { command: string; pty: boolean }) {
	const toolResults: string[] = [];
	const call = {
		index: 0,
		id: "call_1",
		type: "function",
		function: { name: "bash", arguments: JSON.stringify(args) },
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { messages }: ChatRequest = JSON.parse(await request.text());
			const result = messages.find(message => message.role === "tool");
			if (result) toolResults.push(JSON.stringify(result.content));
			const choice = result
				? { index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }
				: { index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" };
			const chunk = {
				id: "chunk",
				object: "chat.completion.chunk",
				created: 1,
				model: "loopback-model",
				choices: [choice],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	return { server, toolResults };
}

const client: Client = {
	requestPermission: async ({ options }) => ({
		outcome: { outcome: "selected", optionId: options.find(option => option.kind === "allow_once")!.optionId },
	}),
	sessionUpdate: async () => {},
};

/** Settle with `promise`, or reject naming `what` once `deadline` (epoch ms) has passed. */
function before<T>(promise: Promise<T>, deadline: number, what: string): Promise<T> {
	const { promise: late, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => reject(new Error(`${what} did not finish in time`)),
		Math.max(0, deadline - Date.now()),
	);
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The omp daemon of `env`'s daemon dir, as a child of this process. */
function spawnDaemon(env: Record<string, string | undefined>): Subprocess {
	return Bun.spawn([process.execPath, cliEntry, DAEMON_WORKER_ARG], {
		cwd: path.dirname(path.dirname(cliEntry)),
		// Longer than the test: it must not exit before the ACP child dials it, and a daemon that a killed test
		// leaves behind still exits by itself.
		env: { ...env, [DAEMON_IDLE_EXIT_GRACE_ENV]: "60000" },
		stdio: ["ignore", "ignore", "ignore"],
	});
}

/** Resolve once `daemon` accepts a connection at `endpoint`. */
async function untilListening(daemon: Subprocess, endpoint: string, deadline: number): Promise<void> {
	for (;;) {
		if (daemon.exitCode !== null || daemon.signalCode !== null) {
			throw new Error(`the daemon exited before it listened (${daemon.exitCode ?? daemon.signalCode})`);
		}
		try {
			(await IpcConnection.connect(endpoint, { framing: "lines", timeoutMs: 1_000 })).destroy();
			return;
		} catch {
			// Not listening yet.
		}
		if (Date.now() >= deadline) throw new Error(`the daemon did not listen at ${endpoint} in time`);
		await Bun.sleep(25);
	}
}

/** SIGTERM (its cleanup stops its units), then SIGKILL if it has not exited in time. Resolves once it has exited. */
async function stopDaemon(daemon: Subprocess): Promise<void> {
	daemon.kill("SIGTERM");
	const stopped = await Promise.race([daemon.exited.then(() => true), Bun.sleep(DAEMON_STOP_MS).then(() => false)]);
	if (!stopped) {
		daemon.kill("SIGKILL");
		await daemon.exited;
	}
}

test("a pty bash call over ACP runs without a terminal and returns its output", async () => {
	using temp = TempDir.createSync("omp-acp-bash-pty-");
	const deadline = Date.now() + WORK_DEADLINE_MS;
	const home = temp.join("home");
	const daemonDir = temp.join("daemon");
	const env = {
		PATH: Bun.env.PATH,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: Bun.env.TMPDIR,
		OMP_DAEMON_DIR: daemonDir,
		NO_COLOR: "1",
		PI_TEST_RUNTIME: "1",
	};
	const { server, toolResults } = bashCallingProvider({ command: "echo pty-$((40 + 2))", pty: true });
	const loopback = {
		baseUrl: `${server.url.origin}/v1`,
		api: "openai-completions",
		auth: "none",
		models: [{ id: "loopback-model", reasoning: false }],
	};
	await Bun.write(path.join(home, ".omp", "agent", "models.yml"), JSON.stringify({ providers: { loopback } }));
	// The bash step opens a file-touch route to the omp daemon of the child's daemon dir. A daemon the child
	// starts is detached from it and outlives it by its idle grace, past the file's end. So the test starts that
	// daemon itself, as its own child, before the ACP child dials it, and stops it after the ACP child. While the
	// ACP child runs, the test also holds the dir's launch claim, which a client must win before it launches a
	// daemon: if the test's daemon went away, the ACP child could not start a detached one in its place.
	const daemon = spawnDaemon(env);
	let acp: Subprocess | undefined;
	let launchClaim: FileLockHandle | null = null;
	try {
		await untilListening(daemon, ipcEndpoint(daemonDir, "daemon"), deadline);
		launchClaim = tryAcquireFileLock(path.join(daemonDir, "launch.claim"));
		if (!launchClaim) throw new Error(`could not take the launch claim of ${daemonDir}`);
		const proc = Bun.spawn([process.execPath, cliEntry, "acp"], {
			cwd: temp.path(),
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		acp = proc;
		const stdin = new WritableStream<Uint8Array>({
			async write(chunk) {
				proc.stdin.write(chunk);
				await proc.stdin.flush();
			},
		});
		const connection = new ClientSideConnection(() => client, ndJsonStream(stdin, proc.stdout));
		// Form elicitation is what gives the session a tool UI, and with it the PTY gate something to accept.
		await before(
			connection.initialize({ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } }),
			deadline,
			"initialize",
		);
		const { sessionId } = await before(
			connection.newSession({ cwd: temp.path(), mcpServers: [] }),
			deadline,
			"newSession",
		);
		await before(connection.prompt({ sessionId, prompt: [{ type: "text", text: "Run it." }] }), deadline, "prompt");

		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]).toContain("pty-42");
		expect(toolResults[0]).toContain("[pty unavailable; ran without]");
	} finally {
		acp?.kill("SIGKILL");
		await acp?.exited;
		launchClaim?.release();
		await stopDaemon(daemon);
		server.stop(true);
	}
	// After the teardown the test's daemon has exited, and no process holds the dir's daemon lock. One check, so a
	// failure shows both values.
	expect({
		daemonExited: daemon.exitCode !== null || daemon.signalCode !== null,
		daemonLockHeld: FileLock.isHeld(path.join(daemonDir, "daemon.lock")),
	}).toEqual({ daemonExited: true, daemonLockHeld: false });
}, 60_000);
