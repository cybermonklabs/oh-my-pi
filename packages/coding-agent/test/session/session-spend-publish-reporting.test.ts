import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import { listTreeJournals } from "@oh-my-pi/pi-coding-agent/modes/subagent-spend-tracker";
import { artifactsCopyPending, copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	artifactsTreeScope,
	FileSessionStorage,
	markUncopiedJournals,
	MemorySessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { copyTranscript } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

afterEach(() => vi.restoreAllMocks());

function fault(code: string, message = code): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

it("keeps a short SQLite tree pending when neither client refresh can see its missing journal", async () => {
	using temp = TempDir.createSync("@omp-spend-refresh-");
	const endpoint = `sqlite:${temp.join("sessions.sqlite")}`;
	const a = new SQL(endpoint);
	const b = new SQL(endpoint);
	const from = temp.join("src");
	const to = temp.join("dst");
	try {
		const options = { adapter: "sqlite" as const, table: "reporting_session", leaseTable: "reporting_lease" };
		const writer = await SqlSessionStorage.create({ ...options, client: a });
		const reader = await SqlSessionStorage.create({ ...options, client: b });
		await writer.writeTextAtomic(`${from}/Kept.jsonl`, "kept\n", { spendCost: 3 });
		await writer.writeTextAtomic(`${to}/Kept.jsonl`, "kept\n", { spendCost: 3 });
		await reader.refresh(artifactsTreeScope(from, to));
		await writer.writeTextAtomic(`${from}/Lost.jsonl`, "lost\n", { spendCost: 1.5 });
		expect(await writer.readText(`${from}/Lost.jsonl`)).toBe("lost\n");
		expect(reader.listFilesSync(from, "*.jsonl")).toEqual([`${from}/Kept.jsonl`]);

		const refresh = spyOn(reader, "refresh").mockRejectedValueOnce(fault("EIO", "copy refresh failed"));
		refresh.mockRejectedValueOnce(fault("EIO", "marker refresh failed"));
		const warn = spyOn(logger, "warn");
		await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, reader);
		expect(refresh).toHaveBeenCalledTimes(2);
		refresh.mockRestore();

		expect(await listTreeJournals(reader, `${to}.jsonl`)).toEqual([`${to}/Kept.jsonl`]);
		expect((await reader.readSpend([`${to}/Kept.jsonl`])).get(`${to}/Kept.jsonl`)).toBe(3);
		expect({
			pending: artifactsCopyPending(`${to}.jsonl`),
			warned: warn.mock.calls.some(([, data]) => JSON.stringify(data)?.includes("marker refresh failed")),
		}).toEqual({ pending: true, warned: true });
	} finally {
		await a.end();
		await b.end();
	}
});

