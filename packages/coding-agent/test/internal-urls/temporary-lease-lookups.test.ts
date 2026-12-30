/**
 * Lookups from callers without a session file, whose subagents' results sit in temporary leases that nothing in omp
 * removes. Two such callers, A and B, share one process and its agent registry, and each made a lease holding an agent
 * of the same name. A lookup from B, or from a subagent whose transcript is in B's lease, reads B's agent:
 *
 * - `history://<id>`, read and located, passes over A's registered ref for B's transcript of the same id;
 * - on a registry miss, B's lease is scanned before A's;
 * - a subagent in B's lease reads its siblings there, not A's;
 * - `agent://<id>` searches B's lease, and the registered dirs below it, before A's;
 * - an id that matches another caller's transcript only without regard to case reads the caller's own;
 * - a nested child's result stays readable after its parent is released;
 * - another caller's running agent of the same id does not make B's result superseded.
 *
 * A lease's transcripts are files in it under every configured store, and the caller's store does not change where
 * they are read. A caller with no lease of its own keeps the registry's answer.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createTemporaryLease, resetTemporaryLeasesForTests } from "@oh-my-pi/pi-coding-agent/task/temporary-leases";

let root: string;
let savedTmpdir: string | undefined;
const clients: SQL[] = [];

beforeEach(async () => {
	// Other files in the same run leave their leases and registered directories behind.
	resetTemporaryLeasesForTests();
	resetRegisteredArtifactDirsForTests();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "temporary-lease-lookups-"));
	savedTmpdir = process.env.TMPDIR;
	// Leases go to `os.tmpdir()`: a private root per test.
	process.env.TMPDIR = root;
});

afterEach(async () => {
	resetTemporaryLeasesForTests();
	resetRegisteredArtifactDirsForTests();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	for (const client of clients.splice(0)) await client.close();
	if (savedTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = savedTmpdir;
	await fs.rm(root, { recursive: true, force: true });
});

function transcript(id: string, line: string): string {
	return `${[
		JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp: "2026-12-30T00:00:00.000Z",
			cwd: "/tmp",
		}),
		JSON.stringify({
			type: "message",
			id: `m-${id}`,
			parentId: null,
			timestamp: "2026-12-30T00:00:01.000Z",
			message: { role: "user", content: line, timestamp: 1 },
		}),
	].join("\n")}\n`;
}

/** Where a subagent in a temporary lease writes its transcript under every configured store: a file in the lease. */
const leaseFiles = new FileSessionStorage();

/** A caller's own store (`ResolveContext.storage`). */
async function storageFor(backend: "file" | "sqlite"): Promise<SessionStorage> {
	if (backend === "file") return new FileSessionStorage();
	const client = new SQL(`sqlite://${path.join(root, "sessions.db")}`);
	clients.push(client);
	return SqlSessionStorage.create({ client });
}

async function settle(storage: SessionStorage): Promise<void> {
	if (storage instanceof SqlSessionStorage) await storage.drain();
}

function registerParked(id: string, sessionFile: string): void {
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: null, sessionFile, status: "parked" });
}

