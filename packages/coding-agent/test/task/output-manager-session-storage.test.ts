/**
 * A resumed session's subagent transcripts (`<artifacts>/<Id>.jsonl`) live in
 * the session storage: files under `session.storage: file`, rows under
 * `session.storage: sql`, where the artifacts directory holds only tool
 * artifacts. The id allocator must reserve every id whose transcript the
 * storage holds; handing one out again makes the new subagent append into the
 * old subagent's transcript.
 */
import { SQL } from "bun";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const clients: SQL[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) await client.end();
});

const backends: Array<[string, () => Promise<SessionStorage>]> = [
	["file", async () => new FileSessionStorage()],
	[
		"sql",
		async () => {
			const client = new SQL("sqlite::memory:");
			clients.push(client);
			return SqlSessionStorage.create({ client });
		},
	],
];

describe("AgentOutputManager on resume", () => {
	it.each(backends)("never reuses an id whose transcript the %s storage holds", async (_name, open) => {
		using tmp = TempDir.createSync("@omp-output-manager-storage-");
		const storage = await open();
		const artifactsDir = tmp.join("session");
		await storage.writeText(path.join(artifactsDir, "Anna.jsonl"), '{"type":"session","id":"anna"}\n');
		// A result markdown is a local artifact in every mode.
		await Bun.write(path.join(artifactsDir, "Bob.md"), "prior result");

		const manager = new AgentOutputManager(() => artifactsDir, { sessionStorage: storage });

		expect(await manager.allocate("Anna")).toBe("Anna-2");
		expect(await manager.allocate("Bob")).toBe("Bob-2");
		expect(await manager.allocate("Carol")).toBe("Carol");
	});

	it("reads the store again for the next id after a read failed", async () => {
		using tmp = TempDir.createSync("@omp-output-manager-retry-");
		const client = new SQL("sqlite::memory:");
		clients.push(client);
		const storage = await SqlSessionStorage.create({ client });
		const artifactsDir = tmp.join("session");
		await storage.writeText(path.join(artifactsDir, "Anna.jsonl"), '{"type":"session","id":"anna"}\n');
		await storage.drain();
		const laterStorage = await SqlSessionStorage.create({ client });
		vi.spyOn(laterStorage, "refresh").mockRejectedValueOnce(new Error("connection lost"));
		const manager = new AgentOutputManager(() => artifactsDir, { sessionStorage: laterStorage });

		await expect(manager.allocate("Anna")).rejects.toThrow("connection lost");
		expect(await manager.allocate("Anna")).toBe("Anna-2");
	});
});