it("keeps a filesystem copy pending when a tool artifact occupies a missing journal's parent", async () => {
	using temp = TempDir.createSync("@omp-spend-parent-");
	const storage = new FileSessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	const target = `${to}/nested/Lost.jsonl`;
	await storage.writeTextAtomic(`${from}.jsonl`, "source\n");
	await storage.writeTextAtomic(`${from}/nested/Lost.jsonl`, "lost\n", { spendCost: 1.5 });
	await storage.writeTextAtomic(`${to}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	await storage.writeTextAtomic(`${to}/nested`, "tool artifact\n");
	await expect(storage.writeTextAtomic(target, "", { expectedSize: null })).rejects.toMatchObject({
		code: "EEXIST",
		path: `${to}/nested`,
	});

	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);
	const { unmarked } = await markUncopiedJournals(storage, from, to);
	expect(await storage.readText(`${to}/nested`)).toBe("tool artifact\n");
	expect(await listTreeJournals(storage, `${to}.jsonl`)).toEqual([`${to}/Kept.jsonl`]);
	expect({ pending: artifactsCopyPending(`${to}.jsonl`), unmarked }).toEqual({ pending: true, unmarked: [target] });
});

it("reports a directory at the filesystem journal leaf and preserves a real journal beside it", async () => {
	using temp = TempDir.createSync("@omp-spend-leaf-");
	const storage = new FileSessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	const target = `${to}/Lost.jsonl`;
	await storage.writeTextAtomic(`${from}/Lost.jsonl`, "lost\n");
	await storage.writeTextAtomic(`${from}/Kept.jsonl`, "source version\n");
	await storage.writeTextAtomic(`${to}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	await fs.promises.mkdir(target);

	const { unmarked } = await markUncopiedJournals(storage, from, to);
	expect(await listTreeJournals(storage, `${to}.jsonl`)).toEqual([`${to}/Kept.jsonl`]);
	expect(await storage.readText(`${to}/Kept.jsonl`)).toBe("kept\n");
	expect(unmarked).toEqual([target]);
});

it("reports a directory that appears at the filesystem leaf during marker publication", async () => {
	using temp = TempDir.createSync("@omp-spend-marker-race-");
	const storage = new FileSessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	const target = `${to}/Lost.jsonl`;
	await storage.writeTextAtomic(`${from}/Lost.jsonl`, "lost\n");
	await fs.promises.mkdir(to);
	const writeTextAtomic = storage.writeTextAtomic.bind(storage);
	spyOn(storage, "writeTextAtomic").mockImplementation(async (file, content, options) => {
		if (file === target) await fs.promises.mkdir(target);
		return writeTextAtomic(file, content, options);
	});

	const { unmarked } = await markUncopiedJournals(storage, from, to);

	expect((await fs.promises.stat(target)).isDirectory()).toBe(true);
	expect(await listTreeJournals(storage, `${to}.jsonl`)).toEqual([]);
	expect(unmarked).toEqual([target]);
});

it("keeps a filesystem copy pending when a directory occupies the journal leaf", async () => {
	using temp = TempDir.createSync("@omp-spend-copy-leaf-");
	const storage = new FileSessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	await storage.writeTextAtomic(`${from}.jsonl`, "source\n");
	await storage.writeTextAtomic(`${from}/Lost.jsonl`, "lost\n", { spendCost: 1.5 });
	await storage.writeTextAtomic(`${to}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	await fs.promises.mkdir(`${to}/Lost.jsonl`);

	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);

	expect(await listTreeJournals(storage, `${to}.jsonl`)).toEqual([`${to}/Kept.jsonl`]);
	expect(await storage.readText(`${to}/Kept.jsonl`)).toBe("kept\n");
	expect((await fs.promises.stat(`${to}/Lost.jsonl`)).isDirectory()).toBe(true);
	expect(artifactsCopyPending(`${to}.jsonl`)).toBe(true);
});

it.each(["EACCES", "ENOENT"])("tries the next in-memory marker after candidate read returns %s", async code => {
	using temp = TempDir.createSync("@omp-spend-candidate-");
	const storage = new MemorySessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	const name = `uncopied-${(Bun.hash.crc32(from) >>> 0).toString(16).padStart(8, "0")}`;
	const first = `${to}/${name}.jsonl`;
	const next = `${to}/${name}-1.jsonl`;
	await storage.writeTextAtomic(first, "kept\n", { spendCost: 3 });
	const listFiles = storage.listFilesSync.bind(storage);
	spyOn(storage, "listFilesSync").mockImplementation((dir, pattern) => {
		if (dir === from) throw fault("EIO");
		return listFiles(dir, pattern);
	});
	spyOn(storage, "listUnderSync").mockImplementation(() => {
		throw fault("EIO");
	});
	const statSync = storage.statSync.bind(storage);
	const stat = spyOn(storage, "statSync").mockImplementation(file => {
		if (file === first) throw fault(code, "could not inspect first candidate");
		return statSync(file);
	});
	const readTextSlices = storage.readTextSlices.bind(storage);
	const read = spyOn(storage, "readTextSlices").mockImplementation(async (file, prefix, suffix) => {
		if (file === first) throw fault(code, "could not inspect first candidate");
		return readTextSlices(file, prefix, suffix);
	});
	const warn = spyOn(logger, "warn");

	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);
	expect([...stat.mock.calls, ...read.mock.calls].map(([file]) => file)).toContain(first);
	stat.mockRestore();
	read.mockRestore();
	const spend = await storage.readSpend([first, next]);
	expect(spend.get(first)).toBe(3);
	expect({
		hasUnknownMarker: spend.has(next) && spend.get(next) === undefined,
		warned: warn.mock.calls.some(([, data]) => JSON.stringify(data)?.includes(first)),
	}).toEqual({ hasUnknownMarker: true, warned: code === "EACCES" });
});

it("warns and holds a filesystem fork pending when its source symlink cannot be resolved", async () => {
	using temp = TempDir.createSync("@omp-spend-realpath-");
	const storage = new FileSessionStorage();
	const source = temp.join("actual.jsonl");
	const alias = temp.join("alias.jsonl");
	const good = temp.join("good.jsonl");
	const bad = temp.join("bad.jsonl");
	await storage.writeTextAtomic(source, "source\n");
	await fs.promises.symlink(source, alias);
	await storage.writeTextAtomic(temp.join("actual/Worker.jsonl"), "worker\n", { spendCost: 3 });
	await copySessionArtifacts(alias, good, storage);
	expect(await listTreeJournals(storage, good)).toEqual([temp.join("good/Worker.jsonl")]);
	expect(artifactsCopyPending(good)).toBe(false);

	const resolve = fs.promises.realpath;
	const denied = spyOn(fs.promises, "realpath").mockImplementation((async (...args: Parameters<typeof resolve>) => {
		if (args[0] === alias) throw fault("EACCES", "source symlink resolution was denied");
		return resolve(...args);
	}) as typeof resolve);
	const warn = spyOn(logger, "warn");
	await copySessionArtifacts(alias, bad, storage);
	expect(denied).toHaveBeenCalledWith(alias);
	const tree = await listTreeJournals(storage, bad);
	expect({
		pending: artifactsCopyPending(bad),
		warned: warn.mock.calls.some(([, data]) => data?.error === "source symlink resolution was denied"),
		// The tree carries the report as well: one mark of a derived name, which outlives this process.
		marked: tree.length === 1 && /\/uncopied-[0-9a-f]{8}\.jsonl$/.test(tree[0] ?? ""),
	}).toEqual({ pending: true, warned: true, marked: true });
});

it("warns and marks an in-memory journal when the destination writer reports ENOENT", async () => {
	using temp = TempDir.createSync("@omp-spend-target-enoent-");
	const storage = new MemorySessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	const source = `${from}/Lost.jsonl`;
	const target = `${to}/Lost.jsonl`;
	await storage.writeTextAtomic(`${from}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	await storage.writeTextAtomic(source, "lost\n", { spendCost: 1.5 });
	const openWriter = storage.openWriter.bind(storage);
	spyOn(storage, "openWriter").mockImplementation((file, options) => {
		if (file === target) throw fault("ENOENT", "destination writer failed");
		return openWriter(file, options);
	});
	const writeTextAtomic = storage.writeTextAtomic.bind(storage);
	spyOn(storage, "writeTextAtomic").mockImplementation(async (file, text, options) => {
		if (file === target && text !== "") throw fault("ENOENT", "destination writer failed");
		return writeTextAtomic(file, text, options);
	});
	const warn = spyOn(logger, "warn");
	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);

	expect(await storage.readText(source)).toBe("lost\n");
	const spend = await storage.readSpend([`${to}/Kept.jsonl`, target]);
	expect(spend.get(`${to}/Kept.jsonl`)).toBe(3);
	expect({
		hasUnknownMarker: spend.has(target) && spend.get(target) === undefined,
		warned: warn.mock.calls.some(([, data]) => JSON.stringify(data)?.includes("destination writer failed")),
	}).toEqual({ hasUnknownMarker: true, warned: true });
});

it("rejects a streaming copy when its in-memory destination writer reports ENOENT", async () => {
	const storage = new MemorySessionStorage();
	const source = "/sessions/src/Worker.jsonl";
	const target = "/sessions/dst/Worker.jsonl";
	await storage.writeTextAtomic(source, "worker\n");
	const error = fault("ENOENT", "destination writer failed");
	spyOn(storage, "openWriter").mockImplementation(() => {
		throw error;
	});

	await expect(copyTranscript(storage, source, target)).rejects.toBe(error);
	expect(await storage.readText(source)).toBe("worker\n");
	expect(await storage.exists(target)).toBe(false);
});

it("leaves the in-memory destination absent when the source journal itself is gone", async () => {
	const storage = new MemorySessionStorage();
	const target = "/sessions/dst/Missing.jsonl";
	expect(await copyTranscript(storage, "/sessions/src/Missing.jsonl", target)).toBe(false);
	expect(await storage.exists(target)).toBe(false);
});

it.each(["close", "unlink"] as const)(
	"warns on failed in-memory %s during cleanup and rejects with the copy error",
	async operation => {
		const storage = new MemorySessionStorage();
		const source = "/sessions/src/Worker.jsonl";
		const target = "/sessions/dst/Worker.jsonl";
		await storage.writeTextAtomic(source, "worker\n", { spendCost: 3 });
		const writeError = fault("EIO", "copy append failed");
		const cleanupError = fault("EACCES", `cleanup ${operation} failed`);
		const openWriter = storage.openWriter.bind(storage);
		spyOn(storage, "openWriter").mockImplementation((file, options) => {
			const writer = openWriter(file, options);
			const append = writer.append.bind(writer);
			spyOn(writer, "append").mockImplementation(async () => {
				await append("partial\n");
				throw writeError;
			});
			if (operation === "close") spyOn(writer, "close").mockRejectedValueOnce(cleanupError);
			return writer;
		});
		if (operation === "unlink") spyOn(storage, "unlink").mockRejectedValueOnce(cleanupError);
		const warn = spyOn(logger, "warn");

		await expect(copyTranscript(storage, source, target)).rejects.toBe(writeError);
		expect(await storage.exists(target)).toBe(operation === "unlink");
		expect(warn.mock.calls.some(([, data]) => data?.error === cleanupError.message)).toBe(true);
	},
);

it.each([
	["memory", "before repair"],
	["file", "before repair"],
	["memory", "during publication"],
] as const)("marks a missing journal on %s storage when its destination vanishes %s", async (kind, timing) => {
	using temp = TempDir.createSync("@omp-spend-marker-vanishes-");
	const storage = kind === "memory" ? new MemorySessionStorage() : new FileSessionStorage();
	const from = temp.join("src");
	const to = temp.join("dst");
	const source = `${from}/Lost.jsonl`;
	const target = `${to}/Lost.jsonl`;
	await storage.writeTextAtomic(`${from}.jsonl`, "source\n");
	await storage.writeTextAtomic(source, "lost\n", { spendCost: 1.5 });
	await storage.writeTextAtomic(`${to}/Kept.jsonl`, "kept\n", { spendCost: 3 });
	// An occupied file reaches the repair pass because the first filesystem copy leaves it in place.
	await storage.writeTextAtomic(target, kind === "memory" ? "" : "occupied\n");

	let removed = false;
	if (timing === "before repair") {
		const exists = storage.exists.bind(storage);
		spyOn(storage, "exists").mockImplementation(async file => {
			const wasPresent = await exists(file);
			if (file === target && wasPresent && !removed) {
				await storage.unlink(target);
				removed = true;
			}
			return wasPresent;
		});
	} else {
		const write = storage.writeTextAtomic.bind(storage);
		spyOn(storage, "writeTextAtomic").mockImplementation(async (file, text, options) => {
			if (file === target && options?.expectedSize === 0 && !removed) {
				await storage.unlink(target);
				removed = true;
			}
			return write(file, text, options);
		});
	}

	await copySessionArtifacts(`${from}.jsonl`, `${to}.jsonl`, storage);

	expect(removed).toBe(true);
	expect(await storage.readText(source)).toBe("lost\n");
	const journals = await listTreeJournals(storage, `${to}.jsonl`);
	expect(journals.sort()).toEqual([`${to}/Kept.jsonl`, target]);
	const spend = await storage.readSpend([target]);
	expect(spend.has(target)).toBe(true);
	expect(spend.get(target)).toBeUndefined();
});
