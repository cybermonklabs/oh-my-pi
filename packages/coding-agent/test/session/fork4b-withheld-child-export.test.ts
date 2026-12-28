import { describe, expect, it } from "bun:test";
import { exportSessionToHtml, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const PARENT_ID = "01a1f100-0000-7000-8000-000000000a10";
const CHILD_ID = "01a1f100-0000-7000-8000-000000000a11";
const LEFT_ID = "01a1f100-0000-7000-8000-000000000a12";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const NOTE_ID = "f4b00001";
const OTHER_ID = "f4b00002";
const PARENT_TEXT = "parent keeps this question";
const UNRELATED = "unrelated child note stays visible";
const UNRELATED_PATCH = "unrelated amendment from the same patch record";
const INLINE = "synthetic disputed inline text O8J2";
const APPENDED = "synthetic disputed patch text U4N7";
const STALE = "synthetic disputed replacement C1E6";
const KEYED = "synthetic disputed opaque patch W6J4";
const NOTEBOOK = "ordinary extension notebook text";

function jsonl(records: readonly object[]): string {
	return records.map(record => `${JSON.stringify({ timestamp: TIMESTAMP, ...record })}\n`).join("");
}

function header(id: string, cwd: string) {
	return { type: "session", version: CURRENT_SESSION_VERSION, id, cwd };
}

function note(id: string, parentId: string | null, content: string) {
	return { type: "custom_message", id, parentId, customType: "child_note", content, display: true };
}

function conflict(id: string, parentId: string, conflictId: string, left: string) {
	return {
		type: "custom",
		id,
		parentId,
		customType: "fork_conflict",
		data: { conflictId, entryId: NOTE_ID, journal: { path: left, sessionId: LEFT_ID }, linePosition: 1 },
	};
}

const cases = [
	{ form: "inline child edit", literal: INLINE },
	{ form: "appended child entry_patch", literal: APPENDED },
	{ form: "stale child fork_conflict_resolved replacement", literal: STALE },
	{ form: "unknown child patch keyed by entry id", literal: KEYED },
] as const;

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`fork 4b withheld child export on ${adapter}`, () => {
		for (const { form, literal } of cases) {
			it(`withholds the ${form} inside decoded parent HTML`, async () => {
				using dir = TempDir.createSync("@omp-fork4b-child-export-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
				const storage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const parent = dir.join(`2026-12-25T00-00-00-000Z_${PARENT_ID}.jsonl`);
				const child = `${parent.slice(0, -".jsonl".length)}/Reviewer.jsonl`;
				const left = dir.join(`2026-12-25T00-00-00-000Z_${LEFT_ID}.jsonl`);
				const parentRecords = jsonl([
					header(PARENT_ID, dir.path()),
					{
						type: "message",
						id: "f4b00003",
						parentId: null,
						message: { role: "user", content: PARENT_TEXT, timestamp: 1 },
					},
				]);
				const childRecords: object[] = [
					header(CHILD_ID, dir.path()),
					note(NOTE_ID, null, form === "inline child edit" ? literal : "child note before its patch"),
					note(OTHER_ID, NOTE_ID, UNRELATED),
					conflict("f4b00004", OTHER_ID, "f4b-child-c1", left),
				];
				let payloadRecordId: string | undefined;
				if (form === "appended child entry_patch") {
					payloadRecordId = "f4b00005";
					childRecords.push({
						type: "custom",
						id: payloadRecordId,
						parentId: "f4b00004",
						customType: "entry_patch",
						data: {
							patches: [
								{ entryId: NOTE_ID, entry: { content: literal } },
								{ entryId: OTHER_ID, entry: { content: UNRELATED_PATCH } },
							],
						},
					});
				} else if (form === "stale child fork_conflict_resolved replacement") {
					payloadRecordId = "f4b00006";
					childRecords.push(
						{
							type: "custom",
							id: payloadRecordId,
							parentId: "f4b00004",
							customType: "fork_conflict_resolved",
							data: {
								conflictId: "f4b-child-c1",
								entryId: NOTE_ID,
								choice: "replace",
								fields: { content: literal },
							},
						},
						conflict("f4b00007", payloadRecordId, "f4b-child-c2", left),
					);
				} else if (form === "unknown child patch keyed by entry id") {
					payloadRecordId = "f4b00008";
					childRecords.push(
						{
							type: "custom",
							id: payloadRecordId,
							parentId: "f4b00004",
							customType: "extension_journal_update",
							data: { byEntry: { [NOTE_ID]: { content: literal } } },
						},
						{
							type: "custom",
							id: "f4b00009",
							parentId: payloadRecordId,
							customType: "experimental_context_notes",
							data: { text: NOTEBOOK },
						},
					);
				}
				const childText = jsonl(childRecords);
				const leftText = jsonl([header(LEFT_ID, dir.path()), note(NOTE_ID, null, "older writer's child note")]);
				await storage.writeText(left, leftText);
				await storage.writeText(parent, parentRecords);
				await storage.writeText(child, childText);
				await storage.drain();
				const readRaw = async (file: string) => (db ? (await db.row(file))?.content : Bun.file(file).text());
				expect(await readRaw(parent)).toBe(parentRecords);
				expect(await readRaw(left)).toBe(leftText);
				const raw = await readRaw(child);
				if (raw === undefined) throw new Error(`UNKNOWN: child journal was not read on ${adapter}`);
				expect(raw).toBe(childText);
				const rawPayload = parseSessionEntries(raw).find(
					record => record.type !== "session" && record.id === (payloadRecordId ?? NOTE_ID),
				);
				if (!rawPayload) throw new Error("UNKNOWN: the child journal has no disputed entry or record");
				expect(JSON.stringify(rawPayload)).toContain(literal);

				const manager = await SessionManager.open(parent, dir.path(), storage, { suppressBreadcrumb: true });
				try {
					await manager.loadHistory();
					const output = await exportSessionToHtml(manager, undefined, {
						outputPath: dir.join("export.html"),
						includeSubSessions: true,
					});
					const html = await Bun.file(output).text();
					const encoded = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
					if (!encoded) throw new Error("UNKNOWN: the HTML export has no encoded session data");
					const decoded = Buffer.from(encoded, "base64").toString("utf8");
					const data = JSON.parse(decoded) as SessionData;
					expect(data.header?.id).toBe(PARENT_ID);
					expect(JSON.stringify(data.entries)).toContain(PARENT_TEXT);
					const exportedChild = data.subSessions?.Reviewer;
					if (!exportedChild) throw new Error("UNKNOWN: decoded HTML has no Reviewer transcript");
					expect(exportedChild.header?.id).toBe(CHILD_ID);
					const publicNote = exportedChild.entries.find(entry => entry.id === OTHER_ID);
					if (!publicNote) throw new Error("UNKNOWN: decoded HTML has no unrelated child entry");
					expect(publicNote).toMatchObject({
						content: form === "appended child entry_patch" ? UNRELATED_PATCH : UNRELATED,
					});
					const withheld = exportedChild.entries.find(entry => entry.id === NOTE_ID);
					if (!withheld) throw new Error("UNKNOWN: decoded HTML has no placeholder for the disputed child entry");
					expect(JSON.stringify(withheld)).toMatch(/withheld/i);
					if (form === "unknown child patch keyed by entry id") expect(decoded).toContain(NOTEBOOK);
					expect(decoded).not.toContain(literal);
					if (payloadRecordId !== undefined) {
						const projected = exportedChild.entries.find(entry => entry.id === payloadRecordId);
						if (!projected) throw new Error("UNKNOWN: decoded HTML has no disputed child record");
						if (form !== "unknown child patch keyed by entry id") {
							expect(JSON.stringify(projected)).toContain(NOTE_ID);
						}
						expect(JSON.stringify(projected)).toMatch(/withheld/i);
						if (form === "appended child entry_patch") {
							expect(JSON.stringify(projected)).toContain(UNRELATED_PATCH);
						}
					}
					expect(await readRaw(child)).toBe(childText);
				} finally {
					await manager.close();
				}
			}, 60_000);
		}
	});
}