describe.each(["file", "sqlite"] as const)("history:// from a caller's temporary lease (%s caller store)", backend => {
	it("reads the caller's own transcript over another caller's registered agent of the same id", async () => {
		const storage = await storageFor(backend);
		const leaseA = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		await leaseFiles.writeText(path.join(leaseA, "Worker.jsonl"), transcript("a", "worker-of-A"));
		await leaseFiles.writeText(path.join(leaseB, "Worker.jsonl"), transcript("b", "worker-of-B"));
		registerParked("Worker", path.join(leaseA, "Worker.jsonl"));
		const router = InternalUrlRouter.instance();

		const read = await router.resolve("history://Worker", { sessionId: "B", storage });
		expect(read.content).toContain("worker-of-B");
		expect(read.sourcePath).toBe(path.join(leaseB, "Worker.jsonl"));
		expect(await router.locate("history://Worker", { sessionId: "B", storage })).toBe(
			path.join(leaseB, "Worker.jsonl"),
		);
		// Controls: A reads its registered agent, and a caller with no lease keeps the registry's answer.
		expect((await router.resolve("history://Worker", { sessionId: "A", storage })).content).toContain("worker-of-A");
		expect((await router.resolve("history://Worker", { sessionId: "C", storage })).content).toContain("worker-of-A");
		expect(await router.locate("history://Worker", { sessionId: "C", storage })).toBe(
			path.join(leaseA, "Worker.jsonl"),
		);
	});

	it("scans the caller's lease before another caller's on a registry miss", async () => {
		const storage = await storageFor(backend);
		const leaseA = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		await leaseFiles.writeText(path.join(leaseA, "Helper.jsonl"), transcript("a", "helper-of-A"));
		await leaseFiles.writeText(path.join(leaseB, "Helper.jsonl"), transcript("b", "helper-of-B"));
		const router = InternalUrlRouter.instance();

		expect((await router.resolve("history://Helper", { sessionId: "B", storage })).content).toContain("helper-of-B");
		expect(await router.locate("history://Helper", { sessionId: "B", storage })).toBe(
			path.join(leaseB, "Helper.jsonl"),
		);
		// Control: A, whose lease was made first, reads its own.
		expect((await router.resolve("history://Helper", { sessionId: "A", storage })).content).toContain("helper-of-A");
	});

	it("reads a sibling in the lease of a subagent's own transcript over another caller's registered agent", async () => {
		const storage = await storageFor(backend);
		const leaseA = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		await leaseFiles.writeText(path.join(leaseA, "Sibling.jsonl"), transcript("a", "sibling-of-A"));
		await leaseFiles.writeText(path.join(leaseB, "Sibling.jsonl"), transcript("b", "sibling-of-B"));
		const child = path.join(leaseB, "Worker.jsonl");
		await leaseFiles.writeText(child, transcript("w", "worker-of-B"));
		const nested = path.join(leaseB, "Worker", "Worker.Sub.jsonl");
		await leaseFiles.writeText(nested, transcript("s", "sub-of-B"));
		registerParked("Sibling", path.join(leaseA, "Sibling.jsonl"));
		const router = InternalUrlRouter.instance();

		for (const sessionFile of [child, nested]) {
			expect((await router.resolve("history://Sibling", { sessionFile, storage })).content).toContain(
				"sibling-of-B",
			);
			expect(await router.locate("history://Sibling", { sessionFile, storage })).toBe(
				path.join(leaseB, "Sibling.jsonl"),
			);
		}
	});

	it("reads the caller's own transcript for an id that matches another caller's lease transcript only without regard to case", async () => {
		// If this regresses, `history://WORKER` from B reads A's `worker`: the last match without regard to case.
		const storage = await storageFor(backend);
		const leaseA = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		const fileA = path.join(leaseA, "worker.jsonl");
		const fileB = path.join(leaseB, "Worker.jsonl");
		await leaseFiles.writeText(fileA, transcript("a", "worker-of-A"));
		await leaseFiles.writeText(fileB, transcript("b", "worker-of-B"));
		const router = InternalUrlRouter.instance();

		for (const url of ["history://Worker", "history://WORKER"]) {
			const read = await router.resolve(url, { sessionId: "B", storage });
			expect([url, read.sourcePath, read.content.includes("worker-of-B")]).toEqual([url, fileB, true]);
			expect([url, await router.locate(url, { sessionId: "B", storage })]).toEqual([url, fileB]);
		}
		// Control: A reads its own `worker` for the same URL.
		expect(await router.locate("history://WORKER", { sessionId: "A", storage })).toBe(fileA);
	});

	it("reads the caller's own tree's transcript for an id that matches another session's only without regard to case", async () => {
		// If this regresses, `history://WORKER` from session B reads session A's `worker`, whose tree a registered agent
		// of A lists after B's own: the last match without regard to case.
		const storage = await storageFor(backend);
		const sessionA = path.join(root, "sessions", "A.jsonl");
		const sessionB = path.join(root, "sessions", "B.jsonl");
		const fileA = path.join(root, "sessions", "A", "worker.jsonl");
		const fileB = path.join(root, "sessions", "B", "Worker.jsonl");
		await storage.writeText(sessionA, transcript("A", "session-A"));
		await storage.writeText(sessionB, transcript("B", "session-B"));
		await storage.writeText(fileA, transcript("a", "worker-of-A"));
		// Only a header: discovery of B's tree leaves it unregistered, so only the scan of the trees finds it.
		await storage.writeText(fileB, `${transcript("b", "worker-of-B").split("\n")[0]}\n`);
		await settle(storage);
		// A's root agent is registered, so A's tree is scanned; no agent of either matches `Worker` by id.
		registerParked("LeadOfA", sessionA);
		const router = InternalUrlRouter.instance();

		for (const url of ["history://Worker", "history://WORKER"]) {
			const read = await router.resolve(url, { sessionFile: sessionB, storage });
			expect([url, read.sourcePath, read.content.includes("worker-of-A")]).toEqual([url, fileB, false]);
			expect([url, await router.locate(url, { sessionFile: sessionB, storage })]).toEqual([url, fileB]);
		}
		// Control: A reads its own `worker` for the same URL.
		expect(await router.locate("history://WORKER", { sessionFile: sessionA, storage })).toBe(fileA);
	});
});

