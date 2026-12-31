// Starter for daemon-fd-inherit.test.ts. Descriptor 3 is a file of the test's, passed without
// close-on-exec the way `flock(1)` passes its lock to the command it runs. This process takes the
// lock on it (`lock`) or only holds it open (`host`), starts one omp worker through its real spawn
// path, prints the worker's pid, and exits while the worker keeps running. The test sets
// OMP_DAEMON_DIR and a long daemon idle grace.
//
// argv: <mode: daemon | daemon-units | detached | managed-child> <scratch dir> <lock | host>
// `daemon-units` also has the daemon start a pipe unit, a PTY unit, a detached unit and the mnemopi
// embed worker: the ways the daemon runs the processes it supervises. `managed-child` starts a child
// through the native pipe spawn the daemon uses for pipe units and module workers.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import { spawnManagedChild } from "../../src/daemon/children";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { InferConnection } from "../../src/daemon/modules/infer";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { MNEMOPI_EMBED_WORKER_ARG } from "../../src/mnemopi/embed-protocol";
import { spawnDetached } from "../../src/subprocess/detached";
import { inferenceWorkerEnv, resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";

const LOCK_EX = 2;
const LOCK_NB = 4;
/** Arguments that keep a `bun` child alive until the test stops it. */
const IDLE_ARGS = ["-e", "setInterval(() => {}, 60_000)"];
const [mode, dir, variant] = process.argv.slice(2);
if (variant === "lock") {
	const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
	if (libc.symbols.flock(3, LOCK_EX | LOCK_NB) !== 0) throw new Error("starter could not lock descriptor 3");
} else if (variant !== "host") {
	throw new Error(`unknown variant ${variant}`);
}
const inherited = await fs.readlink("/proc/self/fd/3");
const env = { ...process.env } as Record<string, string>;

let pid: number | undefined;
if (mode === "daemon" || mode === "daemon-units") {
	const client = await daemonClient();
	pid = client.welcome.daemon.pid;
	if (mode === "daemon-units") {
		for (const [key, pty, survive] of [
			["fd-pipe", false, "exec"],
			["fd-pty", true, "exec"],
			["fd-detached", false, "detached"],
		] as const) {
			await client.open({
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key,
				proc: { application: process.execPath, args: [...IDLE_ARGS, key], env, cwd: dir, pty },
				policy: { hold: "persist", survive, restart: "no" },
				lease: false,
				awaitReady: false,
			});
		}
		const command = resolveWorkerSpawnCmd(MNEMOPI_EMBED_WORKER_ARG);
		const [application, ...args] = command.cmd;
		const pong = Promise.withResolvers<void>();
		const embed = new InferConnection<{ type: "ping"; id: string }, { type: string; error?: string }>(
			async () => ({
				key: "embed:fd-inherit-probe",
				params: {
					worker: "embed",
					label: "fd-inherit embed probe",
					application: application!,
					args,
					cwd: command.cwd ?? process.cwd(),
					env: inferenceWorkerEnv(),
					idleMs: 60_000,
				},
			}),
			message => {
				if (message.type === "pong") pong.resolve();
				else if (message.type === "error") pong.reject(new Error(message.error ?? "embed worker error"));
			},
			error => pong.reject(error),
		);
		embed.send({ type: "ping", id: "fd-inherit" });
		await pong.promise;
		await embed.close();
	}
	await closeDaemonClient();
} else if (mode === "detached") {
	const { proc } = spawnDetached(
		[process.execPath, ...IDLE_ARGS, "fd-detached-worker"],
		dir,
		env,
		path.join(dir, "detached.log"),
	);
	pid = proc.pid;
} else if (mode === "managed-child") {
	pid = spawnManagedChild({
		application: process.execPath,
		args: [...IDLE_ARGS, "fd-managed-child"],
		env,
		cwd: dir,
	}).pid;
} else {
	throw new Error(`unknown mode ${mode}`);
}
process.stdout.write(`${JSON.stringify({ pid, inherited })}\n`);
process.exit(0);
