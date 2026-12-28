import { expect, it } from "bun:test";
import * as path from "node:path";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const TIMESTAMP = "2026-11-25T00:00:00.000Z";
const TASK = "Inspect the disputed roster task.";
const NEIGHBOR_TASK = "Inspect the neighboring task.";
const REPLACEMENT_TASK = "Inspect the accepted replacement task.";

function line(entry: object): string {
	return `${JSON.stringify(entry)}\n`;
}

async function checkRosterProjection(
	storage: SessionStorage,
	cwd: string,
	retainedRegistry?: AgentRegistry,
): Promise<void> {
	const root = path.join(cwd, "root.jsonl");
	const children = path.join(cwd, "root");
	const worker = path.join(children, "Worker.jsonl");
	const left = path.join(cwd, "left.jsonl");
	const leftId = crypto.randomUUID();
	const header = (id = crypto.randomUUID()) =>
		line({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: TIMESTAMP, cwd });
	const init = (task: string, systemPrompt: string) =>
		line({
			type: "session_init",
			id: "init",
			parentId: null,
			timestamp: TIMESTAMP,
			task,
			systemPrompt: [systemPrompt],
		});
	const scout = getBundledAgent("scout");
	const reviewer = getBundledAgent("reviewer");
	if (!scout || !reviewer) throw new Error("The scout and reviewer are required bundled agents for this fixture");
	// The decisions come after both the 64-record and 1 MiB metadata bounds.
	const turns = Array.from({ length: 65 }, (_, index) =>
		line({
			type: "message",
			id: `turn-${index}`,
			parentId: index === 0 ? "init" : `turn-${index - 1}`,
			timestamp: TIMESTAMP,
			message: { role: "user", content: "x".repeat(17 * 1024), timestamp: index },
		}),
	);
	storage.ensureDirSync(children);
	await storage.writeText(root, header());
	await storage.writeText(left, header(leftId) + init("Inspect the left journal's version.", scout.systemPrompt));
	await storage.writeText(worker, header() + init(TASK, scout.systemPrompt) + turns.join(""));
	await storage.writeText(
		path.join(children, "Neighbor.jsonl"),
		header() + init(NEIGHBOR_TASK, reviewer.systemPrompt),
	);
	let original: AgentRef | undefined;
	let originalGeneration: number | undefined;
	const roster = async () => {
		const registry = retainedRegistry ?? new AgentRegistry();
		await registerPersistedSubagents(registry, root, { storage, hydrateHistory: false });
		const ref = registry.get("Worker");
		expect(ref?.status).toBe("parked");
		expect(registry.get("Neighbor")?.activity).toBe(NEIGHBOR_TASK);
		if (retainedRegistry) {
			if (original === undefined) {
				original = ref;
				originalGeneration = ref?.generation;
				registry.setHistory("Worker", { directCost: 0.25 }, worker);
			}
			expect(ref).toBe(original);
			expect(ref?.generation).toBe(originalGeneration);
			expect(ref?.history?.directCost).toBe(0.25);
		}
		return {
			activity: ref?.activity,
			agent: ref?.history?.agent,
			modelRole: ref?.history?.modelRole,
			readOnly: ref?.history?.readOnly,
		};
	};
	const append = async (record: object) => {
		const writer = storage.openWriter(worker, { flags: "a" });
		try {
			await writer.append(line(record));
		} finally {
			await writer.close();
		}
		await storage.drain();
	};

	const available = await roster();
	expect(available).toMatchObject({ activity: TASK, agent: "scout", readOnly: true });
	expect(available.modelRole).toBeDefined();
	await append({
		type: "custom",
		customType: "fork_conflict",
		id: "conflict-record",
		parentId: "turn-64",
		timestamp: TIMESTAMP,
		data: {
			conflictId: "init-conflict",
			entryId: "init",
			journal: { path: left, sessionId: leftId },
			linePosition: 1,
		},
	});
	const withheld = await roster();
	expect(withheld.activity).toMatch(/Entry init withheld:.*\/withheld/);
	expect(withheld.activity).not.toContain(TASK);
	expect(withheld.agent).toBeUndefined();
	expect(withheld.modelRole).toBeUndefined();
	expect(withheld.readOnly).toBeUndefined();

	await append({
		type: "custom",
		customType: "fork_conflict_resolved",
		id: "resolution-record",
		parentId: "conflict-record",
		timestamp: TIMESTAMP,
		data: {
			conflictId: "init-conflict",
			entryId: "init",
			choice: "replace",
			fields: { task: REPLACEMENT_TASK, systemPrompt: [reviewer.systemPrompt] },
		},
	});
	expect(await roster()).toMatchObject({ activity: REPLACEMENT_TASK, agent: "reviewer" });
}

for (const mode of ["fresh registry", "same registry"] as const) {
	it(`projects a parked roster task after a late journal decision (file, ${mode})`, async () => {
		using dir = TempDir.createSync("@omp-fork4b-roster-");
		await checkRosterProjection(
			new FileSessionStorage(),
			dir.path(),
			mode === "same registry" ? new AgentRegistry() : undefined,
		);
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`projects a parked roster task after a late journal decision (${adapter}, ${mode})`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				await checkRosterProjection(
					await db.open(),
					db.dir.path(),
					mode === "same registry" ? new AgentRegistry() : undefined,
				);
			},
			30_000,
		);
	}
}
