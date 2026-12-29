import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { nextTurn, until } from "../helpers/refusing-session-stores";
import { HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const id = "01a1f000-0000-7000-8000-0000000000d6";
const workerId = "01a1f000-0000-7000-8000-0000000000d7";

// One filename shape only: `old/current.jsonl`, `new/current.jsonl` and `old/current/Worker.jsonl` parse to no lease key
// (`sessionLeaseId`). Under a stamped name, `<stamp>_<id>.jsonl`, the old parent, the moved parent and the old worker
// all parse to the SAME lease id, so a drain that waits for writes by filename-derived lease covers the worker for
// free and the case cannot fail under it. The child reports the keys and the case asserts they are absent.
test("moved parent close persists an accepted old-tree write through process exit", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "review-drain-move-"));
	try {
		// Bun's own `timeout`, not the `timeout` binary: a runner that clears the environment has no PATH to find it.
		const child = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "review-drain-move-child.ts"), dir, "current.jsonl"],
			{ stdout: "pipe", stderr: "pipe", timeout: 20_000 },
		);
		const [code, out, err] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ code, err }).toEqual({ code: 0, err: "" });
		const state = JSON.parse(out);
		const witness = await Bun.file(path.join(dir, "witness")).exists();
		console.log(JSON.stringify({ ...state, witness }));
		expect({ ...state, witness }).toMatchObject({
			leaseKeys: [null, null, null],
			close: "resolved",
			beforeCommit: false,
			reports: [],
			witness: true,
		});
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 30_000);

for (const defer of [true, false]) {
	test(`later same-key rewrite survives an earlier delete with artifacts (deferred open = ${defer})`, async () => {
		const backend = new HeldBackend(() => false);
		const storage = new IndexedSessionStorage(backend);
		const parent = "/review-delete/parent.jsonl";
		const child = "/review-delete/parent/Worker.jsonl";
		const events: string[] = [];
		const remove = backend.remove.bind(backend);
		const write = backend.writeFull.bind(backend);
		backend.remove = async (paths, prefix) => {
			if (paths.includes(child)) events.push("delete");
			await remove(paths, prefix);
		};
		backend.writeFull = async (file, content) => {
			if (file === child && content.includes("later accepted write")) events.push("write");
			await write(file, content);
		};
		await storage.initialize();
		await storage.writeText(parent, transcript(id, "original parent"));
		await storage.writeText(child, transcript(workerId, "old worker line"));
		const owner = await SessionManager.open(parent, undefined, storage, {
			initialCwd: "/project",
			suppressBreadcrumb: true,
		});
		const opening = Promise.withResolvers<void>();
		if (defer) {
			backend.init = () => opening.promise;
			storage.openOnFirstUse();
		}
		const warn = vi.spyOn(logger, "warn");
		const errors = vi.spyOn(logger, "error");
		try {
			const deleting = storage.deleteSessionWithArtifacts(child);
			const writing = storage.writeText(child, transcript(workerId, "later accepted write"));
			opening.resolve();
			const results = (await Promise.allSettled([deleting, writing])).map(result => result.status);
			await owner.close();
			const evidence = {
				results,
				events,
				bytes: backend.files.get(child)?.includes("later accepted write") ?? false,
				reports: warn.mock.calls.length + errors.mock.calls.length,
			};
			console.log(JSON.stringify({ defer, ...evidence }));
			expect(evidence).toEqual({
				results: ["fulfilled", "fulfilled"],
				events: ["delete", "write"],
				bytes: true,
				reports: 0,
			});
		} finally {
			warn.mockRestore();
			errors.mockRestore();
		}
	});
}

test("a new child path queued during the final scan's error-reporting pass is durable at close", async () => {
	const parent = "/review-scan/parent.jsonl";
	const first = "/review-scan/parent/First.jsonl";
	const second = "/review-scan/parent/Second.jsonl";
	const backend = new HeldBackend("first held write");
	const secondEntered = Promise.withResolvers<void>();
	const secondRelease = Promise.withResolvers<void>();
	const originalWrite = backend.writeFull.bind(backend);
	backend.writeFull = async (file, content) => {
		if (file === second) {
			secondEntered.resolve();
			await secondRelease.promise;
		}
		await originalWrite(file, content);
	};
	// `_openWork` and `drainSessions` belong to a drain that scans a set of paths, which no shipped tree has. The
	// hook goes on the instance rather than in a subclass, so this probe compiles and runs on a tree that has
	// neither: there `hasScan` is false and the probe queues the second write itself, at the same point.
	const storage = new IndexedSessionStorage(backend);
	const hooks = storage as unknown as {
		_openWork?: (files: readonly string[]) => Promise<void>[];
		drainSessions?: (files: () => readonly string[]) => Promise<void>;
	};
	const observed = { sawWork: false, queued: false };
	const openWork = hooks._openWork?.bind(storage);
	if (openWork) {
		hooks._openWork = files => {
			const work = openWork(files);
			if (work.length > 0) observed.sawWork = true;
			if (work.length === 0 && observed.sawWork && !observed.queued) {
				observed.queued = true;
				queueMicrotask(() => storage.writeTextSync(second, "second held write\n"));
			}
			return work;
		};
	}
	await storage.initialize();
	await storage.writeText(parent, transcript(id, "parent"));
	const owner = await SessionManager.open(parent, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	const hasScan = typeof hooks.drainSessions === "function";
	storage.writeTextSync(first, "first held write\n");
	await backend.issued.promise;
	let resolved = false;
	const closing = owner.close().then(() => {
		resolved = true;
	});
	const warn = vi.spyOn(logger, "warn");
	try {
		if (hasScan) await until(() => observed.sawWork, "first path was in the scanner");
		else storage.writeTextSync(second, "second held write\n");
		backend.release();
		await secondEntered.promise;
		await nextTurn();
		const evidence = {
			resolved,
			first: backend.files.has(first),
			second: backend.files.has(second),
			reports: warn.mock.calls.length,
		};
		console.log(JSON.stringify({ hasScan, ...evidence }));
		expect(evidence).toEqual({ resolved: false, first: true, second: false, reports: 0 });
	} finally {
		backend.release();
		secondRelease.resolve();
		await closing;
		warn.mockRestore();
	}
	expect(backend.files.has(second)).toBe(true);
});
