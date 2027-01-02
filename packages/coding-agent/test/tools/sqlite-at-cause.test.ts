import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { createHelpers } from "../../src/eval/js/shared/helpers";
import { applyEditsThenRename, applyWorkspaceEdit } from "../../src/lsp/edits";
import { ToolError } from "../../src/tools/tool-errors";
import { observeLinuxRecordLocks } from "../fixtures/linux-record-locks";
import { withHeldSqlite } from "../fixtures/with-held-sqlite";

const worker = path.join(import.meta.dir, "../fixtures/sqlite-at-cause.ts");

async function run(argv: string[]) {
	const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
	const [status, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	return { status, stdout, stderr };
}

test.skipIf(process.platform !== "linux")(
	"SDK store keeps both WAL locks through eval %load without CLI startup",
	async () => {
		using dir = TempDir.createSync("@sqlite-raw-read-");
		const { status, stdout, stderr } = await run([process.execPath, worker, "raw-read", dir.path()]);
		expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
		const result = JSON.parse(stdout);
		expect(result.read).toBe(true);
		expect(result.before).toHaveLength(2);
		expect(result.after).toEqual(result.before);
		expect(result.before.map((lock: { ownerPid: number }) => lock.ownerPid)).toEqual([-1, -1]);
	},
);

for (const mode of ["eval write()", "LSP overwrite"]) {
	test.skipIf(process.platform !== "linux")(`${mode} refuses to overwrite a peer's live SQLite database`, async () => {
		using dir = TempDir.createSync("@sqlite-peer-write-");
		const target = path.join(dir.path(), "store.db");
		const holder = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "../fixtures/sqlite-peer-holder.ts"), target, "posix"],
			{
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			},
		);
		const reader = holder.stdout.getReader();
		try {
			let ready = "";
			while (!ready.includes("\n")) {
				const chunk = await reader.read();
				if (chunk.done) throw new Error("SQLite holder exited before acquiring the locks");
				ready += new TextDecoder().decode(chunk.value);
			}
			expect(ready).toBe("ready\n");
			const locks = await observeLinuxRecordLocks(target, `${target}-shm`);
			expect(locks.map(lock => lock.file)).toEqual([target, `${target}-shm`]);
			const plain = path.join(dir.path(), "ordinary.db");
			await fs.writeFile(plain, "before");
			const helpers = createHelpers({
				cwd: () => dir.path(),
				env: new Map(),
				localRoots: () => ({}),
				writeText: async (file, text) => {
					await Bun.write(file, text);
				},
				emitStatus: () => {},
			});
			const overwrite = (file: string) =>
				mode === "eval write()"
					? helpers.writeFile(file, "replaced")
					: applyWorkspaceEdit(
							{
								documentChanges: [
									{ kind: "create", uri: pathToFileURL(file).href, options: { overwrite: true } },
								],
							},
							dir.path(),
						);
			const before = await fs.readFile(target);
			await expect(overwrite(target)).rejects.toMatchObject({ code: "EBUSY" });
			expect(await fs.readFile(target)).toEqual(before);
			expect(await observeLinuxRecordLocks(target, `${target}-shm`)).toEqual(locks);
			await overwrite(plain);
			expect(await fs.readFile(plain, "utf8")).toBe(mode === "eval write()" ? "replaced" : "");
		} finally {
			reader.releaseLock();
			holder.stdin.end();
			await holder.exited;
		}
	});
}

test.skipIf(process.platform !== "linux")("a SQLite hard link is not proof that a peer lock is absent", async () => {
	using dir = TempDir.createSync("@sqlite-hard-link-");
	const database = dir.join("store.db");
	const alias = dir.join("alias.txt");
	const db = new Database(database);
	try {
		db.run("CREATE TABLE entries (value TEXT)");
	} finally {
		db.close();
	}
	await fs.link(database, alias);
	expect((await fs.stat(alias)).nlink).toBe(2);
	expect(() => assertNotHeldOpen(alias)).toThrow(
		expect.objectContaining({ code: "EBUSY", path: alias, kind: "unknown", reason: "hard-linked-sqlite" }),
	);
	const plain = dir.join("plain.db");
	const plainAlias = dir.join("ordinary.txt");
	await fs.writeFile(plain, "ordinary");
	await fs.link(plain, plainAlias);
	expect((await fs.stat(plainAlias)).nlink).toBe(2);
	expect(() => assertNotHeldOpen(plainAlias)).not.toThrow();
	await fs.unlink(alias);
	expect(() => assertNotHeldOpen(database)).not.toThrow();
});

