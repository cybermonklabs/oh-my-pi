import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { constants } from "node:fs";
import { watch } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { observeLinuxRecordLocks } from "../../coding-agent/test/fixtures/linux-record-locks";
import { astEdit, Shell, type ShellRunResult } from "../native/index.js";

const shell = () => new Shell({ sessionEnv: { PATH: "/nonexistent", LC_ALL: "C" } });

const holder = `
const { Database } = require("bun:sqlite");
const db = new Database(process.argv[1]);
try {
  if (process.argv[2] === "initialized") {
    db.run("CREATE TABLE entries (value TEXT NOT NULL)");
    db.run("INSERT INTO entries VALUES ('live')");
  }
  db.run("BEGIN EXCLUSIVE");
  console.log("ready");
  await new Response(Bun.stdin.stream()).text();
} finally {
  db.close();
}
`;

async function withPosixHolder(path: string, run: (pid: number) => Promise<void>, mode = "initialized") {
	const peer = Bun.spawn([process.execPath, "--no-addons", "-e", holder, path, mode], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	const ready = peer.stdout.getReader();
	try {
		const first = await ready.read();
		expect(new TextDecoder().decode(first.value)).toBe("ready\n");
		await run(peer.pid);
	} finally {
		ready.releaseLock();
		peer.stdin.end();
		await peer.exited;
	}
}

const cases = [
	["truncate redirection", "printf 'new\\n' > tree/store"],
	["append redirection", "printf 'new\\n' >> tree/store"],
	["read-write redirection", "printf 'new\\n' 3<> tree/store >&3"],
	["write through a symbolic link", "printf 'new\\n' > alias"],
	["copy destination", "cp source tree/store"],
	["forced copy destination", "cp -f source tree/store"],
	["copy replacement", "cp --remove-destination source tree/store"],
	["rename destination", "mv source tree/store"],
	["rename source", "mv tree/store moved"],
	["file removal", "rm -f tree/store"],
	["recursive removal", "rm -rf tree"],
	["rsync append to a log", "rsync --log-file=tree/store source copied"],
	["rsync in-place write", "rsync --ignore-times --inplace source tree/store"],
	["rsync replacement", "rsync --ignore-times source tree/store"],
	["rsync deletion", "rsync -r --delete empty/ tree/"],
	[
		"deferred external redirection",
		'/bin/mkfifo fifo && { /bin/cat < fifo > tree/store & job=$!; : > fifo; wait "$job"; }',
	],
	["rsync truncate a batch", "rsync --write-batch=tree/store source copied"],
] as const;

for (const [name, command] of cases) {
	test.skipIf(process.platform !== "linux")(
		`embedded shell refuses ${name} on a POSIX-locked SQLite database`,
		async () => {
			const cwd = await mkdtemp(join(tmpdir(), "pi-shell-sqlite-"));
			const path = join(cwd, "tree/store");
			try {
				await mkdir(dirname(path));
				await writeFile(join(cwd, "source"), "replacement\n");
				await mkdir(join(cwd, "empty"));
				await symlink("tree/store", join(cwd, "alias"));
				await withPosixHolder(path, async pid => {
					const locks = await observeLinuxRecordLocks(path);
					expect(locks.some(lock => lock.ownerPid === pid)).toBe(true);
					const before = await readFile(path);
					expect(before.subarray(0, 16).toString()).toBe("SQLite format 3\0");
					const inode = (await stat(path)).ino;
					let output = "";
					const { exitCode } = await shell().run({ command, cwd, timeoutMs: 3000 }, (_error, chunk) => {
						output += chunk;
					});
					if (name === "rsync append to a log") {
						// Rsync treats an unavailable optional log as nonfatal.
						expect(exitCode, output).toBe(0);
						expect(await readFile(join(cwd, "copied"), "utf8")).toBe("replacement\n");
					} else {
						expect(exitCode, `${command}: ${output}`).not.toBe(0);
					}
					// The shell exposes output and status, with no separate errno field.
					expect(output).toContain("Device or resource busy");
					expect((await stat(path)).ino).toBe(inode);
					expect(await readFile(path)).toEqual(before);
					expect(await observeLinuxRecordLocks(path)).toEqual(locks);
				});
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		},
		30_000,
	);
}

for (const suffix of ["-wal", "-journal"] as const) {
	test.skipIf(process.platform !== "linux")(
		`rsync --inplace cannot create a missing ${suffix} beside a held database`,
		async () => {
			const cwd = await mkdtemp(join(tmpdir(), "pi-shell-sidecar-create-"));
			const database = join(cwd, "store");
			const sidecar = `${database}${suffix}`;
			try {
				await writeFile(join(cwd, "source"), "transfer payload\n");
				await withPosixHolder(database, async pid => {
					const locks = await observeLinuxRecordLocks(database);
					expect(locks.some(lock => lock.ownerPid === pid)).toBe(true);
					await expect(lstat(sidecar)).rejects.toHaveProperty("code", "ENOENT");
					const command = `rsync --inplace source store${suffix}`;
					const { exitCode } = await shell().run({ command, cwd, timeoutMs: 15_000 }, () => {});
					expect(exitCode).not.toBe(0);
					await expect(lstat(sidecar)).rejects.toHaveProperty("code", "ENOENT");
					expect(await observeLinuxRecordLocks(database)).toEqual(locks);
				});
				const { exitCode } = await shell().run(
					{ command: `rsync --inplace source store${suffix}`, cwd, timeoutMs: 15_000 },
					() => {},
				);
				expect(exitCode).toBe(0);
				expect(await readFile(sidecar, "utf8")).toBe("transfer payload\n");
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		},
	);
}

test.skipIf(process.platform !== "linux")(
	"deferred truncate redirection refuses a SQLite lock acquired after spawn",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-shell-late-sqlite-"));
		const path = join(cwd, "store");
		let running: Promise<ShellRunResult> | undefined;
		const watching = new AbortController();
		try {
			const start = join(cwd, "start");
			const fifo = join(cwd, "fifo");
			const mkfifo = Bun.spawnSync(["/bin/mkfifo", start, fifo]);
			expect(mkfifo.exitCode, mkfifo.stderr.toString()).toBe(0);
			{
				using db = new Database(path);
				db.run("CREATE TABLE entries (value TEXT)");
				db.run("INSERT INTO entries VALUES ('live')");
			}
			const before = await readFile(path);
			const inode = (await stat(path)).ino;
			expect(await observeLinuxRecordLocks(path)).toEqual([]);
			const marker = Promise.withResolvers<void>();
			watch(cwd, { signal: watching.signal }, (_event, name) => {
				if (name === "ready") marker.resolve();
			});
			let output = "";
			const launched = shell().run(
				{
					command: '{ /bin/true < start 3> ready 4< fifo > store & job=$!; wait "$job"; }',
					cwd,
					timeoutMs: 60_000,
				},
				(_error, chunk) => {
					output += chunk;
				},
			);
			running = launched;
			const release = async (fifoPath: string) => {
				const writer = Bun.spawn(["/bin/sh", "-c", ': > "$1"', "writer", fifoPath], {
					timeout: 30_000,
					killSignal: "SIGKILL",
				});
				expect(await writer.exited).toBe(0);
			};
			await release(start);
			// The child creates the marker between the first open and its second
			// FIFO wait, so the peer acquires the lock after the spawn preflight.
			await Promise.race([
				marker.promise,
				launched.then(() => {
					throw new Error(`shell child exited before the second FIFO: ${output}`);
				}),
			]);
			await withPosixHolder(
				path,
				async pid => {
					const locks = await observeLinuxRecordLocks(path);
					expect(locks.some(lock => lock.ownerPid === pid)).toBe(true);
					await release(fifo);
					const { exitCode } = await launched;
					expect(exitCode, output).toBe(1);
					// The shell exposes output and status, with no separate errno field.
					expect(output).toContain("Device or resource busy");
					expect((await stat(path)).ino).toBe(inode);
					expect(await readFile(path)).toEqual(before);
					expect(await observeLinuxRecordLocks(path)).toEqual(locks);
				},
				"existing",
			);
		} finally {
			watching.abort();
			await running?.catch(() => {});
			await rm(cwd, { recursive: true, force: true });
		}
	},
	75_000,
);

async function truncateAfterFifo(cwd: string) {
	let output = "";
	const { exitCode } = await shell().run(
		{
			command: '/bin/mkfifo start && { /bin/true < start > store-wal & job=$!; : > start; wait "$job"; }',
			cwd,
			timeoutMs: 30_000,
		},
		(_error, chunk) => {
			output += chunk;
		},
	);
	return { exitCode, output };
}

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
	"deferred redirection opens a FIFO despite an unreadable sibling",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-shell-wal-fifo-"));
		try {
			const sibling = join(cwd, "store");
			await writeFile(sibling, "plain sibling", { mode: 0o000 });
			await expect(readFile(sibling)).rejects.toHaveProperty("code", "EACCES");
			const pipe = join(cwd, "store-wal");
			const mkfifo = Bun.spawnSync(["/bin/mkfifo", pipe]);
			expect(mkfifo.exitCode, mkfifo.stderr.toString()).toBe(0);
			await using reader = await open(pipe, constants.O_RDWR | constants.O_NONBLOCK);
			expect((await reader.stat()).isFIFO()).toBe(true);
			const { exitCode, output } = await truncateAfterFifo(cwd);
			expect(exitCode, output).toBe(0);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
	"deferred WAL truncation refuses a database sibling that cannot be reserved",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-shell-read-only-sibling-"));
		try {
			const sibling = join(cwd, "store");
			{
				using db = new Database(sibling);
				db.run("CREATE TABLE entries (value TEXT)");
			}
			await chmod(sibling, 0o400);
			await expect(open(sibling, "r+")).rejects.toHaveProperty("code", "EACCES");
			const wal = join(cwd, "store-wal");
			await writeFile(wal, "existing write-ahead log");
			const before = await readFile(wal);
			const inode = (await stat(wal)).ino;
			const locks = await observeLinuxRecordLocks(sibling, wal);
			expect(await observeLinuxRecordLocks(sibling)).toEqual([]);
			const { exitCode, output } = await truncateAfterFifo(cwd);
			expect(exitCode, output).toBe(1);
			// The shell exposes output and status, with no separate errno field.
			expect(output).toContain("Device or resource busy");
			expect(await readFile(wal)).toEqual(before);
			expect((await stat(wal)).ino).toBe(inode);
			expect(await observeLinuxRecordLocks(sibling, wal)).toEqual(locks);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
	"embedded shell refuses to overwrite a nonempty write-only file with two hard links",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-shell-write-only-"));
		const target = join(cwd, "target");
		const alias = join(cwd, "alias");
		try {
			await writeFile(target, "before\n");
			await link(target, alias);
			const { ino, nlink } = await stat(target);
			expect(nlink).toBe(2);
			expect(await observeLinuxRecordLocks(target)).toEqual([]);
			await chmod(target, 0o200);
			await expect(readFile(target)).rejects.toHaveProperty("code", "EACCES");
			let output = "";
			const { exitCode } = await shell().run(
				{ command: "printf 'replacement\\n' > target", cwd },
				(_error, chunk) => {
					output += chunk;
				},
			);
			expect(exitCode, output).toBe(1);
			await chmod(target, 0o600);
			expect((await stat(target)).ino).toBe(ino);
			expect(await readFile(alias, "utf8")).toBe("before\n");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
	30_000,
);

test.skipIf(process.platform !== "linux")(
	"embedded shell keeps ordinary writes, reads, and exclusive creates",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-shell-ordinary-"));
		try {
			const session = shell();
			const run = async (command: string) => {
				let output = "";
				const result = await session.run({ command, cwd }, (_error, chunk) => {
					output += chunk;
				});
				return { exitCode: result.exitCode, output };
			};
			const file = join(cwd, "ordinary");
			await writeFile(file, "before\n");
			await symlink(basename(file), join(cwd, "alias"));
			expect((await run("printf 'one\\n' > alias && printf 'two\\n' >> ordinary")).exitCode).toBe(0);
			expect(await run("cat < ordinary")).toEqual({ exitCode: 0, output: "one\ntwo\n" });
			expect((await run("set -C; printf 'new\\n' > fresh")).exitCode).toBe(0);
			expect((await run("printf 'bad\\n' > ordinary")).exitCode).not.toBe(0);
			expect(await readFile(file, "utf8")).toBe("one\ntwo\n");
			expect(await readFile(join(cwd, "fresh"), "utf8")).toBe("new\n");
			const replacement = await run("cp fresh ordinary && mv ordinary moved && rm -f alias && rm -f fresh");
			expect(replacement.exitCode, replacement.output).toBe(0);
			expect(await readFile(join(cwd, "moved"), "utf8")).toBe("new\n");
			await expect(lstat(join(cwd, "alias"))).rejects.toHaveProperty("code", "ENOENT");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
	30_000,
);

test.skipIf(process.platform !== "linux")(
	"native AST edit refuses to write a path still locked by SQLite",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-ast-sqlite-"));
		try {
			const path = join(cwd, "source.js");
			const source = "console.log('before');\n";
			await withPosixHolder(
				path,
				async pid => {
					// Start with a zero-byte database so SQLite owns the record lock
					// while the test makes a valid JavaScript input on that inode.
					expect((await stat(path)).size).toBe(0);
					const inode = (await stat(path)).ino;
					const locks = await observeLinuxRecordLocks(path);
					expect(locks.some(lock => lock.ownerPid === pid)).toBe(true);
					await writeFile(path, source);
					const options = { path, lang: "js", rewrites: { "console.log($X)": "console.error($X)" } };
					expect((await astEdit({ ...options, dryRun: true })).totalReplacements).toBe(1);
					// The native edit binding surfaces the OS diagnostic as a string.
					await expect(astEdit({ ...options, dryRun: false })).rejects.toThrow("Device or resource busy");
					expect(await readFile(path, "utf8")).toBe(source);
					expect((await stat(path)).ino).toBe(inode);
					expect(await observeLinuxRecordLocks(path)).toEqual(locks);
				},
				"empty",
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
	30_000,
);

const linux = process.platform === "linux";
const unshare = linux ? Bun.which("unshare") : null;
const namespaceAvailable = unshare !== null && Bun.spawnSync([unshare, "-Ur", "-m", "/bin/true"]).exitCode === 0;
const deferredFixture = join(import.meta.dir, "fixtures/deferred-sqlite-alias.ts");

for (const [label, kind, masked] of [
	["refuses a symlink to a WAL locked after preflight", "symlink", false],
	["refuses a symlink to a WAL locked after preflight with procfs masked", "symlink", true],
	["refuses a late hard link to a nonempty WAL", "hard-link", false],
	["refuses a late write-only hard link to a nonempty WAL", "write-only-link", false],
	["refuses a late write-only hard link to a nonempty WAL with procfs masked", "write-only-link", true],
	["allows a hard link to an empty file", "empty-link", false],
	["truncates an ordinary file through a symlink with procfs masked", "ordinary", true],
] as const) {
	const setpriv = kind === "write-only-link" ? Bun.which("setpriv") : null;
	const needsNamespace = masked || kind === "write-only-link";
	const namespace = needsNamespace && unshare ? [unshare, "-Ur", "-m"] : [];
	const permissions = setpriv ? [setpriv, "--bounding-set=-dac_override,-dac_read_search"] : [];
	const unknown = linux && ((needsNamespace && !namespaceAvailable) || (kind === "write-only-link" && !setpriv));
	test.skipIf(!linux || unknown)(
		`deferred redirection ${label}${unknown ? " (UNKNOWN: user mount namespace unavailable)" : ""}`,
		async () => {
			const fixture = Bun.spawn(
				[...namespace, ...permissions, process.execPath, deferredFixture, kind, masked ? "masked" : "visible"],
				{
					stderr: "pipe",
					timeout: 30_000,
				},
			);
			const [code, stderr] = await Promise.all([fixture.exited, fixture.stderr.text()]);
			expect(code, stderr).toBe(0);
		},
		35_000,
	);
}
