/**
 * Which root owner (`AgentRef.rootOwner`) a roster scan records on the agents it restores. A scan carries its caller's
 * own owner only onto the caller's own transcript tree, and binds it onto this tree's records in place: it never
 * replaces a record (its adoption, warm reviver and any revival in flight stay), and never takes another session's
 * tree, as a scan that climbs from a nested transcript or falls back to the global `Main`'s file would.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";

function transcript(id: string): string {
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp: "2026-12-19T00:00:00.000Z",
		cwd: "/tmp",
	};
	const init = {
		type: "session_init",
		id: "si",
		parentId: null,
		timestamp: "2026-12-19T00:00:01.000Z",
		systemPrompt: "work",
		task: "work",
		tools: ["read"],
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(init)}\n`;
}

/** A root transcript `main.jsonl` and, under it, the transcripts `children` name. */
async function writeTree(dir: string, children: string[]): Promise<string> {
	const root = path.join(dir, "main.jsonl");
	await Bun.write(root, transcript("main"));
	for (const id of children) await Bun.write(path.join(dir, "main", `${id}.jsonl`), transcript(id));
	return root;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a roster scan that carries its caller's root owner", () => {
	it("binds it onto the parked agent an ownerless scan restored, keeping the same record and its adoption", async () => {
		using tempDir = TempDir.createSync("@omp-roster-owner-bind-");
		const root = await writeTree(tempDir.path(), ["Worker"]);
		const registry = new AgentRegistry();
		const lifecycle = new AgentLifecycleManager(registry);
		// An extension's rescan, or any caller without an owner, restores the worker first.
		await ensurePersistedRoster(registry, root);
		const restored = registry.get("Worker");
		if (!restored) throw new Error("Expected the ownerless scan to restore Worker");
		const generation = restored.generation;
		lifecycle.adopt("Worker", { idleTtlMs: 0 }, restored);

		// The session that owns this transcript scans it with its owner: the Agent Hub, a history read.
		await ensurePersistedRoster(registry, root, undefined, "owner-of-main");

		const after = registry.get("Worker");
		expect({
			sameRecord: after === restored,
			generation: after?.generation,
			owner: after?.rootOwner,
			adopted: lifecycle.has("Worker"),
		}).toEqual({ sameRecord: true, generation, owner: "owner-of-main", adopted: true });
	});

	it("lets a revival in flight complete when it binds the owner", async () => {
		using tempDir = TempDir.createSync("@omp-roster-owner-revive-");
		const root = await writeTree(tempDir.path(), ["Worker"]);
		const registry = new AgentRegistry();
		const lifecycle = new AgentLifecycleManager(registry);
		await ensurePersistedRoster(registry, root);
		const factoryGate = Promise.withResolvers<void>();
		const factoryEntered = Promise.withResolvers<void>();
		const revived = { dispose: async () => {} } as unknown as AgentSession;
		lifecycle.setPersistedSubagentReviverFactory(
			async () => {
				factoryEntered.resolve();
				await factoryGate.promise;
				return async () => revived;
			},
			() => 0,
		);
		const revival = lifecycle.ensureLive("Worker").then(
			() => "revived",
			(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
		);
		await factoryEntered.promise;

		await ensurePersistedRoster(registry, root, undefined, "owner-of-main");
		factoryGate.resolve();

		expect({ outcome: await revival, owner: registry.get("Worker")?.rootOwner }).toEqual({
			outcome: "revived",
			owner: "owner-of-main",
		});
	});

	it("never replaces the owner a record already holds", async () => {
		using tempDir = TempDir.createSync("@omp-roster-owner-kept-");
		const root = await writeTree(tempDir.path(), ["Worker"]);
		const registry = new AgentRegistry();
		await ensurePersistedRoster(registry, root, undefined, "first-owner");
		const restored = registry.get("Worker");

		await ensurePersistedRoster(registry, root, undefined, "second-owner");

		expect({ sameRecord: registry.get("Worker") === restored, owner: registry.get("Worker")?.rootOwner }).toEqual({
			sameRecord: true,
			owner: "first-owner",
		});
	});
});

describe("a roster scan that resolves to another session's transcript tree", () => {
	it("records no owner when its hint climbs from the caller's nested transcript to the root", async () => {
		// A private Main resumed on a transcript nested under the global Main's tree reads `history://Sibling`.
		using tempDir = TempDir.createSync("@omp-roster-owner-climb-");
		const root = await writeTree(tempDir.path(), ["Nested", "Sibling"]);
		const registry = new AgentRegistry();
		const nested = path.join(tempDir.path(), "main", "Nested.jsonl");

		const resolved = await ensurePersistedRoster(registry, nested, undefined, "owner-of-private-main");

		expect({ resolved, siblingOwner: registry.get("Sibling")?.rootOwner }).toEqual({
			resolved: root,
			siblingOwner: undefined,
		});
	});

	it("records no owner when it has no hint and falls back to the global Main's transcript", async () => {
		using tempDir = TempDir.createSync("@omp-roster-owner-fallback-");
		const root = await writeTree(tempDir.path(), ["Sibling"]);
		const registry = new AgentRegistry();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: null,
			sessionFile: root,
			status: "running",
			rootOwner: "owner-of-global-main",
		});

		const resolved = await ensurePersistedRoster(registry, undefined, undefined, "owner-of-private-main");

		expect({ resolved, siblingOwner: registry.get("Sibling")?.rootOwner }).toEqual({
			resolved: root,
			siblingOwner: undefined,
		});
	});

	it("records the caller's owner when the hint is the caller's own root transcript", async () => {
		// Control: the same tree, scanned by the session that owns it.
		using tempDir = TempDir.createSync("@omp-roster-owner-own-");
		const root = await writeTree(tempDir.path(), ["Sibling"]);
		const registry = new AgentRegistry();

		await ensurePersistedRoster(registry, root, undefined, "owner-of-global-main");

		expect(registry.get("Sibling")?.rootOwner).toBe("owner-of-global-main");
	});
});
