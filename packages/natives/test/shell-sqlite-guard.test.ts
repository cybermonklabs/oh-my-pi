import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { observeLinuxRecordLocks } from "../../coding-agent/test/fixtures/linux-record-locks";
import { astEdit, Shell } from "../native/index.js";

const shell = () => new Shell({ sessionEnv: { PATH: "/nonexistent", LC_ALL: "C" } });

const holder = `
const { Database } = require("bun:sqlite");
const db = new Database(process.argv[1]);
try {
  if (process.argv[2] !== "empty") {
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
						expect(output).toContain('Ignoring "log file" setting.');
						expect(await readFile(join(cwd, "copied"), "utf8")).toBe("replacement\n");
					} else {
						expect(exitCode, `${command}: ${output}`).not.toBe(0);
					}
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
					const locks = await observeLinuxRecordLocks(path);
					expect(locks.some(lock => lock.ownerPid === pid)).toBe(true);
					await writeFile(path, source);
					const options = { path, lang: "js", rewrites: { "console.log($X)": "console.error($X)" } };
					expect((await astEdit({ ...options, dryRun: true })).totalReplacements).toBe(1);
					await expect(astEdit({ ...options, dryRun: false })).rejects.toThrow("Device or resource busy");
					expect(await readFile(path, "utf8")).toBe(source);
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
