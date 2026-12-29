/**
 * The time a full open and a resumed open take on a 50 MB session, each reading the four spike reducers' answers: the
 * usage totals, the restorable turn and its abort record, the extension's branch times and the model context. The full
 * file holds no record, so its open folds every entry; the resumed file holds the entries from the record's cut on.
 * With `REDUCER_OPEN_REPORT` set to a path, the result is written there as JSON.
 */
import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	bindPreparedExtensions,
	importExtensionModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { interruptedTurnAbortOf, restorableTurnReducer } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { branchTimeReducer } from "./session-reducers-extension";

async function timedOpen(file: string, cwd: string) {
	const start = performance.now();
	const session = await SessionManager.open(file, cwd, new FileSessionStorage(), { suppressBreadcrumb: true });
	const restorable = session.readReducer(restorableTurnReducer);
	const answers = {
		usage: session.getUsageStatistics(),
		restorable: restorable.restorable,
		abort: interruptedTurnAbortOf(restorable),
		branchTime: [...session.readReducer(branchTimeReducer)],
		context: session.buildSessionContext(),
	};
	const ms = performance.now() - start;
	await session.close();
	const rss = process.memoryUsage.rss();
	if (rss > 1536 * 1024 * 1024) throw new Error(`Open measurement exceeded 1.5 GiB RSS: ${rss}`);
	return { ms, answers, rss };
}

it("reducer open measurement on a fifty megabyte transcript", async () => {
	using root = TempDir.createSync("@reducer-open-");
	const prepared = await importExtensionModule(`${import.meta.dir}/session-reducers-extension.ts`, root.path());
	expect(prepared.error).toBeNull();
	expect((await bindPreparedExtensions([prepared], root.path())).errors).toEqual([]);
	const session = SessionManager.inMemory(root.path());
	session.resumeRecordMaxSpanEntries = Number.POSITIVE_INFINITY;
	session.appendModelChange("anthropic/test-model");
	const start = Date.now();
	const text = "sample history text ".repeat(650);
	const reply = (content: string, timestamp: number): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text: content }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		stopReason: "stop",
		timestamp,
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	let payloadBytes = 0;
	let turn = 0;
	while (payloadBytes < 50 * 1024 * 1024) {
		const user = session.appendMessage({
			role: "user",
			content: `request ${turn} ${text}`,
			timestamp: start + turn * 2,
		});
		const assistant = session.appendMessage(reply(`answer ${turn} ${text}`, start + turn * 2 + 1));
		payloadBytes +=
			Buffer.byteLength(JSON.stringify(session.getEntry(user))) +
			Buffer.byteLength(JSON.stringify(session.getEntry(assistant))) +
			2;
		turn++;
	}
	for (let index = 0; index < 4; index++) {
		session.appendMessage({ role: "user", content: `small request ${index}`, timestamp: start + turn * 2 + index });
		session.appendMessage(reply(`small answer ${index}`, start + turn * 2 + index));
	}
	const keep = session.appendMessage({ role: "user", content: "current request", timestamp: start + turn * 2 + 10 });
	const id = session.appendCompaction("prior history summary", undefined, keep, 1_000_000);
	const compaction = session.getEntry(id) as CompactionEntry;
	expect(compaction.resume, "the measured resume has a record under the unchanged cap").toBeDefined();
	const record = compaction.resume!;
	const entries = session.getEntries();
	const cut = entries.findIndex(entry => entry.id === record.cutEntryId);
	const full = root.join("full.jsonl");
	const resumed = root.join("resumed.jsonl");
	const fullWriter = Bun.file(full).writer();
	const resumedWriter = Bun.file(resumed).writer();
	const header = `${JSON.stringify(session.getHeader())}\n`;
	fullWriter.write(header);
	resumedWriter.write(header);
	for (const [index, entry] of entries.entries()) {
		let plain: SessionEntry = entry;
		if (entry.type === "compaction") {
			const { resume: _resume, ...without } = entry;
			plain = without;
		}
		fullWriter.write(`${JSON.stringify(plain)}\n`);
		if (index >= cut) resumedWriter.write(`${JSON.stringify(entry)}\n`);
	}
	await fullWriter.end();
	await resumedWriter.end();
	await session.close();
	const fullBytes = Bun.file(full).size;
	const resumedBytes = Bun.file(resumed).size;
	Bun.gc(true);
	const warmFull = await timedOpen(full, root.path());
	Bun.gc(true);
	const warmResume = await timedOpen(resumed, root.path());
	expect(warmResume.answers).toEqual(warmFull.answers);
	const fullMs: number[] = [];
	const resumedMs: number[] = [];
	let peakRss = Math.max(warmFull.rss, warmResume.rss);
	for (let iteration = 0; iteration < 5; iteration++) {
		for (const mode of iteration % 2 === 0 ? ["full", "resumed"] : ["resumed", "full"]) {
			Bun.gc(true);
			const measured = await timedOpen(mode === "full" ? full : resumed, root.path());
			expect(measured.answers).toEqual(warmFull.answers);
			(mode === "full" ? fullMs : resumedMs).push(measured.ms);
			peakRss = Math.max(peakRss, measured.rss);
		}
	}
	const result = {
		fullBytes,
		resumedBytes,
		turns: turn + 5,
		recordBytes: Buffer.byteLength(JSON.stringify(record)),
		fullMs,
		resumedMs,
		peakRss,
		maxRssKiB: process.resourceUsage().maxRSS,
		method:
			"FileSessionStorage; warm filesystem cache; extension import excluded; SessionManager.open and four readers included; one warmup then five alternating measurements",
	};
	console.log(JSON.stringify(result));
	if (process.env.REDUCER_OPEN_REPORT)
		await Bun.write(process.env.REDUCER_OPEN_REPORT, JSON.stringify(result, null, 2));
}, 300_000);
