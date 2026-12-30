/**
 * Every public read of the manager carries the projection (design 5.4): a withheld body is its placeholder in the
 * retention read's resident tail as in its messages, and after a replacement resolves the last open conflict the
 * obsolete `entry_patch` payload is narrowed in `getEntries()` and so in the HTML export, as a journal reader
 * narrows it.
 */
import { describe, expect, it } from "bun:test";
import { exportSessionToHtml, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { applyRecordsForReader } from "@oh-my-pi/pi-coding-agent/session/withheld";
import { TempDir } from "@oh-my-pi/pi-utils";

const SESSION = "01a1f900-0000-7000-8000-0000000000d1";
const LEFT = "01a1f900-0000-7000-8000-0000000000d2";
const ATTACHMENT = "synthetic disputed payload for the public reader row";
const VISIBLE = "unrelated visible prompt for the public reader row";
const REPLACEMENT = "synthetic replacement for the public reader row";

type Mode = "open" | "resolved" | "plain";

async function withJournal(
	mode: Mode,
	check: (manager: SessionManager, records: FileEntry[]) => Promise<void> | void,
): Promise<void> {
	using dir = TempDir.createSync("@omp-fork4b-r5-public-reads-");
	const storage = new FileSessionStorage();
	const file = dir.join("session.jsonl");
	const date = new Date();
	const timestamp = date.toISOString();
	const records: FileEntry[] = [
		{ type: "session", version: CURRENT_SESSION_VERSION, cwd: dir.path(), id: SESSION, timestamp },
		{
			type: "message",
			id: "retained",
			parentId: null,
			timestamp,
			message: { role: "user", content: ATTACHMENT, timestamp: date.getTime() },
		},
		{
			type: "message",
			id: "visible",
			parentId: "retained",
			timestamp,
			message: { role: "user", content: VISIBLE, timestamp: date.getTime() + 1 },
		},
	];
	if (mode === "resolved") {
		records.push({
			type: "custom",
			customType: "entry_patch",
			id: "older-patch",
			parentId: "visible",
			timestamp,
			data: { patches: [{ entryId: "retained", message: { content: ATTACHMENT } }] },
		});
	}
	if (mode !== "plain") {
		records.push({
			type: "custom",
			customType: "fork_conflict",
			id: "open-conflict",
			parentId: records.at(-1)!.id,
			timestamp,
			data: {
				conflictId: "conflict",
				entryId: "retained",
				journal: { path: dir.join("left.jsonl"), sessionId: LEFT },
				linePosition: 1,
			},
		});
	}
	if (mode === "resolved") {
		records.push({
			type: "custom",
			customType: "fork_conflict_resolved",
			id: "resolve-conflict",
			parentId: "open-conflict",
			timestamp,
			data: {
				conflictId: "conflict",
				entryId: "retained",
				choice: "replace",
				fields: { type: "custom_message", customType: "withheld_replacement", content: REPLACEMENT, display: true },
			},
		});
	}
	await storage.writeText(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
	expect(await storage.readText(file)).toContain(ATTACHMENT);
	const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
	try {
		await manager.loadHistory();
		await check(manager, records);
	} finally {
		await manager.close();
	}
}

describe("the retention read's resident tail", () => {
	it("control: keeps every entry of a journal with no decision", async () => {
		await withJournal("plain", async manager => {
			const result = await manager.readFullRetentionMessages();
			expect(JSON.stringify(result.residentTail)).toContain(VISIBLE);
			expect(JSON.stringify(result.residentTail)).toContain(ATTACHMENT);
		});
	});

	it("withholds a disputed body from the tail as from the messages", async () => {
		await withJournal("open", async manager => {
			expect(manager.isEntryWithheld("retained")).toBe(true);
			expect(JSON.stringify(manager.getEntry("retained"))).toContain("withheld_entry");
			const result = await manager.readFullRetentionMessages();
			expect(JSON.stringify(result.messages)).toContain(VISIBLE);
			expect(JSON.stringify(result.messages)).not.toContain(ATTACHMENT);
			expect(result.residentTail.some(entry => entry.id === "retained")).toBe(true);
			expect(JSON.stringify(result.residentTail)).toContain(VISIBLE);
			expect(JSON.stringify(result.residentTail)).not.toContain(ATTACHMENT);
		});
	});
});

describe("public entries after a replacement resolved the last open conflict", () => {
	it("narrow the earlier patch the replacement made obsolete, as a journal reader does", async () => {
		await withJournal("resolved", (manager, records) => {
			expect(manager.isEntryWithheld("retained")).toBe(false);
			expect(JSON.stringify(manager.getEntry("retained"))).toContain(REPLACEMENT);
			const readBack = JSON.stringify(applyRecordsForReader(structuredClone(records)));
			expect(readBack).toContain(REPLACEMENT);
			expect(readBack).not.toContain(ATTACHMENT);
			const view = JSON.stringify(manager.getEntries());
			expect(view).toContain(VISIBLE);
			expect(view).toContain(REPLACEMENT);
			expect(view).not.toContain(ATTACHMENT);
		});
	});

	for (const mode of ["plain", "resolved"] as const) {
		it(`export only the effective entries and record bodies to HTML (${mode})`, async () => {
			using output = TempDir.createSync("@omp-fork4b-r5-export-");
			await withJournal(mode, async manager => {
				const location = await exportSessionToHtml(manager, undefined, {
					outputPath: output.join("report.html"),
					includeSubSessions: false,
				});
				const html = await Bun.file(location).text();
				const encoded = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
				if (!encoded) throw new Error("UNKNOWN: the export holds no session payload");
				const data = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SessionData;
				expect(data.header?.id).toBe(SESSION);
				const exported = JSON.stringify(data.entries);
				expect(exported).toContain(VISIBLE);
				if (mode === "plain") {
					expect(exported).toContain(ATTACHMENT);
				} else {
					expect(exported).toContain(REPLACEMENT);
					expect(exported).not.toContain(ATTACHMENT);
				}
			});
		});
	}
});
