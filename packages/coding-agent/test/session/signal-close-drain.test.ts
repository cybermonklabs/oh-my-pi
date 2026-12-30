/**
 * A signal is enough to lose a subagent's write.
 *
 * SIGTERM, SIGHUP, SIGINT and an uncaught exception all run the postmortem cleanup, which disposes the agent session
 * and closes its manager (`postmortem.installProcessHandlers`, and the `dispose()` of the interactive and RPC modes).
 * So the close that runs under a signal is the same close this suite measures, in a process that is about to exit:
 * a close that does not wait for a path it accepted writes on takes that write with it, and nothing says so.
 *
 * The child accepts a subagent write on a path other than its own, holds it in the backend, and takes the signal. The
 * hold opens 1.5 s after the signal, so a close that waits for the worker path sees the write land, and a close that
 * does not wait exits before it. The session file carries neither an id nor a timestamp, the shape a lease matcher
 * cannot group.
 *
 * SIGKILL is the control: it cannot be caught, no cleanup runs, and the write must be absent. It shows the probe can
 * report a loss, so a pass on SIGTERM is the store's doing and not the probe's.
 *
 * Measured by lane BoxDrainProbe on 2026-12-29: the write is lost on the drain the box runs (817a31e2) and lands on
 * the whole-store drain of this base.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** The close under the postmortem callback, the shape `AgentSession.dispose()` runs. */
const CHILD = path.join(import.meta.dir, "signal-close-child.ts");
/** The same signal driven end to end: postmortem pass, session teardown, `AgentSession.dispose()`, then the close. */
const SESSION_CHILD = path.join(import.meta.dir, "signal-session-close-child.ts");
const WITNESS_LINE = "subagent durable witness";

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
	const handle = Bun.file(file);
	return (await handle.exists()) ? ((await handle.json()) as Record<string, unknown>) : undefined;
}

async function runUnderSignal(
	signal: NodeJS.Signals,
	child = CHILD,
): Promise<{
	witness: string | undefined;
	closed: Record<string, unknown> | undefined;
	stderr: string;
}> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "signal-close-drain-"));
	try {
		const spawned = Bun.spawn([process.execPath, child, dir], { stdout: "pipe", stderr: "pipe" });
		const reader = spawned.stdout.getReader();
		const ready = await Promise.race([
			reader.read().then(({ value }) => new TextDecoder().decode(value ?? new Uint8Array()).trim()),
			Bun.sleep(20_000).then(() => "timed out waiting for the child"),
		]);
		expect(ready).toBe("ready");
		spawned.kill(signal);
		await spawned.exited;
		const witnessFile = Bun.file(path.join(dir, "witness"));
		return {
			witness: (await witnessFile.exists()) ? await witnessFile.text() : undefined,
			closed: await readJson(path.join(dir, "closed")),
			stderr: await new Response(spawned.stderr).text(),
		};
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

test("a close under SIGTERM keeps a subagent's accepted write", async () => {
	const { witness, closed, stderr } = await runUnderSignal("SIGTERM");
	expect(stderr).toBe("");
	// `beforeCommit` is the loss: the close returned while the held write was still outstanding.
	expect({ stored: witness?.includes(WITNESS_LINE) ?? false, closed }).toEqual({
		stored: true,
		closed: { beforeCommit: false, reports: [] },
	});
}, 60_000);

test("SIGKILL loses the write, so the probe can report a loss", async () => {
	const { witness, closed } = await runUnderSignal("SIGKILL");
	expect({ stored: witness?.includes(WITNESS_LINE) ?? false, closed }).toEqual({ stored: false, closed: undefined });
}, 60_000);

test("a session teardown under SIGTERM keeps a subagent's accepted write", async () => {
	const { witness, closed } = await runUnderSignal("SIGTERM", SESSION_CHILD);
	// End to end: no close() call of this probe's own. The signal reaches the registered teardown, which disposes the
	// session, and the session closes its manager, as the interactive and RPC modes wire it.
	expect({ stored: witness?.includes(WITNESS_LINE) ?? false, closed }).toEqual({
		stored: true,
		closed: { reason: "sigterm", beforeCommit: false, reports: [] },
	});
}, 90_000);
