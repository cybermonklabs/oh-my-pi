import { expect, it } from "bun:test";
import * as path from "node:path";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import { countUserTurns } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** Turns before the cut: their cold entries outnumber the records a cold store keeps parsed. */
const OLDER_TURNS = 6;

/** `OLDER_TURNS` turns before the cut of a compaction, one turn it keeps, one after it. */
async function writeSession(dir: string): Promise<string> {
	const kept = `u${OLDER_TURNS + 1}`;
	const ids: string[] = [];
	for (let turn = 1; turn <= OLDER_TURNS; turn++) ids.push(`u${turn}`, `a${turn}`);
	ids.push(kept, "compaction", `a${OLDER_TURNS + 1}`, `u${OLDER_TURNS + 2}`, `a${OLDER_TURNS + 2}`);
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	const entries = ids.map((id, index) => {
		const base = { id, parentId: index === 0 ? null : ids[index - 1], timestamp: TIMESTAMP };
		if (id === "compaction") {
			return { type: "compaction", ...base, summary: BODY, firstKeptEntryId: kept, tokensBefore: 1000 };
		}
		const text = `${id} ${BODY}`;
		const message = id.startsWith("u") ? { role: "user", content: text, timestamp: 1 } : createAssistantMessage(text);
		return { type: "message", ...base, message };
	});
	const file = path.join(dir, "session.jsonl");
	await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
	return file;
}

it("counts a session's user turns without reading an older body back twice", async () => {
	using dir = TempDir.createSync("@omp-hindsight-cold-");
	const session = await SessionManager.open(await writeSession(dir.path()), undefined, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	expect(session.coldStoreStats().coldEntries).toBe(OLDER_TURNS * 2);
	expect(countUserTurns(session.getEntries())).toBe(OLDER_TURNS + 2);

	// Reading the older answers pushes the older questions out of the store's few parsed records.
	for (let turn = 1; turn <= OLDER_TURNS; turn++) expect(JSON.stringify(session.getEntry(`a${turn}`))).toContain(BODY);
	const read = session.coldStoreStats().materializations;
	expect(countUserTurns(session.getEntries())).toBe(OLDER_TURNS + 2);
	expect(session.coldStoreStats().materializations).toBe(read);

	const newest = session.getEntry(`u${OLDER_TURNS + 2}`);
	if (newest?.type !== "message" || newest.message.role !== "user") throw new Error("newest question missing");
	Object.assign(newest.message, { content: "..." });
	invalidateMessageCache(newest.message);
	expect(countUserTurns(session.getEntries())).toBe(OLDER_TURNS + 1);
	await session.close();
});
