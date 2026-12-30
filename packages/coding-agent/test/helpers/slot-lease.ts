import * as fs from "node:fs/promises";
import * as path from "node:path";

/** A task-isolation slot's lease held by a process of its own, as another omp process's run holds it. */
export interface ForeignSlotLease {
	/** The pid of the process holding the lease. */
	pid: number;
	/** Let the process end normally, which gives the lease back. */
	release(): Promise<void>;
	/** End the process with `signal`: the kernel drops the lease with it. */
	kill(signal: NodeJS.Signals): Promise<void>;
}

const FILE_LOCK_MODULE = new URL("../../../utils/src/file-lock.ts", import.meta.url).pathname;

/**
 * Take the lease of the slot `baseDir` in a Bun process of its own (`tryAcquireFileLock` with `removeOnRelease`, the
 * lock `takeIsolationSlot` takes), and keep it until {@link ForeignSlotLease.release} or {@link ForeignSlotLease.kill}.
 * Throws when that process could not take it.
 */
export async function holdSlotLeaseElsewhere(baseDir: string): Promise<ForeignSlotLease> {
	await fs.mkdir(path.dirname(baseDir), { recursive: true });
	const script = `
		import { tryAcquireFileLock } from ${JSON.stringify(FILE_LOCK_MODULE)};
		const lease = tryAcquireFileLock(${JSON.stringify(baseDir)}, { removeOnRelease: true });
		console.log(lease === null ? "refused" : "held");
		await new Response(Bun.stdin.stream()).text();
		lease?.release();
	`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd: path.dirname(FILE_LOCK_MODULE),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let line = "";
	while (!line.includes("\n")) {
		const chunk = await reader.read();
		if (chunk.done) {
			throw new Error(`the lease holder exited before it reported: ${await new Response(child.stderr).text()}`);
		}
		line += decoder.decode(chunk.value, { stream: true });
	}
	reader.releaseLock();
	if (line.trim() !== "held") {
		child.kill();
		await child.exited;
		throw new Error(`the lease holder could not take the lease of ${baseDir}: ${line.trim()}`);
	}
	return {
		pid: child.pid,
		release: async () => {
			child.stdin.end();
			await child.exited;
		},
		kill: async signal => {
			child.kill(signal);
			await child.exited;
		},
	};
}
