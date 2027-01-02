/**
 * agent:// reads and roster rescans in a large session tree.
 *
 * Each call such a read awaits waits for a turn of the event loop, and in a busy
 * process a turn lasts as long as the slowest task the loop runs. A rescan after
 * any one agent ended probed the tombstone of every transcript of the tree, and
 * an agent:// lookup or completion listed the directory of every registered
 * agent, one awaited listing after another: with thousands of agents one read
 * took 15 s with the loop blocked 20 ms a turn.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { requirePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { openLeaseDb, userTurn } from "../session/sql-session-lease-fixture";

function transcript(id: string): string {
	const timestamp = "2027-01-02T00:00:00.000Z";
	return `${[
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: "/tmp" },
		{ type: "message", id: "m1", parentId: null, timestamp, message: userTurn(`task of ${id}`) },
		{ type: "message", id: "m2", parentId: "m1", timestamp, message: createAssistantMessage("done") },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/**
 * Runs `call` while the event loop is busy, as in a process that runs many agents: each turn of the loop runs a task
 * that holds it `turnMs`. The task busy-waits on the clock and sets no timer; a call that waits for one turn per step
 * then takes at least `turnMs` a step, however fast the machine is.
 */
async function underBusyLoop<T>(turnMs: number, call: () => Promise<T>): Promise<{ value: T; ms: number }> {
	let done = false;
	const busy = () => {
		if (done) return;
		const end = performance.now() + turnMs;
		while (performance.now() < end) {}
		setImmediate(busy);
	};
	setImmediate(busy);
	const start = performance.now();
	try {
		const value = await call();
		return { value, ms: performance.now() - start };
	} finally {
		done = true;
	}
}

let tempDir: TempDir;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir = TempDir.createSync("@omp-stale-roster-reads-");
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
	tempDir.removeSync();
});

/** A root transcript on disk with Worker (output published), Lead with Lead.Helper (output published), and Other with Other.Child. */
function writeTree(root: string): string {
	const rootFile = path.join(root, "main.jsonl");
	const rootDir = rootFile.slice(0, -".jsonl".length);
	fs.mkdirSync(path.join(rootDir, "Lead"), { recursive: true });
	fs.mkdirSync(path.join(rootDir, "Other"), { recursive: true });
	fs.writeFileSync(rootFile, transcript("main"));
	fs.writeFileSync(path.join(rootDir, "Worker.jsonl"), transcript("worker"));
	fs.writeFileSync(path.join(rootDir, "Worker.md"), "worker output\n");
	fs.writeFileSync(path.join(rootDir, "Lead.jsonl"), transcript("lead"));
	fs.writeFileSync(path.join(rootDir, "Lead", "Lead.Helper.jsonl"), transcript("helper"));
	fs.writeFileSync(path.join(rootDir, "Lead", "Lead.Helper.md"), "helper output\n");
	fs.writeFileSync(path.join(rootDir, "Other.jsonl"), transcript("other"));
	fs.writeFileSync(path.join(rootDir, "Other", "Other.Child.jsonl"), transcript("other-child"));
	return rootFile;
}

/** Registers a parked agent for each of `count` directories that exist, as in a large session tree. */
function registerManyAgents(root: string, count: number): void {
	for (let index = 0; index < count; index++) {
		const dir = path.join(root, "many", `Agent${index}`);
		fs.mkdirSync(dir, { recursive: true });
		AgentRegistry.global().register({
			id: `Agent${index}`,
			displayName: `Agent${index}`,
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: `${dir}.jsonl`,
			status: "parked",
		});
	}
}

it("a rescan after one agent ends probes the tombstone of that agent's transcript alone", async () => {
	const root = tempDir.path();
	const rootFile = writeTree(root);
	const registry = AgentRegistry.global();
	await requirePersistedRoster(registry, rootFile);
	expect(registry.get("Other.Child")?.status).toBe("parked");
	// Worker ends: the registry drops its ref, which makes the roster stale.
	expect(registry.unregister("Worker")).toBe(true);
	const probed: string[] = [];
	const access = fsp.access;
	const record = ((target: fs.PathLike, mode?: number) => {
		probed.push(String(target));
		return access(target, mode);
	}) as typeof fsp.access;
	vi.spyOn(fs.promises, "access").mockImplementation(record);
	vi.spyOn(fsp, "access").mockImplementation(record);

	await requirePersistedRoster(registry, rootFile);

	expect(registry.get("Worker")?.status).toBe("parked");
	expect(probed.filter(target => target.endsWith(".tombstone"))).toEqual([
		path.join(root, "main", "Worker.jsonl.tombstone"),
	]);
});

it("a rescan of a stored root after one agent ends asks the store for that agent's tombstone alone", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const storage = await db.open();
	const rootFile = db.dir.join("sessions", "-project-", "main.jsonl");
	await storage.writeText(rootFile, transcript("main"));
	const ids = Array.from({ length: 20 }, (_, index) => `Worker${index}`);
	for (const id of ids) await storage.writeText(path.join(rootFile.slice(0, -6), `${id}.jsonl`), transcript(id));
	await storage.drain?.();
	const registry = AgentRegistry.global();
	await requirePersistedRoster(registry, rootFile, storage);
	expect(ids.every(id => registry.get(id)?.status === "parked")).toBe(true);
	expect(registry.unregister("Worker7")).toBe(true);
	const exists = vi.spyOn(storage, "exists");

	await requirePersistedRoster(registry, rootFile, storage);

	expect(registry.get("Worker7")?.status).toBe("parked");
	expect(exists.mock.calls.map(([key]) => String(key)).filter(key => key.endsWith(".tombstone"))).toEqual([
		`${path.join(path.resolve(rootFile.slice(0, -6)), "Worker7.jsonl")}.tombstone`,
	]);
});

