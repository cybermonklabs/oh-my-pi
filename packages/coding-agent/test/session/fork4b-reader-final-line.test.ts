import { expect, it } from "bun:test";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const DISPUTED = "FINALCONFLICTDISPUTEDBODY";
const VISIBLE = "FINALCONFLICTVISIBLEBODY";
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

for (const { adapter, url } of BACKENDS) {
	it.skipIf(!url)(`honors a valid final conflict without a trailing newline on ${adapter}`, async () => {
		using dir = TempDir.createSync("@omp-reader-final-line-");
		await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
		const storage: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
		const file = (db?.dir ?? dir).join("session.jsonl");
		const sessionId = "01a1f900-0000-7000-8000-0000000000a2";
		const records: FileEntry[] = [
			{ type: "session", id: sessionId, version: CURRENT_SESSION_VERSION, cwd: dir.path(), timestamp: TIMESTAMP },
			{
				type: "message",
				id: "held",
				parentId: null,
				timestamp: TIMESTAMP,
				message: { role: "user", content: DISPUTED, timestamp: 1 },
			},
			{
				type: "message",
				id: "visible",
				parentId: "held",
				timestamp: TIMESTAMP,
				message: { role: "user", content: VISIBLE, timestamp: 2 },
			},
			{
				type: "custom",
				id: "conflict",
				parentId: "visible",
				timestamp: TIMESTAMP,
				customType: "fork_conflict",
				data: { conflictId: "c1", entryId: "held", journal: { path: file, sessionId }, linePosition: 1 },
			},
		];
		await storage.writeText(file, records.map(entry => JSON.stringify(entry)).join("\n"));
		await storage.drain();
		await storage.refresh?.({ paths: [file] });
		const stored = await storage.readText(file);
		expect(stored.endsWith("\n")).toBe(false);
		expect(stored).toContain(DISPUTED);
		const full = JSON.stringify(await loadSessionMessagesReadOnly(file, storage));
		expect(full).not.toContain(DISPUTED);
		expect(full).toContain(VISIBLE);

		const { transcript } = createAgentHubRuntime({ storage, registry: new AgentRegistry() });
		if (!transcript?.readProjectedFrom) throw new Error("UNKNOWN: missing projected Agent Hub source");
		const hub = await transcript.readProjectedFrom(file, 0);
		const rpc = await readRpcSubagentTranscript(file, 0, storage);
		const views = {
			hubWindow: JSON.stringify(hub.entriesFrom()),
			hubText: await transcript.readFrom(file, 0),
			rpc: JSON.stringify(rpc),
		};
		for (const view of Object.values(views)) expect(view).toContain(VISIBLE);
		expect({
			hubWindow: views.hubWindow.includes(DISPUTED),
			hubText: views.hubText.includes(DISPUTED),
			rpc: views.rpc.includes(DISPUTED),
		}).toEqual({ hubWindow: false, hubText: false, rpc: false });
		for (const view of Object.values(views)) expect(view).toContain("withheld_entry");
		expect(rpc.nextByte).toBe(Buffer.byteLength(stored.slice(0, stored.lastIndexOf("\n") + 1), "utf8"));
	});
}