for (const route of ["reference rename", "workspace rename"]) {
	test.skipIf(process.platform !== "linux")(
		`LSP ${route} refuses to replace a peer's live SQLite database`,
		async () => {
			using dir = TempDir.createSync("@sqlite-lsp-rename-");
			const source = dir.join("source.txt");
			const target = dir.join("store.db");
			await fs.writeFile(source, "replacement");
			const rename = (destination: string) =>
				route === "reference rename"
					? applyEditsThenRename([], source, destination)
					: applyWorkspaceEdit(
							{
								documentChanges: [
									{
										kind: "rename",
										oldUri: pathToFileURL(source).href,
										newUri: pathToFileURL(destination).href,
										options: { overwrite: true },
									},
								],
							},
							dir.path(),
						);
			await withHeldSqlite(target, async () => {
				await expect(rename(target)).rejects.toMatchObject({ code: "EBUSY" });
				expect(await fs.readFile(source, "utf8")).toBe("replacement");
			});
			const ordinary = dir.join("ordinary.txt");
			await fs.writeFile(ordinary, "old");
			await rename(ordinary);
			expect(await fs.readFile(ordinary, "utf8")).toBe("replacement");
		},
	);
}

test.skipIf(process.platform !== "linux")(
	"LSP rename leaves earlier references intact when a later reference is held",
	async () => {
		using dir = TempDir.createSync("@sqlite-lsp-references-");
		const source = dir.join("before.txt");
		const destination = dir.join("after.txt");
		const first = dir.join("reference.txt");
		const second = dir.join("store.db");
		await Bun.write(source, "source");
		await Bun.write(first, "before.txt");
		const edits = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }, newText: "after" }];
		await withHeldSqlite(second, async () => {
			await expect(
				applyEditsThenRename(
					[
						{ filePath: first, edits },
						{ filePath: second, edits },
					],
					source,
					destination,
				),
			).rejects.toMatchObject({ code: "EBUSY" });
			expect(await Bun.file(first).text()).toBe("before.txt");
			expect(await Bun.file(source).text()).toBe("source");
			expect(await Bun.file(destination).exists()).toBe(false);
		});
	},
);

test("LSP rename restores a reference already written when a later edit is invalid", async () => {
	using dir = TempDir.createSync("@lsp-invalid-reference-");
	const source = dir.join("before.txt");
	const dest = dir.join("after.txt");
	const first = dir.join("first.txt");
	const second = dir.join("second.txt");
	await Bun.write(source, "source");
	await Bun.write(first, "before.txt");
	await Bun.write(second, "before.txt");
	const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } };
	const refs = [
		{ filePath: first, edits: [{ range, newText: "after" }] },
		{
			filePath: second,
			edits: [
				{ range, newText: "after" },
				{ range, newText: "other" },
			],
		},
	];
	await expect(applyEditsThenRename(refs, source, dest)).rejects.toBeInstanceOf(ToolError);
	expect(await Bun.file(first).text()).toBe("before.txt");
	expect(await Bun.file(second).text()).toBe("before.txt");
	expect(await Bun.file(source).text()).toBe("source");
	expect(await Bun.file(dest).exists()).toBe(false);
});

for (const operation of ["reference rename", "workspace rename", "workspace delete"] as const) {
	test.skipIf(process.platform !== "linux")(`LSP ${operation} acts on the symlink to a held database`, async () => {
		using dir = TempDir.createSync("@sqlite-lsp-link-");
		const database = dir.join("store.db");
		const link = dir.join("link");
		const moved = dir.join("moved");
		const uri = pathToFileURL(link).href;
		await withHeldSqlite(database, async () => {
			await fs.symlink(database, link);
			const operationFailure = await (
				operation === "reference rename"
					? applyEditsThenRename([], link, moved)
					: applyWorkspaceEdit(
							{
								documentChanges: [
									operation === "workspace rename"
										? { kind: "rename", oldUri: uri, newUri: pathToFileURL(moved).href }
										: { kind: "delete", uri },
								],
							},
							dir.path(),
						)
			).catch((error: unknown) => error);
			expect(await fs.lstat(link).catch(() => null), String(operationFailure)).toBeNull();
			if (operation !== "workspace delete") expect(await fs.readlink(moved)).toBe(database);
		});
	});
}

for (const operation of ["reference rename source", "workspace rename source", "workspace deletion"]) {
	test.skipIf(process.platform !== "linux")(`LSP ${operation} protects the peer's SQLite pathname`, async () => {
		using dir = TempDir.createSync("@sqlite-lsp-mutation-");
		const source = dir.join("held.db");
		const destination = dir.join("moved.db");
		const uri = pathToFileURL(source).href;
		const rename = operation !== "workspace deletion";
		const mutate = async () => {
			if (operation === "reference rename source") {
				await applyEditsThenRename([], source, destination);
			} else {
				await applyWorkspaceEdit(
					{
						documentChanges: rename
							? [{ kind: "rename", oldUri: uri, newUri: pathToFileURL(destination).href }]
							: [{ kind: "delete", uri }],
					},
					dir.path(),
				);
			}
		};
		await withHeldSqlite(source, async () => {
			await expect(mutate()).rejects.toMatchObject({ code: "EBUSY" });
			expect(await Bun.file(destination).exists()).toBe(false);
		});
		await fs.writeFile(source, "ordinary file");
		await mutate();
		expect(await Bun.file(source).exists()).toBe(false);
		if (rename) expect(await Bun.file(destination).text()).toBe("ordinary file");
	});
}

