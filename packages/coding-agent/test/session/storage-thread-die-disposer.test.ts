/**
 * A fatal storage thread shutdown (`session/storage-thread-host.ts` `die`) must leave no running host behind: the
 * dead thread's exit coordinator can no longer end the subagent workers, so the pool's own exit hook has to, and
 * that hook stands down while `storageThreadHost()` answers (`thread/subagent-worker.ts`). The row runs the death
 * in a process of its own, because `die` ends the process through postmortem.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "fixtures", "storage-thread-die-process.ts");

async function runDeath(): Promise<{ stdout: string; stderr: string; code: number }> {
	const dir = TempDir.createSync("@omp-storage-die-");
	try {
		const child = Bun.spawn([process.execPath, FIXTURE], {
			cwd: path.join(import.meta.dir, ".."),
			env: { ...process.env, STORAGE_THREAD_DSN: `sqlite:${dir.join("sessions.db")}` },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { stdout, stderr, code };
	} finally {
		await dir.remove();
	}
}

it("stops being the running host when the storage thread dies, so the worker pool ends its workers", async () => {
	const run = await runDeath();
	// The instrument reached the death: the thread opened and the process got that far.
	expect({ ready: run.stdout.includes("READY"), stillAlive: run.stdout.includes("STILL-ALIVE") }).toEqual({
		ready: true,
		stillAlive: false,
	});
	expect(run.stderr).toContain("session storage thread is dead");
	expect(run.code).not.toBe(0);
	// The pool's hook ran and saw no host, so it ended its workers.
	expect({
		host: /^HOST (.+)$/m.exec(run.stdout)?.[1],
		disposed: run.stdout.includes("DISPOSED pool"),
	}).toEqual({ host: "none", disposed: true });
}, 90_000);
