/**
 * A session read from its newest compaction's cut on (file storage), whose journal a writer that takes no lease then
 * changed: one older reply's usage rewritten in place (its line keeps its size), and a patch of an older note
 * appended. The patch names an entry this session does not hold, so the take-in before a request reads the older
 * entries first, which does not prove the older lines unchanged: no compaction keeps a resume record folded from
 * them, and the session's usage is the one a full read of the journal gives.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { toEntryPatchData } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	pathSince,
	recordsWithOffsets,
} from "./resume-tail-fixture";

describe("another writer's in-place change of a session read from its newest compaction on", () => {
	it("folds the usage again from the older entries the take-in read, not from a resume record", async () => {
		using dir = TempDir.createSync("@omp-foreign-rewrite-resume-");
		const undo = deterministic();
		const { file } = await generateEveryKindSession(dir.path());
		undo();
		const before = { ...SessionManager.transcriptLoads };
		const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		let full: SessionManager | undefined;
		try {
			const opened = pathSince(before);
			const records = await recordsWithOffsets(file);
			const newestCompaction = records.findLastIndex(record => record.entry.type === "compaction");
			// The partly read session holds its newest compaction, and that compaction's resume record.
			const held = manager.getEntry(records[newestCompaction]!.entry.id);
			const resumeRecordBefore = held?.type === "compaction" && held.resume !== undefined;
			const older = records.findIndex(
				(record, at) =>
					at < newestCompaction &&
					record.entry.type === "message" &&
					record.entry.message.role === "assistant" &&
					typeof record.entry.message.usage?.input === "number",
			);
			const note = records.find(
				(record, at) => at < newestCompaction && record.entry.type === "custom_message",
			)?.entry;
			if (older < 0 || !note) throw new Error("Expected an older assistant reply and an older note");
			const reply = records[older]!.entry;
			if (reply.type !== "message" || reply.message.role !== "assistant")
				throw new Error("Expected an assistant reply");
			// The same number of digits, so the line keeps its size.
			const input = reply.message.usage.input;
			const changedInput = input % 10 === 9 ? input - 1 : input + 1;
			const changedLine = JSON.stringify({
				...reply,
				message: { ...reply.message, usage: { ...reply.message.usage, input: changedInput } },
			});
			expect(Buffer.byteLength(changedLine)).toBe(Buffer.byteLength(records[older]!.line));
			const patch = JSON.stringify({
				type: "custom",
				customType: "entry_patch",
				data: toEntryPatchData([{ entryId: note.id, entry: { content: "older note patched elsewhere" } }]),
				id: "patch0001",
				parentId: records.at(-1)!.entry.id,
				timestamp: new Date().toISOString(),
			});
			const text = fs.readFileSync(file, "utf8");
			fs.writeFileSync(file, `${text.replace(records[older]!.line, changedLine)}${patch}\n`);
			full = await SessionManager.open(file, dir.path(), new FullReadStorage(), { suppressBreadcrumb: true });

			const tookIn = await manager.takeInForeignWrites();

			expect({
				opened,
				resumeRecordBefore,
				tookIn,
				historyLoaded: manager.isHistoryLoaded(),
				resumeRecords: manager.getEntries().filter(entry => entry.type === "compaction" && entry.resume).length,
				usage: manager.getUsageStatistics(),
			}).toEqual({
				opened: "partial",
				resumeRecordBefore: true,
				tookIn: true,
				historyLoaded: true,
				resumeRecords: 0,
				usage: full.getUsageStatistics(),
			});
		} finally {
			await full?.close();
			await manager.close();
		}
	}, 120_000);

	it("drops the resume record when the compaction and a reply before its cut were both rewritten", async () => {
		using dir = TempDir.createSync("@omp-foreign-rewrite-resume-");
		const undo = deterministic();
		const { file } = await generateEveryKindSession(dir.path());
		undo();
		const manager = await SessionManager.open(file, dir.path(), new FullReadStorage(), { suppressBreadcrumb: true });
		try {
			const records = await recordsWithOffsets(file);
			const compaction = records.findLast(record => record.entry.type === "compaction")?.entry;
			if (compaction?.type !== "compaction" || !compaction.resume) throw new Error("Expected a resume record");
			const cut = records.findIndex(record => record.entry.id === compaction.resume?.cutEntryId);
			expect(cut).toBeGreaterThan(0);
			const older = records
				.slice(0, cut)
				.find(record => record.entry.type === "message" && record.entry.message.role === "assistant");
			const reply = older?.entry;
			if (reply?.type !== "message" || reply.message.role !== "assistant")
				throw new Error("Expected an earlier reply");
			const editedReply = {
				...reply,
				message: { ...reply.message, usage: { ...reply.message.usage, input: reply.message.usage.input + 13 } },
			};
			const editedCompaction = { ...compaction, summary: `${compaction.summary} Rewritten summary.` };
			const rewrite = fs
				.readFileSync(file, "utf8")
				.trimEnd()
				.split("\n")
				.map(line => {
					const record = JSON.parse(line) as { id: string };
					if (record.id === reply.id) return JSON.stringify(editedReply);
					if (record.id === compaction.id) return JSON.stringify(editedCompaction);
					return line;
				});
			expect(rewrite.join("\n")).toContain(JSON.stringify(editedCompaction));
			fs.writeFileSync(file, `${rewrite.join("\n")}\n`);
			const fullFile = dir.join("fresh-fold.jsonl");
			const noResumes = rewrite.map(line => {
				const record = JSON.parse(line) as { type: string; resume?: unknown };
				if (record.type !== "compaction") return line;
				delete record.resume;
				return JSON.stringify(record);
			});
			await Bun.write(fullFile, `${noResumes.join("\n")}\n`);
			const full = await SessionManager.open(fullFile, dir.path(), new FullReadStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				expect(await manager.takeInForeignWrites()).toBe(true);
				// The take-in changed a reply the compaction covers: the compaction is invalid on every surface until it is
				// regenerated, so a read of it gets the invalidated placeholder, not the summary.
				expect(manager.getEntry(compaction.id)).toEqual({
					id: compaction.id,
					parentId: compaction.parentId,
					timestamp: compaction.timestamp,
					type: "custom",
					customType: "invalidated_compaction",
				});
				expect(manager.getUsageStatistics()).toEqual(full.getUsageStatistics());
				// The session's own next whole write stores the summary the take-in took, without the resume record, and
				// the record that invalidates the compaction.
				await manager.rewriteEntries();
				await manager.flush();
				const stored = fs
					.readFileSync(file, "utf8")
					.trimEnd()
					.split("\n")
					.map(
						line =>
							JSON.parse(line) as {
								id: string;
								customType?: string;
								data?: { compactionIds?: string[] };
								resume?: unknown;
							},
					);
				const rebuilt = stored.find(record => record.id === compaction.id);
				expect(rebuilt).toMatchObject({ type: "compaction", summary: editedCompaction.summary });
				expect(rebuilt?.resume).toBeUndefined();
				expect(
					stored.flatMap(record =>
						record.customType === "compaction_invalidated" ? (record.data?.compactionIds ?? []) : [],
					),
				).toContain(compaction.id);
			} finally {
				await full.close();
			}
		} finally {
			await manager.close();
		}
	}, 120_000);
});