for (const operation of ["move directory", "overwrite directory", "delete directory"]) {
	test.skipIf(process.platform !== "linux")(`LSP ${operation} protects a nested peer's SQLite pathname`, async () => {
		using dir = TempDir.createSync("@sqlite-lsp-directory-");
		const tree = dir.join("tree");
		const replacement = dir.join("replacement");
		await fs.mkdir(tree);
		await fs.mkdir(replacement);
		const database = path.join(tree, "store.db");
		const uri = pathToFileURL(tree).href;
		const replacementUri = pathToFileURL(replacement).href;
		await withHeldSqlite(database, async () => {
			await expect(
				applyWorkspaceEdit(
					{
						documentChanges: [
							operation === "delete directory"
								? { kind: "delete", uri, options: { recursive: true } }
								: operation === "overwrite directory"
									? { kind: "rename", oldUri: replacementUri, newUri: uri, options: { overwrite: true } }
									: { kind: "rename", oldUri: uri, newUri: pathToFileURL(dir.join("moved")).href },
						],
					},
					dir.path(),
				),
			).rejects.toMatchObject({ code: "EBUSY" });
		});
	});
}

for (const [family, header] of [
	["posix", "zero-byte"],
	["ofd", "zero-byte"],
	["posix", "unrecognized-header"],
] as const) {
	test.skipIf(process.platform !== "linux")(
		`protects ${header === "zero-byte" ? "a zero-byte" : "an unrecognized-header"} SQLite file held by a peer's ${family} locks`,
		async () => {
			using dir = TempDir.createSync("@sqlite-empty-lock-");
			const target = dir.join("empty.db");
			const holder = Bun.spawn(
				[
					process.execPath,
					path.join(import.meta.dir, "../fixtures/sqlite-peer-holder.ts"),
					target,
					family,
					"empty",
				],
				{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
			);
			const reader = holder.stdout.getReader();
			try {
				const decoder = new TextDecoder();
				let ready = "";
				while (!ready.includes("\n")) {
					const chunk = await reader.read();
					if (chunk.done) throw new Error("SQLite holder exited before acquiring the exclusive lock");
					ready += decoder.decode(chunk.value, { stream: true });
				}
				expect(ready).toBe("ready\n");
				expect((await fs.stat(target)).size).toBe(0);
				const locks = await observeLinuxRecordLocks(target);
				expect(locks).not.toHaveLength(0);
				const before = header === "zero-byte" ? Buffer.alloc(0) : Buffer.alloc(4096, 0xa5);
				if (before.length !== 0) {
					// Fixture setup in a separate process from the SQLite holder.
					// A foreign write does not release its POSIX record lock.
					await fs.writeFile(target, before);
					expect(await observeLinuxRecordLocks(target)).toEqual(locks);
				}
				const helpers = createHelpers({
					cwd: () => dir.path(),
					env: new Map(),
					localRoots: () => ({}),
					writeText: async (file, text) => {
						await Bun.write(file, text);
					},
					emitStatus: () => {},
				});
				await expect(helpers.writeFile(target, "replacement")).rejects.toMatchObject({ code: "EBUSY" });
				expect(await fs.readFile(target)).toEqual(before);
				expect(await observeLinuxRecordLocks(target)).toEqual(locks);
			} finally {
				reader.releaseLock();
				holder.stdin.end();
				await holder.exited;
			}
		},
	);
}

test.skipIf(process.platform !== "linux")(
	"refuses raw reads that would release an unshimmed local headerless SQLite lock",
	async () => {
		using dir = TempDir.createSync("@sqlite-empty-local-");
		const fixture = path.join(import.meta.dir, "../fixtures/sqlite-headerless-local.ts");
		const { status, stderr } = await run([process.execPath, fixture, dir.path()]);
		expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
	},
);

for (const mode of ["default", ":memory:", "", "deserialize"]) {
	test.skipIf(process.platform !== "linux")(
		`guards ATTACH through a ${mode || "unnamed"} SQLite connection`,
		async () => {
			using dir = TempDir.createSync("@sqlite-attach-");
			const fixture = path.join(import.meta.dir, "../fixtures/sqlite-attach.ts");
			const rejected = dir.join("unshimmed.db");
			const control = await run([process.execPath, "--no-addons", fixture, mode, rejected]);
			expect(control.status, control.stderr).toBe(78);
			expect(await Bun.file(rejected).exists()).toBe(false);
			const allowed = dir.join("shimmed.db");
			const built = await run([process.execPath, fixture, mode, allowed]);
			expect({ status: built.status, stderr: built.stderr }).toEqual({ status: 0, stderr: "" });
			using db = new Database(allowed, { readonly: true });
			expect(db.query("SELECT value FROM entries").get()).toEqual({ value: "attached" });
		},
	);
}

test.skipIf(process.platform !== "linux")("control: a raw read releases unshimmed ATTACH locks", async () => {
	using dir = TempDir.createSync("@sqlite-attach-control-");
	const fixture = path.join(import.meta.dir, "../fixtures/sqlite-attach.ts");
	const { status, stderr } = await run([process.execPath, fixture, "raw-control", dir.join("store.db")]);
	expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
});
