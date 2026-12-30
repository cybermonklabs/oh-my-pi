import { expect, it } from "bun:test";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const DISPUTED = "AGENTHUBDISPUTEDBODY";
const DISPUTED_PATCH = "AGENTHUBDISPUTEDPATCH";
const VISIBLE = "AGENTHUBVISIBLEBODY";
const VISIBLE_PATCH = "AGENTHUBVISIBLEBODY patched";
const AT = "2026-01-01T00:00:00.000Z";
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

for (const { adapter, url } of BACKENDS) {
	it.skipIf(!url)(`keeps disputed bodies out of the Agent Hub window result on ${adapter}`, async () => {
		using dir = TempDir.createSync("@omp-hub-window-boundary-");
		await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
		const storage: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
		const file = (db?.dir ?? dir).join("reader-window-boundary.jsonl");
		const { transcript } = createAgentHubRuntime({ storage, registry: new AgentRegistry() });
		if (!transcript) throw new Error("UNKNOWN: missing Agent Hub transcript source");
		const header = {
			type: "session",
			id: "01a1f900-0000-7000-8000-0000000000a2",
			version: CURRENT_SESSION_VERSION,
			cwd: dir.path(),
			timestamp: AT,
		} satisfies FileEntry;
		const initial: FileEntry[] = [
			header,
			{
				type: "message",
				id: "held",
				parentId: null,
				timestamp: AT,
				message: { role: "user", content: DISPUTED, timestamp: 1 },
			},
			{
				type: "message",
				id: "visible",
				parentId: "held",
				timestamp: AT,
				message: { role: "user", content: VISIBLE, timestamp: 2 },
			},
		];
		const jsonl = (entries: readonly FileEntry[]) => entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
		async function write(entries: readonly FileEntry[]): Promise<void> {
			await storage.writeText(file, jsonl(entries));
			await storage.drain();
			await storage.refresh?.({ paths: [file] });
		}
		await write(initial);
		expect(await transcript.readFrom(file, 0)).toContain(DISPUTED);
		const throughConflict: FileEntry[] = [
			...initial,
			{
				type: "custom",
				id: "conflict",
				parentId: "visible",
				timestamp: AT,
				customType: "fork_conflict",
				data: {
					conflictId: "conflict-1",
					entryId: "held",
					journal: { path: file, sessionId: header.id },
					linePosition: 1,
				},
			},
		];
		await write([
			...throughConflict,
			{
				type: "custom",
				id: "patch",
				parentId: "conflict",
				timestamp: AT,
				customType: "entry_patch",
				data: {
					patches: [
						{ entryId: "held", message: { content: DISPUTED_PATCH } },
						{ entryId: "visible", message: { content: VISIBLE_PATCH } },
					],
				},
			},
		]);
		const afterTitle = Buffer.byteLength(`${JSON.stringify(header)}\n`, "utf8");
		for (const offset of [0, afterTitle]) {
			const result = await (transcript.readProjectedFrom?.(file, offset) ?? transcript.readFrom(file, offset));
			const exposed = JSON.stringify(result);
			expect(exposed.includes(DISPUTED) || exposed.includes(DISPUTED_PATCH)).toBe(false);
			if (typeof result === "string") throw new Error("UNKNOWN: did not read a projected Agent Hub window");
			const entries = JSON.stringify(result.entriesFrom());
			expect(entries).toContain(VISIBLE_PATCH);
			expect(entries).toContain("withheld_entry");
			expect(entries).not.toContain(DISPUTED);
			expect(entries).not.toContain(DISPUTED_PATCH);
			if (offset === 0) {
				const suffix = JSON.stringify(result.entriesFrom(Buffer.byteLength(jsonl(throughConflict), "utf8")));
				expect(suffix).toContain(VISIBLE_PATCH);
				expect(suffix).not.toContain(DISPUTED_PATCH);
			}
		}
	});
}