describe("agent:// from a caller's temporary lease", () => {
	it("searches the caller's lease and the registered dirs below it before another caller's", async () => {
		const leaseA = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		// A's agent registers first, so the registry lists its dir before B's.
		registerParked("Helper", path.join(leaseA, "Helper.jsonl"));
		registerParked("Lead", path.join(leaseB, "Lead.jsonl"));
		await Bun.write(path.join(leaseA, "Helper", "Nested.md"), "nested-of-A");
		await Bun.write(path.join(leaseB, "Lead", "Nested.md"), "nested-of-B");
		await Bun.write(path.join(leaseA, "Peer.md"), "peer-of-A");
		await Bun.write(path.join(leaseB, "Peer.md"), "peer-of-B");
		const router = InternalUrlRouter.instance();

		expect((await router.resolve("agent://Nested", { sessionId: "B" })).content).toContain("nested-of-B");
		expect((await router.resolve("agent://Peer", { sessionId: "B" })).content).toContain("peer-of-B");
		// A subagent whose transcript is in B's lease reads B's peer.
		const lead = { sessionFile: path.join(leaseB, "Lead.jsonl") };
		expect((await router.resolve("agent://Peer", lead)).content).toContain("peer-of-B");
		// Controls: A reads its own, and a caller with no lease keeps the registry's order.
		expect((await router.resolve("agent://Nested", { sessionId: "A" })).content).toContain("nested-of-A");
		expect((await router.resolve("agent://Nested", { sessionId: "C" })).content).toContain("nested-of-A");
	});

	it("reads a nested child's result in the caller's lease after its parent is released", async () => {
		// If this regresses, `agent://Worker.Child` is found only through `Worker`'s registered dir, and the result is
		// lost once `Worker` is released.
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		const file = path.join(leaseB, "Worker", "Worker.Child.md");
		await Bun.write(file, "nested-of-B");
		registerParked("Worker", path.join(leaseB, "Worker.jsonl"));
		const router = InternalUrlRouter.instance();
		const caller = { sessionId: "B" };
		expect(await router.locate("agent://Worker.Child", caller)).toBe(file);

		expect(await AgentLifecycleManager.global().release("Worker")).toBe(true);
		expect(AgentRegistry.global().get("Worker")).toBeUndefined();

		expect(await router.locate("agent://Worker.Child", caller)).toBe(file);
		expect((await router.resolve("agent://Worker.Child", caller)).content).toContain("nested-of-B");
	});

	it("does not call the caller's result superseded for another caller's running agent of the same id", async () => {
		// If this regresses, A's streaming `Worker` makes B's `agent://Worker` superseded, and B's locate returns null.
		const leaseA = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		const fileA = path.join(leaseA, "Worker.md");
		const fileB = path.join(leaseB, "Worker.md");
		await Bun.write(fileA, "worker-of-A");
		await Bun.write(fileB, "worker-of-B");
		AgentRegistry.global().register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			status: "running",
			session: { isStreaming: true } as never,
			sessionFile: path.join(leaseA, "Worker.jsonl"),
		});
		const router = InternalUrlRouter.instance();

		const read = await router.resolve("agent://Worker", { sessionId: "B" });
		expect([read.sourcePath, read.content.trim()]).toEqual([fileB, "worker-of-B"]);
		expect(read.notes?.filter(note => note.startsWith("Superseded:")) ?? []).toEqual([]);
		expect(await router.locate("agent://Worker", { sessionId: "B" })).toBe(fileB);
		// Control: for A, whose running agent owns the result, the result is superseded.
		expect(await router.locate("agent://Worker", { sessionId: "A" })).toBeNull();
		expect(
			(await router.resolve("agent://Worker", { sessionId: "A" })).notes?.some(note =>
				note.startsWith("Superseded:"),
			),
		).toBe(true);
	});

	it("answers a caller's own running agent with its progress, not another caller's result of the same id", async () => {
		// If this regresses, B's `agent://Worker`, while B's own `Worker` has not published, reads A's finished result.
		const leaseA = createTemporaryLease("omp-task", { ownerSessionId: "A" });
		const leaseB = createTemporaryLease("omp-task", { ownerSessionId: "B" });
		const fileA = path.join(leaseA, "Worker.md");
		await Bun.write(fileA, "worker-of-A");
		AgentRegistry.global().register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			status: "running",
			session: { isStreaming: true, messages: [] } as never,
			sessionFile: path.join(leaseB, "Worker.jsonl"),
		});
		const router = InternalUrlRouter.instance();

		const read = await router.resolve("agent://Worker", { sessionId: "B" });
		expect({
			source: read.sourcePath ?? null,
			progress: read.notes?.some(note => note.startsWith("No published output")) ?? false,
			located: await router.locate("agent://Worker", { sessionId: "B" }),
		}).toEqual({ source: null, progress: true, located: null });
		// Control: A, whose result it is and whose tree the running agent is not in, reads A's result.
		expect(await router.locate("agent://Worker", { sessionId: "A" })).toBe(fileA);
	});
});
