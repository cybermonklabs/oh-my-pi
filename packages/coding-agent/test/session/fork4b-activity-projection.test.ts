import { expect, it } from "bun:test";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AgentActivityRow } from "@oh-my-pi/pi-tui/overlays/agent-activity";
import type { AgentHubRemoteTranscript } from "@oh-my-pi/pi-tui/overlays/agent-hub";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentActivityIndex } from "../../src/activity";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const AT = "2026-01-01T00:00:00.000Z";
const AGENT = "Worker";
const HELD = "held";
const VISIBLE = "visible";
const DISPUTED_BODY = "ACTIVITY-DISPUTED-BODY";
const DISPUTED_COMMAND = "ACTIVITY-DISPUTED-COMMAND";
const DISPUTED_PATCH = "ACTIVITY-DISPUTED-PATCH";
const SAFE_BODY = "Available response";
const SAFE_PATCH = "Available response updated";
const SAFE_LATER_PATCH = "Available response updated again";
const ACCEPTED = "Accepted replacement";
const PLACEHOLDER =
	"Entry held withheld: this session and the journal it left changed it in ways that cannot be merged safely. See /withheld.";
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

function jsonl(...entries: object[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

function turn(id: string, text: string, timestamp: number, command?: string) {
	return {
		type: "message",
		id,
		parentId: id === HELD ? null : HELD,
		timestamp: AT,
		message: {
			role: "assistant",
			timestamp: Date.parse(AT) + timestamp,
			content: [
				{ type: "text", text },
				...(command ? [{ type: "toolCall", id: "held-call", name: "bash", arguments: { command } }] : []),
			],
		},
	};
}

function patch(id: string, held: string, visible: string) {
	return {
		type: "custom",
		customType: "entry_patch",
		id,
		parentId: id === "mixed" ? "conflict" : "mixed",
		timestamp: AT,
		data: {
			patches: [
				{ entryId: HELD, message: { content: [{ type: "text", text: held }] } },
				{ entryId: VISIBLE, message: { content: [{ type: "text", text: visible }] } },
			],
		},
	};
}

function rows(activity: AgentActivityIndex) {
	return activity.query().map(({ entryId, kind, summary }) => ({ entryId, kind, summary }));
}

type ActivityRowSummary = Pick<AgentActivityRow, "kind" | "summary"> & { entryId: string };

const initialRows: ActivityRowSummary[] = [
	{ entryId: HELD, kind: "response", summary: DISPUTED_BODY },
	{ entryId: HELD, kind: "tool", summary: DISPUTED_COMMAND },
	{ entryId: VISIBLE, kind: "response", summary: SAFE_BODY },
];
const heldRow: ActivityRowSummary = { entryId: HELD, kind: "response", summary: PLACEHOLDER };

for (const { adapter, url } of BACKENDS) {
	it.skipIf(!url)(`revokes a displayed activity turn when its journal appends a conflict on ${adapter}`, async () => {
		using dir = TempDir.createSync("@omp-activity-projection-");
		await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
		const storage: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
		const file = (db?.dir ?? dir).join("activity-projection.jsonl");
		const header = {
			type: "session",
			id: "01a1f900-0000-7000-8000-0000000000a3",
			version: CURRENT_SESSION_VERSION,
			cwd: dir.path(),
			timestamp: AT,
		} satisfies FileEntry;
		const activity = new AgentActivityIndex({ storage });
		async function append(...entries: object[]) {
			const writer = storage.openWriter(file, { flags: "a" });
			for (const entry of entries) await writer.append(jsonl(entry));
			await writer.close();
			await storage.drain();
			await storage.refresh?.({ paths: [file] });
		}

		await storage.writeText(
			file,
			jsonl(header, turn(HELD, DISPUTED_BODY, 1_000, DISPUTED_COMMAND), turn(VISIBLE, SAFE_BODY, 2_000)),
		);
		await storage.drain();
		await storage.refresh?.({ paths: [file] });
		await activity.sync(AGENT, file);
		expect(rows(activity)).toEqual(initialRows);
		expect(activity.query({ search: "ACTIVITY-DISPUTED" })).toHaveLength(2);
		expect(activity.retainedToolMappings(AGENT)).toBe(1);

		await append(
			{
				type: "message",
				id: "padding",
				parentId: VISIBLE,
				timestamp: AT,
				message: { role: "user", timestamp: 2_100, content: "x".repeat(256 * 1024) },
			},
			{
				type: "custom",
				customType: "fork_conflict",
				id: "conflict",
				parentId: "padding",
				timestamp: AT,
				data: {
					conflictId: "fork-1",
					entryId: HELD,
					journal: { path: file, sessionId: header.id },
					linePosition: 1,
				},
			},
			patch("mixed", DISPUTED_PATCH, SAFE_PATCH),
		);
		await activity.sync(AGENT, file);
		expect(rows(activity)).toEqual([heldRow, { entryId: VISIBLE, kind: "response", summary: SAFE_PATCH }]);
		expect(activity.query({ search: "ACTIVITY-DISPUTED" })).toEqual([]);
		expect(activity.retainedToolMappings(AGENT)).toBe(0);

		// The next delta contains only patches. The journal still withholds the earlier turn.
		await append(patch("mixed-later", DISPUTED_PATCH, SAFE_LATER_PATCH));
		await activity.sync(AGENT, file);
		expect(rows(activity)).toEqual([heldRow, { entryId: VISIBLE, kind: "response", summary: SAFE_LATER_PATCH }]);

		await append({
			type: "custom",
			customType: "fork_conflict_resolved",
			id: "accepted",
			parentId: "mixed-later",
			timestamp: AT,
			data: {
				conflictId: "fork-1",
				entryId: HELD,
				choice: "replace",
				fields: { message: turn(HELD, ACCEPTED, 1_000).message },
			},
		});
		await activity.sync(AGENT, file);
		expect(rows(activity)).toEqual([
			{ entryId: HELD, kind: "response", summary: ACCEPTED },
			{ entryId: VISIBLE, kind: "response", summary: SAFE_LATER_PATCH },
		]);
		expect(activity.query({ search: "ACTIVITY-DISPUTED" })).toEqual([]);
	});
}

it("replays remote activity when a later page revokes an earlier turn and advances by the host's raw cursor", async () => {
	const original = jsonl(turn(HELD, DISPUTED_BODY, 1_000, DISPUTED_COMMAND), turn(VISIBLE, SAFE_BODY, 2_000));
	const originalEnd = Buffer.byteLength(original);
	const revision = '[["conflict"],[]]';
	const conflict = {
		type: "custom",
		customType: "fork_conflict",
		id: "conflict",
		parentId: VISIBLE,
		timestamp: AT,
		data: {
			conflictId: "fork-1",
			entryId: HELD,
			journal: { path: "/left.jsonl", sessionId: "left" },
			linePosition: 1,
		},
	};
	const end = originalEnd + Buffer.byteLength(jsonl(conflict, patch("mixed", DISPUTED_PATCH, SAFE_PATCH)));
	const projected = jsonl(
		{
			type: "custom_message",
			customType: "withheld_entry",
			id: HELD,
			parentId: null,
			timestamp: AT,
			content: PLACEHOLDER,
			display: true,
			attribution: "agent",
		},
		turn(VISIBLE, SAFE_BODY, 2_000),
	);
	const delta = jsonl(conflict, {
		...patch("mixed", DISPUTED_PATCH, SAFE_PATCH),
		data: {
			patches: [
				{ entryId: HELD, withheld: PLACEHOLDER },
				{ entryId: VISIBLE, message: { content: [{ type: "text", text: SAFE_PATCH }] } },
			],
		},
	});
	let appended = false;
	const activity = new AgentActivityIndex({
		remote: {
			async readTranscript(_agentId, fromByte): Promise<AgentHubRemoteTranscript> {
				if (fromByte === Number.MAX_SAFE_INTEGER) return { text: "", newSize: appended ? end : originalEnd };
				if (!appended && fromByte === 0) return { text: original, newSize: originalEnd };
				if (appended && fromByte === 0)
					return { text: projected, newSize: end, nextByte: originalEnd, projectionRevision: revision };
				if (appended && fromByte === originalEnd)
					return { text: delta, newSize: end, nextByte: end, projectionRevision: revision };
				return { text: "", newSize: appended ? end : originalEnd };
			},
		},
	});
	await activity.sync(AGENT);
	expect(rows(activity)).toEqual(initialRows);

	appended = true;
	await activity.sync(AGENT);
	expect(activity.query({ search: "ACTIVITY-DISPUTED" })).toEqual([]);
	expect(rows(activity)).toEqual([heldRow, { entryId: VISIBLE, kind: "response", summary: SAFE_PATCH }]);
});
