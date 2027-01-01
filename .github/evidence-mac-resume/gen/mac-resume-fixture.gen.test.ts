/**
 * Writes the synthetic compacted session that the macOS resume check opens (.github/workflows/evidence-mac-resume.yml).
 * It runs as a bun test in packages/coding-agent/test/session/ of the tree of v18.18.6-sami.20261226-233647 (c0944ab1),
 * so the compaction carries the resume record that build's writer makes. That build's `omp --resume` reads such a
 * session from the compaction's cut on (SessionManager #loadTranscriptTail), and its interactive start then fails in
 * the to-do HUD sync with "Cannot walk a branch past the newest compaction's cut" (session-manager.ts:6051, the path
 * fence). Conditions (session-manager.ts #readTranscriptTail, findTailCut): the file is at least 1 MiB, so the first
 * 512 KiB suffix window fits in its second half; the newest compaction on the leaf's path carries a resume record
 * with its id set; its cut lies in that window.
 *
 * The recipe is longSession() of test/session/resume-whole-open.test.ts (commit 9d80f2e6, which fails on c0944ab1):
 * a to-do list and its dismissed HUD choice before the cut, then request and reply pairs of made-up padding to
 * 1.25 MiB, then a compaction that keeps the last 100 KiB. After it, one request and reply carry a marker that the
 * check looks for in the drawn terminal. Made-up text only.
 *
 * FIXTURE_OUT: where to copy the session file. FIXTURE_CWD: the working directory the header records (it must exist).
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createTodoHudStateData } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { assistant, recordsWithOffsets, user } from "./resume-tail-fixture";

const KiB = 1024;
const MiB = 1024 * KiB;
const PHASES: TodoPhase[] = [{ name: "Implementation", tasks: [{ content: "Dismissed fixture task", status: "pending" }] }];

it("writes the synthetic compacted session", async () => {
	const out = process.env.FIXTURE_OUT;
	const cwd = process.env.FIXTURE_CWD;
	if (!out || !cwd) throw new Error("FIXTURE_OUT and FIXTURE_CWD are required");
	expect(fs.statSync(cwd).isDirectory()).toBe(true);
	const sessionDir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP ?? "/tmp"), "mac-resume-sessions-"));
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd });

	const manager = SessionManager.create(cwd, sessionDir, new FileSessionStorage(), { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: PHASES });
	manager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, createTodoHudStateData(manager.getBranch(), PHASES, "dismissed"));
	const stat = new FileSessionStorage();
	const size = () => stat.statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < 1.25 * MiB; n++) {
		const at = size();
		const text = `pad${n} `.repeat(500);
		offsets.push({ id: manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")), at });
	}
	const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
	manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	manager.appendMessage(user("FIXTURE-TAIL-7F3A request after the compaction"));
	manager.appendMessage(assistant("FIXTURE-TAIL-7F3A reply after the compaction", "anthropic"));
	const entries = manager.getEntries().length;
	await manager.close();

	// The newest compaction carries its resume record, with its id set, and lies past half the file.
	const records = await recordsWithOffsets(file);
	const compaction = records.findLast(record => record.entry.type === "compaction");
	expect(compaction?.line).toContain('"resume":{');
	expect(compaction?.line).toContain('"ids":{');
	expect(compaction!.offset).toBeGreaterThan(size() / 2);
	expect(size()).toBeGreaterThan(MiB);

	fs.mkdirSync(path.dirname(out), { recursive: true });
	fs.copyFileSync(file, out);
	console.log(
		`FIXTURE file=${path.basename(file)} bytes=${size()} entries=${entries} compaction_offset=${compaction!.offset} kept=${kept.id}`,
	);
}, 300_000);
