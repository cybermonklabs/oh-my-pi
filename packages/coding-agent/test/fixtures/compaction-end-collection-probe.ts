/**
 * Child process for test/session/compaction-end-collection.test.ts. Writes a long session file: message entries with
 * large bodies, then an old compaction, which keeps the last entries, and a few turns after it. Custom entries of
 * filler data sit just before the kept entries. Opening the file turns every entry before the old compaction's
 * kept start cold. A real `AgentSession` (`createAgentSession` with a mock model) runs `session.compact()` on it.
 *
 * It reads the process's memory (`process.memoryUsage()`, which starts no collection) after two full collections
 * just before `compact()` (the live memory the compaction starts from), when the `manual_compaction_end` event is
 * delivered, about every 100 ms after `compact()` returns until a reading at 10 s or later, and after two full
 * collections at the end. Then it names the older bodies whose text is still reachable from a heap snapshot: every
 * older body starts with a mark and its entry index, and the snapshot names each string by its first 1,024
 * characters. Reading the filler data just before the snapshot pushes the older bodies out of the store's small cache
 * of records it read back; the count of records the store loads for those reads shows each read reached the store.
 * Marked strings the probe keeps itself show the snapshot still names strings that way. It prints one JSON line. The
 * parent runs it with HOME and PI_CODING_AGENT_DIR under a temp dir.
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
/** An older body's mark: the word, its entry index and the start of its random text, as a heap snapshot names it. */
const OLDER_BODY = /older-body-(\d+)-[0-9a-f]{16}/g;
/**
 * Custom entries of random filler data, no message body, before the entries the old compaction keeps. The store keeps
 * the last few records it read back for the next read (eight now); the probe reads these last, before the heap
 * snapshot, so the store keeps no older body and the snapshot finds only the bodies something else holds.
 */
const FILLERS = 64;
/** A custom type that goes cold like a message, which older builds stored and nothing here reads. */
const FILLER_TYPE = "system-prompt";
/** Marked strings the probe keeps itself through the snapshot, at indices past every entry's. */
const CONTROLS = 16;
const CONTROL_FROM = ENTRIES * 10;

/** Random text, as long as a body. */
function randomText(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(BODY_BYTES))).toString("hex");
}

/** The body of the message entry `index`; an older one, which the file's open turns cold, starts with its mark. */
function body(index: number): string {
	const text = randomText();
	const marked = index < ENTRIES - OLD_KEPT || index >= CONTROL_FROM;
	return marked ? `older-body-${index}-${text}`.slice(0, text.length) : text;
}

/** The entry indices of the marked bodies whose text a heap snapshot finds reachable. */
function reachableOlderBodies(): number[] {
	const { strings } = JSON.parse(Bun.generateHeapSnapshot("v8")) as { strings: string[] };
	const indices = new Set<number>();
	for (const text of strings) for (const match of text.matchAll(OLDER_BODY)) indices.add(Number(match[1]));
	return [...indices].sort((a, b) => a - b);
}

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
	const ids: string[] = [];
	for (let pair = 0; pair < ENTRIES / 2; pair++) {
		if (2 * pair === ENTRIES - OLD_KEPT) {
			for (let filler = 0; filler < FILLERS; filler++) {
				append({ type: "custom", customType: FILLER_TYPE, data: randomText() });
			}
		}
		ids.push(...turn(body(2 * pair), body(2 * pair + 1)));
	}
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
for (let round = 0; round < 2; round++) {
	await Bun.sleep(0);
	Bun.gc(true);
}
const before = memory();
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
for (;;) {
	const ms = Math.round(performance.now() - returned);
	samples.push({ ...memory(), ms });
	if (ms >= SAMPLE_FOR_MS) break;
	await Bun.sleep(Math.min(SAMPLE_EVERY_MS, SAMPLE_FOR_MS - ms));
}
for (let round = 0; round < 2; round++) {
	await Bun.sleep(0);
	Bun.gc(true);
}
const live = memory();
const controls = Array.from({ length: CONTROLS }, (_, offset) => body(CONTROL_FROM + offset));
const fillers = sessionManager
	.getEntries()
	.flatMap(entry => (entry.type === "custom" && entry.customType === FILLER_TYPE ? [entry] : []));
// Each filler read loads the filler's record from the store, so its cache then holds fillers only. The count starts
// after the entries are listed, so it holds the filler reads alone.
const loadsBefore = sessionManager.coldStoreStats().materializations;
for (const entry of fillers) void entry.data;
const fillerLoads = sessionManager.coldStoreStats().materializations - loadsBefore;
const reachable = reachableOlderBodies();
// The snapshot misses a few strings in thousands; it names most of the probe's own.
const controlsNamed = reachable.filter(index => index >= CONTROL_FROM).length;
const snapshotNamesBodies =
	controlsNamed * 2 > CONTROLS && controls.every(control => control.length === BODY_BYTES * 2);
const olderBodiesHeld = reachable.filter(index => index < CONTROL_FROM);

await session.dispose();
authStorage.close();

process.stdout.write(
	`${JSON.stringify({
		entries: ENTRIES,
		fillers: FILLERS,
		fillerLoads,
		fileBytes,
		coldEntries,
		before,
		atEnd,
		endToReturnMs: Math.round(returned - endedAt),
		samples,
		live,
		snapshotNamesBodies,
		controlsNamed,
		olderBodiesHeld: olderBodiesHeld.length,
		olderBodiesHeldFirst: olderBodiesHeld.slice(0, 8),
	})}\n`,
);
