import { expect, it, spyOn } from "bun:test";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const STALE_BODY = "REWRITE_DISPUTED_BODY";
const STALE_PATCH = "REWRITE_DISPUTED_PATCH";
const VISIBLE = "REWRITE_VISIBLE_NEIGHBOR";
const ACCEPTED = "REWRITE_ACCEPTED_BODY";
const AT = "2026-01-01T00:00:00.000Z";

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	it.skipIf(!url)(`does not serve a discarded page after an equal-size folded rewrite on ${adapter}`, async () => {
		using dir = TempDir.createSync("@omp-reader-raced-page-");
		await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
		const storage: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
		const file = (db?.dir ?? dir).join("session.jsonl");
		const sessionId = "01a1f900-0000-7000-8000-0000000000a2";
		const header: FileEntry = {
			type: "session",
			id: sessionId,
			version: CURRENT_SESSION_VERSION,
			cwd: dir.path(),
			timestamp: AT,
		};
		const user = (id: string, parentId: string | null, content: string): FileEntry => ({
			type: "message",
			id,
			parentId,
			timestamp: AT,
			message: { role: "user", content, timestamp: 1 },
		});
		const record = (id: string, parentId: string, customType: string, data: unknown): FileEntry => ({
			type: "custom",
			id,
			parentId,
			timestamp: AT,
			customType,
			data,
		});
		const visible = user("visible", "held", VISIBLE);
		const conflict = record("conflict", "patch", "fork_conflict", {
			conflictId: "c1",
			entryId: "held",
			journal: { path: file, sessionId },
			linePosition: 1,
		});
		const before = [
			header,
			user("held", null, STALE_BODY),
			visible,
			record("patch", "visible", "entry_patch", {
				patches: [{ entryId: "held", message: { content: STALE_PATCH } }],
			}),
			conflict,
		]
			.map(entry => JSON.stringify(entry))
			.join("\n");
		const after = [
			header,
			user("held", null, ACCEPTED),
			visible,
			record("patch", "visible", "entry_patch", { patches: [] }),
			conflict,
			record("resolved", "conflict", "fork_conflict_resolved", {
				conflictId: "c1",
				entryId: "held",
				choice: "replace",
			}),
		]
			.map(entry => JSON.stringify(entry))
			.join("\n");
		const size = Math.max(Buffer.byteLength(before), Buffer.byteLength(after));
		async function write(text: string): Promise<void> {
			await storage.writeText(file, text + " ".repeat(size - Buffer.byteLength(text)));
			await storage.drain();
			await storage.refresh?.({ paths: [file] });
		}
		async function race(read: () => Promise<string>): Promise<string> {
			const readFrom = storage.readTextFrom?.bind(storage);
			if (!readFrom) throw new Error("UNKNOWN: could not instrument the bounded storage read");
			await write(before);
			let rewrote = false;
			const spy = spyOn(storage, "readTextFrom").mockImplementation(async (path, offset, maxBytes) => {
				const page = await readFrom(path, offset, maxBytes);
				if (path === file && !rewrote) {
					rewrote = true;
					expect(page.text).toContain(STALE_PATCH);
					await write(after);
					expect((await readFrom(path, 0)).size).toBe(page.size);
				}
				return page;
			});
			try {
				const returned = await read();
				expect(rewrote).toBe(true);
				return returned;
			} finally {
				spy.mockRestore();
			}
		}
		const { transcript } = createAgentHubRuntime({ storage, registry: new AgentRegistry() });
		if (!transcript?.readProjectedFrom) throw new Error("UNKNOWN: could not read an opaque Agent Hub page");
		const projected = transcript.readProjectedFrom;
		const views = [
			await race(async () => JSON.stringify((await projected(file, 0)).entriesFrom())),
			await race(() => transcript.readFrom(file, 0)),
			await race(async () => JSON.stringify(await readRpcSubagentTranscript(file, 0, storage))),
		];
		for (const view of views) expect(view).toContain(VISIBLE);
		expect(views.map(view => view.includes(STALE_BODY) || view.includes(STALE_PATCH))).toEqual([false, false, false]);
		for (const view of views) expect(view).toContain(ACCEPTED);
	});
}
