/**
 * Child process for test/session/compaction-end-collection.test.ts. Writes a long session file: message entries with
 * large bodies, then an old compaction written without a resume record, which keeps the last entries, and a few turns
 * after it. Opening the file turns every entry before the old compaction's kept start cold. A real `AgentSession`
 * (`createAgentSession` with a mock model) runs `session.compact()` on it: with no record to start from, the new
 * compaction's resume record copies every entry of the file, reading the cold ones back from the store.
 *
 * It reads the process's memory (`process.memoryUsage()`, which starts no collection) when the
 * `manual_compaction_end` event is delivered, and every 100 ms for 10 s after `compact()` returns, and the live
 * memory after two full collections at the end. It prints one JSON line. The parent runs it with HOME and
 * PI_CODING_AGENT_DIR under a temp dir.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const [root] = process.argv.slice(2);
if (!root) throw new Error("usage: compaction-end-collection-probe.ts <root>");

/** Message entries before the old compaction. */
const ENTRIES = 8_000;
/** Random bytes behind each body, written as hex: far past what a cold entry keeps in memory. */
const BODY_BYTES = 8 * 1024;
/** Entries at the end of {@link ENTRIES} the old compaction keeps whole. */
const OLD_KEPT = 2;
const SAMPLE_EVERY_MS = 100;
const SAMPLE_FOR_MS = 10_000;

const usage = {
	input: 1_000,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1_010,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const mock = new MockModel({ handler: () => ({ content: ["Summary of the earlier turns."], usage }) });

/** Lists the mock first, so the compaction summarizes with it. */
class MockFirstModelRegistry extends ModelRegistry {
	override getAvailable(kind?: ModelKind | "all"): Model<Api>[] {
		return [mock, ...super.getAvailable(kind)];
	}
}

const cwd = path.join(root, "home", "work");
const sessionDir = path.join(root, "sessions");
const sessionFile = path.join(sessionDir, "long-session.jsonl");
await fs.mkdir(cwd, { recursive: true });
await fs.mkdir(sessionDir, { recursive: true });

/** Writes the session file; its size in bytes. */
async function writeSession(): Promise<number> {
	const sink = Bun.file(sessionFile).writer({ highWaterMark: 1 << 20 });
	let bytes = 0;
	const write = (line: unknown): void => {
		const text = `${JSON.stringify(line)}\n`;
		bytes += Buffer.byteLength(text, "utf8");
		sink.write(text);
	};
	const started = Date.parse("2026-12-01T00:00:00.000Z");
	write({ type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date(started).toISOString(), cwd });
	let parentId: string | null = null;
	let index = 0;
	const append = (fields: Record<string, unknown>): string => {
		const id = index.toString(16).padStart(8, "0");
		const at = started + index * 1_000;
		write({ ...fields, id, parentId, timestamp: new Date(at).toISOString() });
		parentId = id;
		index++;
		return id;
	};
	const turn = (request: string, answer: string): string[] => {
		const at = started + index * 1_000;
		return [
			append({ type: "message", message: { role: "user", content: request, timestamp: at } }),
			append({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: answer }],
					api: mock.api,
					provider: mock.provider,
					model: mock.id,
					usage,
					stopReason: "stop",
					timestamp: at + 1,
				},
			}),
		];
	};
	const body = (): string => Buffer.from(crypto.getRandomValues(new Uint8Array(BODY_BYTES))).toString("hex");
	const ids: string[] = [];
	for (let pair = 0; pair < ENTRIES / 2; pair++) ids.push(...turn(body(), body()));
	append({
		type: "compaction",
		summary: "An old summary.",
		firstKeptEntryId: ids[ids.length - OLD_KEPT],
		tokensBefore: 1_000_000,
	});
	for (let after = 0; after < 2; after++) turn(`a later request ${after}`, `a later answer ${after}`);
	await sink.end();
	return bytes;
}

interface Memory {
	heapUsed: number;
	external: number;
	rss: number;
}

function memory(): Memory {
	const { heapUsed, external, rss } = process.memoryUsage();
	return { heapUsed, external, rss };
}

const fileBytes = await writeSession();

registerMockApi("test/compaction-end-collection-probe");
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("mock", "test-key");
const settings = Settings.isolated({
	"compaction.enabled": false,
	"compaction.keepRecentTokens": 1,
	"compaction.autoContinue": false,
	"async.enabled": false,
	"retry.enabled": false,
	"todo.enabled": false,
	"todo.reminders": false,
	"advisor.enabled": false,
	"marketplace.autoUpdate": "off",
	modelRoles: { default: "mock/mock-model" },
});
const sessionManager = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
const { session } = await createAgentSession({
	cwd,
	authStorage,
	modelRegistry: new MockFirstModelRegistry(authStorage),
	model: mock,
	settings,
	sessionManager,
	toolNames: [],
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	rules: [],
	enableMCP: false,
	enableLsp: false,
});

const coldEntries = sessionManager.coldStoreStats().coldEntries;
let atEnd: Memory | undefined;
let endedAt = 0;
const unsubscribe = session.subscribe(event => {
	if (event.type !== "manual_compaction_end") return;
	atEnd = memory();
	endedAt = performance.now();
});
await session.compact();
const returned = performance.now();
unsubscribe();
const samples: (Memory & { ms: number })[] = [];
while (performance.now() - returned < SAMPLE_FOR_MS) {
	samples.push({ ...memory(), ms: Math.round(performance.now() - returned) });
	await Bun.sleep(SAMPLE_EVERY_MS);
}
for (let round = 0; round < 2; round++) {
	await Bun.sleep(0);
	Bun.gc(true);
}
const live = memory();
const compaction = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
const recorded = compaction !== undefined && Object.hasOwn(compaction, "resume");

await session.dispose();
authStorage.close();

process.stdout.write(
	`${JSON.stringify({
		entries: ENTRIES,
		fileBytes,
		coldEntries,
		recorded,
		atEnd,
		endToReturnMs: Math.round(returned - endedAt),
		samples,
		live,
	})}\n`,
);
