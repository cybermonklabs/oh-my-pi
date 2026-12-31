/** External measurement probe for a complete-history rebuild after the store mask's regex rules change. */
/** Run prepare and measure in separate external processes so fixture construction is not in the measured peak RSS. */
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { generateSession, MiB, user } from "./resume-tail-fixture";

const [mode, root] = Bun.argv.slice(2);
if ((mode !== "prepare" && mode !== "measure") || !root) {
	throw new Error("Usage: bun test/session/resume-tail-store-mask-fallback-probe.ts prepare|measure DIRECTORY");
}
const directory = path.resolve(root);
const source = path.join(directory, "secrets.yml");
const metadata = path.join(directory, "fallback-probe.json");
const literal = "- type: plain\n  content: synthetic-unused-probe-secret-810364\n";
await Bun.write(source, mode === "prepare" ? literal : `${literal}- type: regex\n  content: '[0-9a-f]{64}'\n`);
await Settings.init({
	agentDir: directory,
	inMemory: true,
	overrides: { "secrets.maskSessionStore": true, "compaction.enabled": false, "retry.enabled": false },
});

if (mode === "prepare") {
	const fixture = await generateSession(directory, 50 * MiB, { every: 8 * MiB, lastBefore: 300 * 1024 });
	await Bun.write(metadata, JSON.stringify({ file: fixture.file }));
	console.log(
		JSON.stringify({
			phase: "prepared",
			file: fixture.file,
			bytes: new FileSessionStorage().statSync(fixture.file).size,
		}),
	);
} else {
	const stored: unknown = await Bun.file(metadata).json();
	if (typeof stored !== "object" || stored === null || !("file" in stored) || typeof stored.file !== "string") {
		throw new Error("The prepare process did not record its session file");
	}
	const manager = await SessionManager.open(stored.file, undefined, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.setStoreMasking({ enabled: () => true, agentDir: directory });
	// The probe measures a rebuild from the first entry, a span far past the default limit.
	manager.resumeRecordMaxSpanEntries = Number.POSITIVE_INFINITY;
	try {
		await manager.loadHistory();
		const kept = manager.appendMessage(user("kept for the measured fallback"));
		await manager.flush();
		const before = SessionManager.storeMaskRecordFallbacks["base-rule-changed"];
		const memoryBefore = process.memoryUsage();
		const peakBefore = process.resourceUsage().maxRSS;
		const start = performance.now();
		const id = manager.appendCompaction("measured complete-history rebuild", undefined, kept, 1000);
		const compactionMs = performance.now() - start;
		const entry = manager.getEntry(id);
		if (entry?.type !== "compaction" || !entry.resume) throw new Error("The fallback did not write its fresh record");
		if (SessionManager.storeMaskRecordFallbacks["base-rule-changed"] !== before + 1) {
			throw new Error("The measured compaction did not take exactly one base-rule fallback");
		}
		console.log(
			JSON.stringify({
				phase: "measured",
				compactionMs,
				rssBeforeBytes: memoryBefore.rss,
				rssAfterBytes: process.memoryUsage().rss,
				peakBeforeKiB: peakBefore,
				peakProcessRssKiB: process.resourceUsage().maxRSS,
				fallbacks: SessionManager.storeMaskRecordFallbacks["base-rule-changed"] - before,
				recordWritten: true,
			}),
		);
	} finally {
		await manager.close();
	}
}
