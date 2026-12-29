import assert from "node:assert/strict";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { observeRecordLocks } from "../../../coding-agent/test/fixtures/linux-record-locks";
import { heldFileMutation, Shell } from "../../native/index.js";

const [kind, proc] = process.argv.slice(2);
assert(
	kind === "symlink" ||
		kind === "hard-link" ||
		kind === "write-only-link" ||
		kind === "ordinary" ||
		kind === "empty-link",
);
const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-deferred-sqlite-alias-"));
const file = (name: string) => path.join(cwd, name);
const database = file("store.db");
const wal = `${database}-wal`;
const index = `${database}-shm`;
const alias = file("alias");
const target = file("ordinary");
const ready = Promise.withResolvers<void>();
const watcher = new AbortController();
try {
	if (kind === "ordinary") {
		await fs.writeFile(target, "original data");
		await fs.symlink("ordinary", alias);
	} else if (kind === "empty-link") {
		await fs.writeFile(target, "");
		await fs.link(target, alias);
	} else if (kind === "symlink") {
		await fs.symlink("store.db-wal", alias);
	}
	const fifo = Bun.spawnSync(["/usr/bin/mkfifo", file("start"), file("gate")]);
	assert.equal(fifo.exitCode, 0, fifo.stderr.toString());
	fsSync.watch(cwd, { signal: watcher.signal }, (_event, name) => {
		if (name === "ready") ready.resolve();
	});
	const shell = new Shell({ sessionEnv: { LC_ALL: "C", PATH: "/nonexistent" } });
	const command = '{ /bin/true < start 3> ready 4< gate > alias & job=$!; wait "$job"; }';
	const running = shell.run({ command, cwd, timeoutMs: 15_000 }, () => {});
	const release = async (name: string) => {
		const writer = Bun.spawn(["/bin/sh", "-c", ': > "$1"', "writer", file(name)], { timeout: 10_000 });
		assert.equal(await writer.exited, 0);
	};
	const maskProc = async () => {
		if (proc !== "masked") return;
		const mount = Bun.spawnSync(["/usr/bin/mount", "-t", "tmpfs", "tmpfs", "/proc"]);
		assert.equal(mount.exitCode, 0, mount.stderr.toString());
		await assert.rejects(fs.lstat("/proc/self/fd"), { code: "ENOENT" });
	};
	try {
		await release("start");
		// The marker appears after preflight and before the child can open the alias.
		await Promise.race([
			ready.promise,
			running.then(({ exitCode }) => {
				throw new Error(`Shell exited at ${exitCode} before the gate`);
			}),
		]);
		if (kind === "ordinary" || kind === "empty-link") {
			const { ino } = await fs.stat(target, { bigint: true });
			await maskProc();
			await release("gate");
			assert.equal((await running).exitCode, 0);
			assert.equal((await fs.stat(target, { bigint: true })).ino, ino);
			assert.equal((await fs.readFile(target)).length, 0);
		} else {
			const holder = path.join(import.meta.dir, "../../../coding-agent/test/fixtures/sqlite-peer-holder.ts");
			const peer = Bun.spawn([process.execPath, holder, database, "posix"], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			});
			const reader = peer.stdout.getReader();
			try {
				assert.equal(new TextDecoder().decode((await reader.read()).value), "ready\n");
				const writeOnly = kind === "write-only-link";
				if (kind === "hard-link" || writeOnly) await fs.link(wal, alias);
				const paths = [database, wal, index];
				const snapshot = () =>
					Promise.all(
						paths.map(async filename => {
							const { dev, ino } = await fs.stat(filename, { bigint: true });
							return { dev, ino, bytes: await fs.readFile(filename) };
						}),
					);
				const before = await snapshot();
				assert(before[1].bytes.length > 32);
				const locks = observeRecordLocks(paths);
				assert(locks.some(lock => lock.file === database && lock.ownerPid === peer.pid));
				assert(locks.some(lock => lock.file === index && lock.ownerPid === peer.pid));
				assert(!locks.some(lock => lock.file === wal));
				await maskProc();
				if (writeOnly) {
					await fs.chmod(wal, 0o200);
					await assert.rejects(fs.readFile(alias), { code: "EACCES" });
					assert.equal((await fs.stat(alias, { bigint: true })).ino, before[1].ino);
				}
				await release("gate");
				const { exitCode } = await running;
				if (writeOnly) await fs.chmod(wal, 0o600);
				const after = await snapshot();
				assert.equal(exitCode, 1, `WAL length was ${before[1].bytes.length}, now ${after[1].bytes.length}`);
				assert.deepEqual(after, before);
				assert.deepEqual(observeRecordLocks(paths), locks);
				if (writeOnly) {
					await fs.chmod(wal, 0o200);
					assert.deepEqual(heldFileMutation(alias), { kind: "unknown", reason: "unreadable-hard-link" });
				}
			} finally {
				reader.releaseLock();
				peer.stdin.end();
				await peer.exited;
			}
		}
	} finally {
		await running.catch(() => {});
	}
} finally {
	watcher.abort();
	await fs.rm(cwd, { recursive: true, force: true });
}