it("a rescan of a stored root of many registered transcripts waits for few turns of a busy event loop", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const storage = await db.open();
	const rootFile = db.dir.join("sessions", "-project-", "main.jsonl");
	await storage.writeText(rootFile, transcript("main"));
	for (let index = 0; index < 2000; index++) {
		await storage.writeText(path.join(rootFile.slice(0, -6), `Worker${index}.jsonl`), transcript(`w${index}`));
	}
	await storage.drain?.();
	const registry = AgentRegistry.global();
	await requirePersistedRoster(registry, rootFile, storage);
	expect(registry.unregister("Worker7")).toBe(true);

	const { ms } = await underBusyLoop(5, () => requirePersistedRoster(registry, rootFile, storage));

	expect(registry.get("Worker7")?.status).toBe("parked");
	// A yield after every 16 transcripts waited for 125 turns here: 625 ms or more.
	expect(ms).toBeLessThan(300);
}, 60_000);

it("a rescan of a stored root of many small registered directories lets the event loop run", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const storage = await db.open();
	const rootFile = db.dir.join("sessions", "-project-", "main.jsonl");
	const rootDir = rootFile.slice(0, -6);
	await storage.writeText(rootFile, transcript("main"));
	// Three levels of ten: no directory holds 16 transcripts.
	for (let lead = 0; lead < 10; lead++) {
		const leadId = `Lead${lead}`;
		await storage.writeText(path.join(rootDir, `${leadId}.jsonl`), transcript(leadId));
		for (let helper = 0; helper < 10; helper++) {
			const helperId = `${leadId}.Helper${helper}`;
			await storage.writeText(path.join(rootDir, leadId, `${helperId}.jsonl`), transcript(helperId));
			for (let step = 0; step < 10; step++) {
				const stepId = `${helperId}.Step${step}`;
				await storage.writeText(path.join(rootDir, leadId, helperId, `${stepId}.jsonl`), transcript(stepId));
			}
		}
	}
	await storage.drain?.();
	const registry = AgentRegistry.global();
	await requirePersistedRoster(registry, rootFile, storage);
	expect(registry.get("Lead9.Helper9.Step9")?.status).toBe("parked");
	expect(registry.unregister("Lead0")).toBe(true);
	// Each reading of the clock moves it 1 ms, so on any machine the walk has held the loop its 16 ms within 16
	// transcripts. A yield after every 16 transcripts of one directory never came in directories of ten.
	let now = performance.now();
	vi.spyOn(performance, "now").mockImplementation(() => (now += 1));
	let rescanDone = false;
	let ranDuringRescan = false;
	setImmediate(() => {
		ranDuringRescan = !rescanDone;
	});

	await requirePersistedRoster(registry, rootFile, storage);
	rescanDone = true;

	expect(registry.get("Lead0")?.status).toBe("parked");
	expect(ranDuringRescan).toBe(true);
}, 60_000);

it("an agent:// lookup and completion list the agents' output directories in few turns of a busy event loop", async () => {
	const root = tempDir.path();
	const rootFile = writeTree(root);
	const registry = AgentRegistry.global();
	await requirePersistedRoster(registry, rootFile);
	registerManyAgents(root, 500);
	fs.writeFileSync(path.join(root, "many", "Agent499", "Agent499.Child.md"), "deep output\n");
	const handler = new AgentProtocolHandler();
	const context = { cwd: root, sessionFile: rootFile };

	const missing = await underBusyLoop(5, () =>
		handler.resolve(new URL("agent://NoSuchAgent") as never, context).then(
			() => "resolved",
			(error: Error) => error.message,
		),
	);
	const deep = await underBusyLoop(5, () => handler.resolve(new URL("agent://Agent499.Child") as never, context));
	const completion = await underBusyLoop(5, () => handler.complete());

	expect(missing.value).toStartWith("Not found: NoSuchAgent");
	expect(deep.value.content).toBe("deep output\n");
	expect(completion.value.map(entry => entry.value)).toEqual(["Agent499.Child", "Lead.Helper"]);
	// One awaited listing per directory waited for a turn each: 2,500 ms or more for each of the three.
	expect({ missing: missing.ms < 1250, deep: deep.ms < 1250, completion: completion.ms < 1250 }).toEqual({
		missing: true,
		deep: true,
		completion: true,
	});
});

it("an agent:// lookup stops listing at the first directory with the output", async () => {
	const root = tempDir.path();
	const rootFile = writeTree(root);
	await requirePersistedRoster(AgentRegistry.global(), rootFile);
	registerManyAgents(root, 200);
	// The output of an agent the registry no longer holds, in the root's own directory: the first one listed.
	fs.writeFileSync(path.join(root, "main", "Published.md"), "published output\n");
	const listed: string[] = [];
	const readdir = fsp.readdir;
	vi.spyOn(fsp, "readdir").mockImplementation(((target: fs.PathLike, options?: unknown) => {
		listed.push(String(target));
		return readdir(target, options as never);
	}) as unknown as typeof fsp.readdir);

	const output = await new AgentProtocolHandler().resolve(new URL("agent://Published") as never, {
		cwd: root,
		sessionFile: rootFile,
	});

	expect(output.content).toBe("published output\n");
	expect(listed[0]).toBe(path.join(root, "main"));
	// Listings run a bounded way ahead of the one read, and no more start once the output is found.
	expect(listed.length).toBeLessThan(100);
});
