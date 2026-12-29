import { afterAll, afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	memoryTranscriptReducer,
	MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE,
	readMemoryTranscript,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	cutParts,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	persistRetainPending,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { SessionStoreMask } from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { cfgSecretsMaskSessionStore } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { systemPromptDigest } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { SessionStorageChunk } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	toToolResultPruneData,
} from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { RESUME_RECORD_MAX_BYTES, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type {
	CompactionEntry,
	FileEntry,
	ResumeLeftOut,
	ResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { maskSessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entry-mask";
import { SessionManager, WRITE_CONFLICT_READ } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { persistedEntryText } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import {
	decodeReducerState,
	encodeReducerState,
	registerSessionReducer,
	type SessionReducer,
	sessionReducerIdentities,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptRecordsReducer, readStoredPrompt } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgProvidersCacheRetention } from "@oh-my-pi/pi-coding-agent/session/settings";
import { storedPromptOfEntry } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import { answer, withoutCacheControl } from "../helpers/anthropic-gateway";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { isRecord, logger, stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";
import { plainYml, YML_MARKER } from "../helpers/masker-sources";
import {
	installMemoryTranscript,
	MEMORY_STORES,
	type MemoryStoreKind,
	memoryWindowStore,
} from "../helpers/memory-window-store";
import {
	assistant,
	deterministic,
	declareResumeExtensions,
	FullReadStorage,
	openAgentSession,
	openFullReference,
	REOPEN_IDS,
	rewriteCompaction,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { PLUGIN_REDUCERS } from "./resume-replay/plugin-size-fixture";

const SECRET = "synthetic-store-mask-stable-394721";
const JOINED = "synthetic-store-mask-later-583902";
const QUOTED = 'synthetic-"quoted"-answer-491723';
const ROTATED = "synthetic-unused-rotated-value-897013";
const GLOBAL_YML_MARKER = "[REDACTED:secrets.yml:global#1]";
const EQUAL_LENGTH_SECRET = "synthetic-equal-len-value-31chr";
const HEX_RULE = "- type: regex\n  content: '[0-9a-f]{16,}'\n";
const REGEX_RULES = `${HEX_RULE}- type: regex\n  content: '[A-Za-z0-9+/]{48,}={0,2}'\n`;
const pluginPathsProvided = Boolean(process.env.OMP_TEST_RESUME_EXTENSIONS?.trim());
const requirePluginReducers = process.env.OMP_TEST_STORE_MASK_REQUIRE_PLUGIN_REDUCERS === "1";
const initialOmissions = { ...SessionManager.storeMaskRecordOmissions };
const initialFallbacks = { ...SessionManager.storeMaskRecordFallbacks };
const initialRetainedEpochs = SessionManager.storeMaskEpochRetainedLines;
const initialPatchChecks = { ...SessionManager.storeMaskPatchChecks };
const initialRewriteKept = SessionManager.storeMaskRewriteKeptRecords;
const PADDING = "test.store-mask.padding";
const CARRIED = "test.store-mask.carried";
const cleanup: Array<() => void | Promise<void>> = [];
const generated = {
	stableSessions: 0,
	stableOmissions: 0,
	persistentOmissionSessions: 0,
	persistentOmissions: 0,
	baseStateOmissions: 0,
};
const requireAllStores = process.env.OMP_TEST_MEMORY_REQUIRE_ALL_STORES === "1";
registerCarryRule(PADDING, "none");

/** Holds an entry's text in its state, as a prune can blank an entry that a state has folded. */
const newestResultReducer: SessionReducer<{ text: string }, string> = {
	id: "test.store-mask.newest-result",
	version: 1,
	scope: "path",
	retains: "the text of the newest tool result",
	init: () => ({ text: "" }),
	step(state, entry) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") return;
		const block = entry.message.content[0];
		if (block?.type === "text") state.text = block.text;
	},
	read: state => state.text,
	validate: (state): state is { text: string } => isRecord(state) && typeof state.text === "string",
};
registerSessionReducer(newestResultReducer);

// Each reported count comes from an exercised generated session, not a predicted pass rate.
afterAll(() => {
	console.log(
		`STORE_MASK_RECORD_ADMISSION ${JSON.stringify({
			...generated,
			byReason: Object.fromEntries(
				Object.entries(SessionManager.storeMaskRecordOmissions).map(([reason, count]) => [
					reason,
					count - (initialOmissions[reason as keyof typeof initialOmissions] ?? 0),
				]),
			),
			fallbacks: Object.fromEntries(
				Object.entries(SessionManager.storeMaskRecordFallbacks).map(([reason, count]) => [
					reason,
					count - (initialFallbacks[reason as keyof typeof initialFallbacks] ?? 0),
				]),
			),
			retainedOlderEpochLines: SessionManager.storeMaskEpochRetainedLines - initialRetainedEpochs,
			patchTimeTests: SessionManager.storeMaskPatchChecks.tests - initialPatchChecks.tests,
			patchTimeMilliseconds: SessionManager.storeMaskPatchChecks.milliseconds - initialPatchChecks.milliseconds,
			rewrites: {
				kept: SessionManager.storeMaskRewriteKeptRecords - initialRewriteKept,
				dropped: SessionManager.storeMaskRecordOmissions["rewrite-epoch"] - initialOmissions["rewrite-epoch"],
			},
		})}`,
	);
	expect(generated.stableOmissions).toBe(0);
});
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
	vi.restoreAllMocks();
	resetSettingsForTest();
	setSystemTime();
});

function directory(): TempDir {
	const dir = TempDir.createSync("@omp-store-mask-resume-");
	cleanup.push(() => dir.remove());
	return dir;
}

async function settings(dir: TempDir, secret = SECRET): Promise<Settings> {
	setSystemTime(new Date(Date.UTC(2026, 10, 1)));
	await Bun.write(dir.join("secrets.yml"), plainYml(secret));
	resetSettingsForTest();
	await Settings.init({
		agentDir: dir.path(),
		inMemory: true,
		overrides: {
			"secrets.maskSessionStore": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"hindsight.recallContextTurns": 3,
			"mnemopi.recallContextTurns": 3,
		},
	});
	return Settings.instance;
}

function bind(manager: SessionManager, dir: TempDir, configuration: Settings): void {
	manager.setStoreMasking({ enabled: () => cfgSecretsMaskSessionStore.get(configuration), agentDir: dir.path() });
}

async function refreshMaskSources(dir: TempDir, content: string): Promise<void> {
	await Bun.write(dir.join("secrets.yml"), content);
	// The real process masker refreshes no more than once a minute and never twice in a synchronous run.
	await Promise.resolve();
	setSystemTime(new Date(Date.now() + 60_001));
}

async function joinMask(dir: TempDir, value = JOINED): Promise<void> {
	await refreshMaskSources(dir, `${plainYml(SECRET)}\n${plainYml(value)}\n`);
}

/** The path of a secret file as a pod mounts one: a `_FILE` variable names it, and its value changes in place. */
function tokenFile(dir: TempDir): string {
	const file = dir.join("pod-token");
	process.env.STORE_MASK_TEST_TOKEN_FILE = file;
	cleanup.push(() => {
		delete process.env.STORE_MASK_TEST_TOKEN_FILE;
	});
	fs.writeFileSync(file, token(0));
	return file;
}

function token(change: number): string {
	return `synthetic-pod-token-${change}-7f3a90`;
}

/** Give the file at `file` its value number `change`, 48 minutes of session time after the one before. */
async function changeToken(file: string, change: number): Promise<void> {
	fs.writeFileSync(file, token(change));
	await Promise.resolve();
	setSystemTime(new Date(Date.now() + 48 * 60_000));
}

function appendResult(manager: SessionManager, name: string, text: string): string {
	return manager.appendMessage({
		role: "toolResult",
		toolCallId: name,
		toolName: "read",
		content: [{ type: "text", text }],
		details: { note: `${name} read with ${SECRET}` },
		isError: false,
		timestamp: Date.now(),
	});
}

/** Blank the tool result `id` as a per-turn prune pass does: in place, with a record of it appended. */
function prune(manager: SessionManager, id: string): void {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Expected a tool result");
	const prunedAt = Date.now();
	blankToolResult(entry.message, "pruned", prunedAt);
	manager.appendCustomEntry(
		TOOL_RESULT_PRUNE_CUSTOM_TYPE,
		toToolResultPruneData([{ entryId: id, notice: "pruned", prunedAt }]),
	);
}

/** Elide the tool result `id` as a shake pass does: in place first, then by a patch. */
async function elide(manager: SessionManager, id: string): Promise<void> {
	const content = [{ type: "text" as const, text: "elided" }];
	manager.updateEntryBody(id, entry => {
		if (entry.type !== "message" || entry.message.role !== "toolResult") throw new Error("Expected a tool result");
		entry.message.content = content;
	});
	await manager.patchEntries([{ entryId: id, message: { content } }]);
}

function omissions(): number {
	return Object.values(SessionManager.storeMaskRecordOmissions).reduce((sum, value) => sum + value, 0);
}

function rows(text: string): FileEntry[] {
	return text.split("\n").flatMap(line => {
		try {
			const entry = JSON.parse(line) as FileEntry;
			return entry.type === "session" || typeof entry.id === "string" ? [entry] : [];
		} catch {
			return [];
		}
	});
}

function record(text: string, id: string): CompactionEntry {
	const entry = rows(text).find(entry => entry.id === id);
	if (entry?.type !== "compaction") throw new Error("Expected the persisted compaction");
	return entry;
}

/** The name of the first phase of the newest to-do edit `text` holds, as stored. */
function storedTodoName(text: string): string | undefined {
	for (const entry of rows(text).reverse()) {
		if (entry.type !== "custom" || entry.customType !== "user_todo_edit") continue;
		const data = entry.data;
		const phase = isRecord(data) && Array.isArray(data.phases) ? data.phases[0] : undefined;
		return isRecord(phase) && typeof phase.name === "string" ? phase.name : undefined;
	}
	return undefined;
}

function noRaw(value: unknown, secrets: readonly string[] = [SECRET, JOINED]): void {
	const text = JSON.stringify(value);
	for (const secret of secrets) expect(text).not.toContain(secret);
}

/** `entry` without its compaction's resume record: what a line holds besides the record. */
function withoutResume(entry: FileEntry | undefined): unknown {
	if (entry?.type !== "compaction") return entry;
	const { resume: _resume, ...rest } = entry;
	return rest;
}

function noRawRecords(text: string, secrets: readonly string[] = [SECRET, JOINED]): void {
	for (const entry of rows(text)) {
		if (entry.type !== "compaction" || !entry.resume) continue;
		noRaw(entry.resume, secrets);
		for (const id of Object.keys(entry.resume.reducers.states)) {
			// Inspect decoded states, not just the compressed/base64 wire values.
			const state = decodeReducerState(entry.resume.reducers, id);
			noRaw(state, secrets);
		}
	}
}

function logs() {
	return (["warn", "info", "debug", "error"] as const).map(level =>
		vi.spyOn(logger, level).mockImplementation(() => {}),
	);
}

async function answers(manager: SessionManager, digest?: string) {
	return {
		context: manager.buildSessionContext(),
		facts: manager.readReducer(sessionFactsReducer),
		usage: manager.getUsageStatistics(),
		todo: manager.readReducer(todoReducer, undefined),
		...(digest && { prompt: await readStoredPrompt(manager, digest) }),
		window: await readMemoryTranscript(manager, { recallTurns: 3 }, undefined, "caller"),
	};
}

interface Seed {
	bytes: Uint8Array;
	kept: string;
	compaction?: string;
	digest: string;
	carried: string;
}

async function seed(
	dir: TempDir,
	configuration: Settings,
	options: {
		raw?: boolean;
		record?: boolean;
		promptValue?: string;
		carriedValue?: string;
		extra?: (manager: SessionManager) => void;
	} = {},
): Promise<Seed> {
	await declareResumeExtensions(dir.path());
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.join("seed"), storage, { suppressBreadcrumb: true });
	bind(manager, dir, configuration);
	try {
		manager.appendSessionInit({ systemPrompt: [`system ${SECRET}`], task: "test masking", tools: [] });
		manager.appendModelChange("anthropic/claude-sonnet-4-6");
		await manager.ensureOnDisk();
		// Outside both head and suffix windows, and absent from every memory window and carried list. Spaced so no
		// hex-run or base64 regex rule masks it: a masked padding line would shrink the session below the partial-open size.
		for (let index = 0; index < 4; index++) manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
		const blocks = [`stored prompt ${options.promptValue ?? SECRET}`];
		const digest = systemPromptDigest(blocks);
		manager.appendCustomEntry("system-prompt", {
			digest,
			blocks,
			toolNames: [],
			xdevNames: [],
			skills: [],
			operatorDigest: "another-build",
		});
		manager.appendCustomEntry("user_todo_edit", {
			phases: [{ name: options.raw ? JOINED : SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
		});
		const carried = manager.appendCustomEntry(CARRIED, { text: options.carriedValue ?? SECRET });
		options.extra?.(manager);
		let kept = "";
		for (let turn = 1; turn <= 5; turn++) {
			kept = manager.appendMessage(user(`stored question ${turn} ${SECRET}`));
			manager.appendMessage({
				...assistant(`stored answer ${turn} ${SECRET}`, "anthropic", "claude-sonnet-4-6"),
				content: [{ type: "toolCall", id: `read-${turn}`, name: "read", arguments: { path: `file-${turn}` } }],
				stopReason: "toolUse",
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `read-${turn}`,
				toolName: "read",
				content: [{ type: "text", text: `stored result ${turn} ${SECRET}` }],
				details: { text: SECRET },
				isError: false,
				timestamp: Date.now(),
			});
			manager.appendMessage(assistant(`final answer ${turn} ${SECRET}`, "anthropic", "claude-sonnet-4-6"));
		}
		const compaction =
			options.record === false ? undefined : manager.appendCompaction("stored summary", undefined, kept, 100);
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected the generated session file");
		return { bytes: await Bun.file(file).bytes(), kept, compaction, digest, carried };
	} finally {
		await manager.close();
	}
}

/** A loaded todo result leaves a field untouched while the same content fields a shake pass patches are replaced. */
async function patchSeed(dir: TempDir, configuration: Settings, oldFieldValue = SECRET) {
	let target = "";
	const data = await seed(dir, configuration, {
		record: false,
		extra: manager => {
			target = manager.appendMessage({
				role: "toolResult",
				toolName: "todo",
				toolCallId: "loaded-todo-result",
				content: [{ type: "text", text: `older result ${SECRET}` }],
				details: { phases: [{ name: oldFieldValue, tasks: [] }] },
				isError: false,
				timestamp: Date.now(),
			});
		},
	});
	return { ...data, target };
}

async function seededStore(kind: MemoryStoreKind, url: string | undefined, bytes: Uint8Array) {
	const store = await memoryWindowStore(kind, url);
	cleanup.push(() => store.close());
	await installMemoryTranscript(store, bytes);
	return store;
}

async function openManager(file: string, storage: SessionStorage, dir: TempDir, configuration: Settings) {
	const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
	bind(manager, dir, configuration);
	cleanup.push(() => manager.close());
	await manager.admitHistory();
	return manager;
}

async function fullParity(
	file: string,
	storage: SessionStorage,
	dir: TempDir,
	configuration: Settings,
	loaded: boolean,
) {
	const stored = (await storage.readText(file))!;
	const actual = await openManager(file, storage, dir, configuration);
	const full = await openFullReference(file, dir.path(), stored);
	cleanup.push(() => full.close());
	bind(full, dir, configuration);
	expect(actual.isHistoryLoaded()).toBe(loaded);
	// Both reads at one instant, since a memory answer's document time comes from the clock; compared as data, since a
	// cold entry of either manager carries its store's bookkeeping under a symbol key.
	setSystemTime(new Date(Date.now()));
	const plain = async (manager: SessionManager): Promise<unknown> =>
		JSON.parse(JSON.stringify(await answers(manager)));
	expect(await plain(actual)).toEqual(await plain(full));
	return actual;
}

/**
 * What a compaction made after a rollback over a changed body holds: its record, or none, omitted because the restored
 * journal's provenance was still unverified when the record was built.
 */
type RecordOutcome = "kept" | "restored-provenance";

/**
 * The outcome of a compaction made right after a rollback's next turn. A store that lands each write as it is made
 * lands that turn's republish of the changed body first, so the compaction keeps its record; one that confirms its
 * publishes later builds the record while the republish still waits.
 */
function afterRollback(storage: SessionStorage): RecordOutcome {
	return storage.defersSyncPublish ? "restored-provenance" : "kept";
}

/**
 * {@link fullParity} for a file whose compaction `compactionId` holds `expected`, with the omissions counted since
 * `since` (taken just before the compaction was made): a kept record is read partially, with no history load; an
 * omitted one, counted once under its cause, leaves the reopen reading the file whole. Either way the reopen answers
 * as a full read does. A record omitted for another cause, or where the leg expects it kept, fails.
 */
async function recordParity(
	file: string,
	storage: SessionStorage,
	dir: TempDir,
	configuration: Settings,
	compactionId: string,
	expected: RecordOutcome,
	since: Readonly<Record<string, number>>,
) {
	const kept = record((await storage.readText(file))!, compactionId).resume !== undefined;
	const omitted = Object.fromEntries(
		Object.entries(SessionManager.storeMaskRecordOmissions)
			.map(([reason, count]) => [reason, count - (since[reason] ?? 0)] as const)
			.filter(([, count]) => count !== 0),
	);
	expect({ kept, omitted }).toEqual(
		expected === "kept" ? { kept: true, omitted: {} } : { kept: false, omitted: { [expected]: 1 } },
	);
	const loads = { ...SessionManager.transcriptLoads };
	const reopened = await fullParity(file, storage, dir, configuration, !kept);
	expect({
		partial: SessionManager.transcriptLoads.partial - loads.partial,
		history: SessionManager.transcriptLoads.history - loads.history,
	}).toEqual({ partial: kept ? 1 : 0, history: 0 });
	return reopened;
}

/**
 * A rollback's omission ends with its republish: `manager`'s next compaction, made once that republish landed, holds
 * a record that a reopen reads partially and answers from as a full read does.
 */
async function nextCompactionKeepsRecord(
	manager: SessionManager,
	storage: SessionStorage,
	dir: TempDir,
	configuration: Settings,
) {
	const kept = manager.appendMessage(user("kept after the republish landed"));
	const since = { ...SessionManager.storeMaskRecordOmissions };
	const id = manager.appendCompaction("compaction after the republish landed", undefined, kept, 100);
	await manager.flush();
	await recordParity(manager.getSessionFile()!, storage, dir, configuration, id, "kept", since);
}

for (const kind of MEMORY_STORES.filter(store => store.kind !== "redis")) {
	const available = kind.kind === "file" || kind.kind === "sqlite" || kind.url !== undefined;
	describe.skipIf(!available && !requireAllStores)(`${kind.kind}: masked resume records`, () => {
		it("keeps SDK admission and the first request partial, preserves live values across compaction, and leaks no seeded value", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const beforeOmissions = omissions();
			const data = await seed(dir, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const logged = logs();
			const fallbacks = { ...SessionManager.historyFallbacks };
			const rangeBodies: Uint8Array[] = [];
			const chunkBodies: Uint8Array[] = [];
			const readRange = store.storage.readBytesRange!;
			vi.spyOn(store.storage, "readBytesRange").mockImplementation(async (file, start, bytes) => {
				const value = await readRange.call(store.storage, file, start, bytes);
				rangeBodies.push(value.slice());
				return value;
			});
			// A stored-view read yields its start record before any bytes; only the bytes are bodies.
			const readChunks = store.storage.readChunks!.bind(store.storage);
			const spiedChunks = async function* (file: string, from = 0, view?: "stored", maxBytes?: number) {
				const chunks: AsyncIterable<SessionStorageChunk> =
					view === "stored" ? readChunks(file, from, view, maxBytes) : readChunks(file, from);
				for await (const value of chunks) {
					if (value instanceof Uint8Array) chunkBodies.push(value.slice());
					yield value;
				}
			};
			vi.spyOn(store.storage, "readChunks").mockImplementation(spiedChunks as typeof readChunks);
			const run = async (reference: boolean) => {
				const reset = deterministic(REOPEN_IDS);
				const manager = reference ? await openFullReference(store.target, dir.path(), data.bytes) : undefined;
				const opened = await openAgentSession(store.target, dir.path(), store.storage, {
					settings: configuration,
					sessionManager: manager,
				});
				try {
					await opened.manager.admitHistory();
					expect(opened.manager.isHistoryLoaded()).toBe(reference);
					const before = await answers(opened.manager, data.digest);
					noRaw(before);
					expect(before.prompt?.blocks).toEqual(["stored prompt [REDACTED:secrets.yml:global#1]"]);
					await opened.session.prompt("the first request after a masked resume");
					expect(opened.manager.isHistoryLoaded()).toBe(reference);
					const first = await answers(opened.manager, data.digest);
					opened.manager.appendMessage(user(`live question ${SECRET}`));
					opened.manager.appendCustomEntry("user_todo_edit", { phases: [{ name: SECRET, tasks: [] }] });
					opened.manager.appendMessage(assistant(`live answer ${SECRET}`, "anthropic", "claude-sonnet-4-6"));
					const kept = opened.manager.appendMessage(user("kept after the live secret-bearing entries"));
					const appended = await answers(opened.manager, data.digest);
					expect(appended.todo.phases[0]?.name).toBe(SECRET);
					const id = opened.manager.appendCompaction("live summary", undefined, kept, 100);
					const compacted = await answers(opened.manager, data.digest);
					// This fails if a masked in-process fold jumps to the record just appended.
					expect(compacted.todo.phases).toEqual(appended.todo.phases);
					expect(compacted.window).toEqual(appended.window);
					expect(opened.manager.isHistoryLoaded()).toBe(reference);
					await opened.manager.flush();
					// Plain data: the answers hold cold entries, which read their store only while the session is open. A
					// reply's wall-clock measures (`duration`, `ttft`) differ in every run and are left out. A partial
					// manager skips every new id the record's id set may hold (`#takenIds`, `mayHoldId`), so the ids this
					// run generates are named by their first appearance, keeping each parent link.
					const names = new Map<string, string>();
					const text = JSON.stringify(
						{ before, first, appended, compacted, requests: opened.requests },
						(key, field) => (key === "duration" || key === "ttft" ? undefined : field),
					).replace(/"(0010[0-9a-f]{4})"/g, (_match, generated: string) => {
						if (!names.has(generated)) names.set(generated, `generated-${names.size + 1}`);
						return `"${names.get(generated)}"`;
					});
					return { answers: JSON.parse(text) as unknown, id };
				} finally {
					await opened.close();
					reset();
				}
			};
			const actual = await run(false);
			const expected = await run(true);
			expect(actual.answers).toEqual(expected.answers);
			expect(rangeBodies.length).toBeGreaterThan(0);
			for (const body of [...rangeBodies, ...chunkBodies]) noRaw(new TextDecoder().decode(body));
			const stored = (await store.storage.readText(store.target))!;
			noRaw(stored);
			noRawRecords(stored);
			expect(record(stored, actual.id).resume).toBeDefined();
			const reopened = await fullParity(store.target, store.storage, dir, configuration, false);
			expect(reopened.isHistoryLoaded()).toBe(false);
			expect(SessionManager.historyFallbacks).toEqual(fallbacks);
			for (const log of logged) noRaw(log.mock.calls);
			noRaw(SessionManager.historyFallbacks);
			const omitted = omissions() - beforeOmissions;
			generated.stableSessions++;
			generated.stableOmissions += omitted;
			expect(omitted).toBe(0);
		}, 120_000);

		for (const check of [1, 2] as const) {
			it(`check ${check}: never stores a record with a newly masked value, keeps full-open answers, and keeps omitting without a rewrite`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seed(dir, configuration, { raw: check === 1, record: false });
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				const logged = logs();
				const reason = check === 1 ? "stored-entry-changed" : "written-entry-epoch";
				const before = SessionManager.storeMaskRecordOmissions[reason];
				let manager: SessionManager;
				if (check === 1) {
					await joinMask(dir);
					manager = await openManager(store.target, store.storage, dir, configuration);
				} else {
					manager = await openManager(store.target, store.storage, dir, configuration);
					manager.appendMessage(user(`raw before the mask grew ${JOINED}`));
					manager.appendCustomEntry("user_todo_edit", { phases: [{ name: JOINED, tasks: [] }] });
					await manager.flush();
					await joinMask(dir);
				}
				for (let attempt = 0; attempt < 3; attempt++) {
					const kept = manager.appendMessage(user(`kept after mask change ${attempt}`));
					const id = manager.appendCompaction("summary after mask change", undefined, kept, 100);
					await manager.flush();
					const stored = (await store.storage.readText(store.target))!;
					// Old raw history is deliberate: the record must not replace its full-open answer with a marker.
					expect(stored).toContain(JOINED);
					expect(record(stored, id).resume).toBeUndefined();
					await manager.close();
					manager = await fullParity(store.target, store.storage, dir, configuration, true);
					expect(manager.readReducer(todoReducer, undefined).phases[0]?.name).toBe(JOINED);
					noRawRecords(stored, [JOINED]);
				}
				expect(SessionManager.storeMaskRecordOmissions[reason]).toBeGreaterThan(before);
				expect(logged[0]!.mock.calls.some(call => JSON.stringify(call).includes(reason))).toBe(true);
				for (const log of logged) noRaw(log.mock.calls, [JOINED]);
				generated.persistentOmissionSessions++;
				generated.persistentOmissions += 3;
			}, 120_000);
		}

		it("keeps every record while a secret file changes its value every 48 minutes, over entries masked, patched, elided and pruned since, in a whole and in a partly opened session", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const file = tokenFile(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			let manager = await openManager(store.target, store.storage, dir, configuration);
			const logged = logs();
			const since = omissions();
			const ids: string[] = [];
			for (let change = 1; change <= 6; change++) {
				if (change === 5) {
					await manager.close();
					manager = await openManager(store.target, store.storage, dir, configuration);
					expect(manager.isHistoryLoaded()).toBe(false);
				}
				manager.appendMessage(user(`the token is ${token(change - 1)}`));
				const elided = appendResult(manager, `elided-${change}`, `long output ${token(change - 1)}`);
				const pruned = appendResult(manager, `pruned-${change}`, `stale output ${token(change - 1)}`);
				await manager.flush();
				await changeToken(file, change);
				await elide(manager, elided);
				prune(manager, pruned);
				const kept = manager.appendMessage(user(`kept at change ${change}`));
				const id = await manager.appendCompactionBuilt(`summary with ${token(change)}`, undefined, kept, 100);
				if (!id) throw new Error("Expected a compaction");
				ids.push(id);
				await manager.patchEntries([{ entryId: id, entry: { tokensAfter: 50 + change } }]);
			}
			await manager.flush();
			const stored = (await store.storage.readText(store.target))!;
			expect(ids.map(id => record(stored, id).resume !== undefined)).toEqual(ids.map(() => true));
			expect(omissions()).toBe(since);
			const tokens = [0, 1, 2, 3, 4, 5, 6].map(token);
			noRaw(stored, tokens);
			noRawRecords(stored, tokens);
			for (const log of logged) noRaw(log.mock.calls, tokens);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, false);
		}, 120_000);

		it("makes the stored line of an unchanged entry again from the mask it was written under, after the mask changed", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const file = tokenFile(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			const written: { id: string; mask: ReturnType<SessionManager["storeMask"]> }[] = [];
			for (let change = 1; change <= 3; change++) {
				const ids = [
					manager.appendMessage(user(`the token is ${token(change - 1)}`)),
					appendResult(manager, `read-${change}`, `output ${token(change - 1)}`),
					manager.appendCustomEntry("user_todo_edit", { phases: [{ name: token(change - 1), tasks: [] }] }),
				];
				await manager.flush();
				for (const id of ids) written.push({ id, mask: manager.storeMask() });
				await changeToken(file, change);
			}
			const lines = new Map(
				(await store.storage.readText(store.target))!
					.split("\n")
					.filter(Boolean)
					.map(line => [(JSON.parse(line) as { id?: string }).id, line]),
			);
			const blobs = new BlobStore(dir.join("blobs"));
			for (const { id, mask } of written) {
				const line = persistedEntryText(maskSessionEntry(manager.getEntry(id)!, mask), blobs);
				expect(Bun.hash(line)).toBe(Bun.hash(lines.get(id)!));
			}
			expect(new Set(written.map(({ mask }) => mask)).size).toBe(3);
		}, 120_000);

		for (const rewrite of [false, true]) {
			it(`keeps the record over a pruned entry whose stored line holds a value that joins the mask later, with the value in no record and no state${rewrite ? ", after a whole rewrite too" : ""}`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seed(dir, configuration, { record: false });
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				const manager = await openManager(store.target, store.storage, dir, configuration);
				const blanked = appendResult(manager, "blanked", `raw output ${JOINED}`);
				const before = manager.appendMessage(user("kept before the prune"));
				const folded = manager.appendCompaction("summary before the prune", undefined, before, 100);
				await manager.flush();
				const base = record((await store.storage.readText(store.target))!, folded).resume!;
				expect(JSON.stringify(decodeReducerState(base.reducers, newestResultReducer.id))).toContain(JOINED);
				prune(manager, blanked);
				await manager.flush();
				await joinMask(dir);
				const kept = manager.appendMessage(user("kept after the value joined"));
				const id = manager.appendCompaction("summary after the value joined", undefined, kept, 100);
				await manager.flush();
				if (rewrite) await manager.rewriteEntries();
				const stored = (await store.storage.readText(store.target))!;
				const resume = record(stored, id).resume!;
				expect(resume).toBeDefined();
				noRaw(resume, [JOINED]);
				for (const state of Object.keys(resume.reducers.states)) {
					noRaw(decodeReducerState(resume.reducers, state), [JOINED]);
				}
				// Only a rewrite changes a stored line: the pruned entry's keeps the value until then.
				if (rewrite) {
					noRaw(stored, [JOINED]);
					noRawRecords(stored, [JOINED]);
				} else {
					expect(stored).toContain(JOINED);
				}
				expect(manager.readReducer(newestResultReducer)).toBe("pruned");
				await manager.close();
				const partial = await fullParity(store.target, store.storage, dir, configuration, false);
				expect(partial.readReducer(newestResultReducer)).toBe("pruned");
			}, 120_000);
		}

		for (const joins of [false, true]) {
			it(`${joins ? "drops" : "keeps"} the record this process built in a whole rewrite after the mask changed, where a value it folded ${joins ? "joined" : "did not join"}`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const file = tokenFile(dir);
				const data = await seed(dir, configuration, { record: false });
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				const manager = await openManager(store.target, store.storage, dir, configuration);
				manager.appendMessage(user("holds no secret under either mask"));
				appendResult(manager, "folded", `output ${token(0)} and ${JOINED}`);
				const kept = manager.appendMessage(user("kept"));
				const id = manager.appendCompaction("summary", undefined, kept, 100);
				await manager.flush();
				const built = record((await store.storage.readText(store.target))!, id).resume!;
				expect(JSON.stringify(decodeReducerState(built.reducers, newestResultReducer.id))).toContain(JOINED);
				if (joins) await joinMask(dir);
				else await changeToken(file, 1);
				const before = { ...SessionManager.storeMaskRecordOmissions };
				await manager.rewriteEntries();
				const stored = (await store.storage.readText(store.target))!;
				expect(record(stored, id).resume !== undefined).toBe(!joins);
				expect(SessionManager.storeMaskRecordOmissions["rewrite-epoch"] - before["rewrite-epoch"]).toBe(
					joins ? 1 : 0,
				);
				const secrets = joins ? [JOINED] : [token(0), token(1)];
				noRaw(stored, secrets);
				noRawRecords(stored, secrets);
				await manager.close();
				await fullParity(store.target, store.storage, dir, configuration, joins);
			}, 120_000);
		}

		it("masks no entry twice in a whole rewrite after a secret took a new value, except those that hold a secret", async () => {
			const maskings = async (plain: number) => {
				const dir = directory();
				const configuration = await settings(dir);
				const file = tokenFile(dir);
				const data = await seed(dir, configuration, { record: false });
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				const manager = await openManager(store.target, store.storage, dir, configuration);
				for (let n = 0; n < plain; n++) manager.appendMessage(user(`holds no secret ${n}`));
				manager.appendMessage(user(`the token is ${token(0)}`));
				const kept = manager.appendMessage(user("kept"));
				const id = manager.appendCompaction("summary", undefined, kept, 100);
				await manager.rewriteEntries();
				const calls = vi.spyOn(SessionStoreMask.prototype, "maskText");
				await manager.rewriteEntries();
				const unchanged = calls.mock.calls.length;
				await changeToken(file, 1);
				calls.mockClear();
				await manager.rewriteEntries();
				const changed = calls.mock.calls.length;
				calls.mockRestore();
				expect(record((await store.storage.readText(store.target))!, id).resume).toBeDefined();
				await manager.close();
				return { unchanged, more: changed - unchanged };
			};
			const few = await maskings(20);
			const many = await maskings(220);
			expect(many.unchanged - few.unchanged).toBeGreaterThanOrEqual(200);
			expect(few.more).toBeGreaterThan(0);
			expect(many.more).toBe(few.more);
		}, 120_000);

		it("leaves the record out after a regex rule joins, also where it changes no line", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			manager.appendMessage(user("written under the rules before"));
			await manager.flush();
			const rules = manager.storeMask()!.ruleIdentity;
			await refreshMaskSources(
				dir,
				`${plainYml(SECRET)}\n- type: regex\n  content: "never-in-this-session-[0-9]+"\n`,
			);
			expect(manager.storeMask()!.ruleIdentity).not.toBe(rules);
			const before = SessionManager.storeMaskRecordOmissions["written-entry-epoch"];
			const kept = manager.appendMessage(user("kept"));
			const id = manager.appendCompaction("summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before + 1);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, true);
		}, 120_000);

		it("leaves the record out under another agent directory's mask, which holds fewer values than the one an entry was written under", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			manager.appendMessage(user(`written with ${SECRET}`));
			await manager.flush();
			const rules = manager.storeMask()!.ruleIdentity;
			bind(manager, directory(), configuration);
			expect(manager.storeMask()!.ruleIdentity).toBe(rules);
			const before = SessionManager.storeMaskRecordOmissions["written-entry-epoch"];
			const kept = manager.appendMessage(user("kept"));
			const id = manager.appendCompaction("summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before + 1);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, true);
		}, 120_000);

		it("leaves the record out where the mask an entry was written under throws, and still writes the session whole", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const file = tokenFile(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			manager.appendMessage(user(`the token is ${token(0)}`));
			await manager.flush();
			const old = manager.storeMask()!;
			await changeToken(file, 1);
			vi.spyOn(old, "maskText").mockImplementation(() => {
				throw new Error(`cannot mask ${token(0)}`);
			});
			const logged = logs();
			const before = SessionManager.storeMaskRecordOmissions["written-entry-epoch"];
			const kept = manager.appendMessage(user("kept"));
			const id = manager.appendCompaction("summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before + 1);
			await manager.rewriteEntries();
			noRaw((await store.storage.readText(store.target))!, [token(0), token(1)]);
			for (const log of logged) noRaw(log.mock.calls, [token(0), token(1)]);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, true);
		}, 120_000);

		it("holds the masks of the entries since the last compaction, and none once their entries passed a build", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const file = tokenFile(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			const masks: WeakRef<object>[] = [];
			for (let change = 1; change <= 6; change++) {
				manager.appendMessage(user(`the token is ${token(change - 1)}`));
				await manager.flush();
				masks.push(new WeakRef(manager.storeMask()!));
				await changeToken(file, change);
			}
			const held = async () => {
				// A `deref` keeps its target until the turn of the event loop ends.
				await new Promise<void>(resolve => setImmediate(resolve));
				Bun.gc(true);
				return masks.filter(mask => mask.deref() !== undefined).length;
			};
			expect(await held()).toBe(6);
			const kept = manager.appendMessage(user("kept"));
			manager.appendCompaction("summary", undefined, kept, 100);
			await manager.flush();
			// The collector scans the stack conservatively, so one mask can outlive its last reference.
			expect(await held()).toBeLessThanOrEqual(1);
		}, 120_000);

		it("writes a fresh partial-resume record after an explicit full rewrite masks the old raw lines", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			manager.appendCustomEntry("user_todo_edit", { phases: [{ name: JOINED, tasks: [] }] });
			await manager.flush();
			await joinMask(dir);
			const kept = manager.appendMessage(user("kept after the raw entry"));
			const omitted = manager.appendCompaction("summary before rewrite", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, omitted).resume).toBeUndefined();
			await manager.rewriteEntries();
			const next = manager.appendMessage(user("kept after explicit rewrite"));
			const recovered = manager.appendCompaction("summary after explicit rewrite", undefined, next, 100);
			await manager.flush();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, recovered).resume).toBeDefined();
			noRaw(stored);
			noRawRecords(stored);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, false);
		}, 120_000);

		it("check 3: drops a built record when a real mask-source addition precedes the pending span and compaction writes", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { record: false });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			const before = SessionManager.storeMaskRecordOmissions["write-epoch"];
			const id = await manager.appendEntriesAtomically(() => {
				manager.appendCustomEntry("user_todo_edit", { phases: [{ name: JOINED, tasks: [] }] });
				const kept = manager.appendMessage(user("kept in the pending batch"));
				const id = manager.appendCompaction(`pending summary ${JOINED}`, undefined, kept, 100);
				expect((manager.getEntry(id) as CompactionEntry).resume).toBeDefined();
				// The callback is synchronous; the real atomic writer serializes after yielding to its disk queue.
				fs.writeFileSync(dir.join("secrets.yml"), `${plainYml(SECRET)}\n${plainYml(JOINED)}\n`);
				setSystemTime(new Date(Date.now() + 60_001));
				return id;
			});
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["write-epoch"]).toBe(before + 1);
			noRaw(stored);
			noRawRecords(stored);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, true);
		}, 120_000);

		it("drops a loaded record during the real full rewrite and leaves no newly masked value in storage", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { raw: true });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			await joinMask(dir);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			expect(manager.isHistoryLoaded()).toBe(false);
			const before = SessionManager.storeMaskRecordOmissions["rewrite-epoch"];
			await manager.rewriteEntries();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, data.compaction!).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["rewrite-epoch"]).toBe(before + 1);
			noRaw(stored);
			noRawRecords(stored);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, true);
		}, 120_000);

		// c-resume-guard's rewrite case (resume-tail-guard.test.ts, which runs as written with masking off), masked: the
		// rewrite from a partial open writes what the same rewrite from a full open writes, and keeps the loaded record
		// exactly when it proves no line before the cut and no carried copy changed.
		for (const change of ["none", "line value joined", "regex list changed", "carried value joined"] as const) {
			it(`c-resume-guard rewrite, masked (${change}): keeps the loaded record exactly when the rewrite proves it unchanged, as a full open's rewrite does, with a full open's answers`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seed(dir, configuration, {
					carriedValue: change === "carried value joined" ? JOINED : undefined,
					// Not carried and read by no reducer: only its line holds the value.
					extra:
						change === "line value joined"
							? manager => manager.appendCustomEntry(PADDING, { text: `stored before the mask grew ${JOINED}` })
							: undefined,
				});
				const stored = new TextDecoder().decode(data.bytes);
				const base = record(stored, data.compaction!).resume!;
				// No decoded state holds the joining value, so check 4 is not what drops a record here.
				for (const id of Object.keys(base.reducers.states)) {
					expect(JSON.stringify(decodeReducerState(base.reducers, id))).not.toContain(JOINED);
				}
				expect(base.carried.some(item => item.entry.id === data.carried)).toBe(true);
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				if (change === "line value joined" || change === "carried value joined") await joinMask(dir);
				if (change === "regex list changed") {
					// A rule that matches nothing the session holds: only the record's rule identity differs.
					await refreshMaskSources(
						dir,
						`${plainYml(SECRET)}\n- type: regex\n  content: 'unmatched-rule-[0-9]{9}'\n`,
					);
				}
				const before = {
					kept: SessionManager.storeMaskRewriteKeptRecords,
					dropped: SessionManager.storeMaskRecordOmissions["rewrite-epoch"],
					omitted: omissions(),
				};
				const partial = await openManager(store.target, store.storage, dir, configuration);
				expect(partial.isHistoryLoaded()).toBe(false);
				await partial.rewriteEntries();
				await partial.close();
				const kept = SessionManager.storeMaskRewriteKeptRecords - before.kept;
				const dropped = SessionManager.storeMaskRecordOmissions["rewrite-epoch"] - before.dropped;
				const rewritten = (await store.storage.readText(store.target))!;
				// The same rewrite from a full open, on file storage that cannot read from an offset.
				const fullFile = dir.join("full-open", "session.jsonl");
				await Bun.write(fullFile, data.bytes);
				const whole = await openManager(fullFile, new FullReadStorage(), dir, configuration);
				expect(whole.isHistoryLoaded()).toBe(true);
				await whole.rewriteEntries();
				await whole.close();
				expect(rows(rewritten)).toEqual(rows(await Bun.file(fullFile).text()));

				const original = rows(stored).filter(entry => entry.type !== "session");
				const after = new Map(rows(rewritten).map(entry => [entry.id, entry]));
				const cut = original.findIndex(entry => entry.id === base.cutEntryId);
				const linesChanged = original
					.slice(0, cut)
					.some(entry => !Bun.deepEquals(withoutResume(entry), withoutResume(after.get(entry.id))));
				const copiesChanged = base.carried.some(
					item => !Bun.deepEquals(withoutResume(item.entry), withoutResume(after.get(item.entry.id))),
				);
				expect(linesChanged).toBe(change === "line value joined" || change === "carried value joined");
				expect(copiesChanged).toBe(change === "carried value joined");
				const keptRecord = record(rewritten, data.compaction!).resume !== undefined;
				// Kept exactly when no line before the cut and no carried copy changed; another rule identity drops it too.
				expect(keptRecord).toBe(!linesChanged && !copiesChanged && change !== "regex list changed");
				expect(keptRecord).toBe(change === "none");
				expect(kept > 0).toBe(keptRecord);
				expect(dropped > 0).toBe(!keptRecord);
				noRaw(rewritten);
				noRawRecords(rewritten);
				// A kept record opens partially, a dropped one in full; both answer as a full open of storage does.
				await fullParity(store.target, store.storage, dir, configuration, !keptRecord);
				if (change === "none") {
					const omitted = omissions() - before.omitted;
					generated.stableSessions++;
					generated.stableOmissions += omitted;
					expect(omitted).toBe(0);
				}
			}, 120_000);
		}

		it("keeps a stable-mask record through a rewrite that moves every line, and the first request after a partial open reads its memory ranges from the rewritten lines", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const before = omissions();
			const data = await seed(dir, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const itemStarts = (text: string): number[] => {
				const state = decodeReducerState(
					record(text, data.compaction!).resume!.reducers,
					memoryTranscriptReducer.id,
				);
				if (!isRecord(state) || !isRecord(state.items)) throw new Error("Expected the memory transcript state");
				return Object.values(state.items).flatMap(item =>
					isRecord(item) && isRecord(item.line) && typeof item.line.start === "number" ? [item.line.start] : [],
				);
			};
			const promptStart = (text: string): number => {
				const state = decodeReducerState(record(text, data.compaction!).resume!.reducers, promptRecordsReducer.id);
				if (!isRecord(state) || !Array.isArray(state.stored)) throw new Error("Expected prompt ranges");
				const prompt = state.stored.find(item => isRecord(item) && item.digest === data.digest);
				if (!isRecord(prompt) || !isRecord(prompt.line) || typeof prompt.line.start !== "number")
					throw new Error("Expected a prompt line");
				return prompt.line.start;
			};
			const kept = SessionManager.storeMaskRewriteKeptRecords;
			const writer = await openManager(store.target, store.storage, dir, configuration);
			expect(writer.isHistoryLoaded()).toBe(false);
			// The rewrite writes the title into the stored header, so every later line moves: a kept record that kept its
			// old memory ranges would point the next window read at the wrong bytes.
			await writer.setSessionName("a title the rewrite writes into the stored header", "user");
			await writer.rewriteEntries();
			await writer.close();
			const rewritten = (await store.storage.readText(store.target))!;
			expect(record(rewritten, data.compaction!).resume).toBeDefined();
			expect(SessionManager.storeMaskRewriteKeptRecords).toBeGreaterThan(kept);
			const resealed = itemStarts(rewritten);
			const resealedPromptStart = promptStart(rewritten);
			expect(resealed.length).toBeGreaterThan(0);
			expect(resealed).not.toEqual(itemStarts(new TextDecoder().decode(data.bytes)));
			expect(resealedPromptStart).not.toBe(promptStart(new TextDecoder().decode(data.bytes)));
			noRaw(rewritten);
			noRawRecords(rewritten);
			const fallbacks = { ...SessionManager.historyFallbacks };
			const historyLoads = SessionManager.transcriptLoads.history;
			const rangeStarts: number[] = [];
			const readRange = store.storage.readBytesRange!;
			vi.spyOn(store.storage, "readBytesRange").mockImplementation(async (file, start, bytes) => {
				rangeStarts.push(start);
				return readRange.call(store.storage, file, start, bytes);
			});
			const opened = await openAgentSession(store.target, dir.path(), store.storage, { settings: configuration });
			try {
				await opened.manager.admitHistory();
				expect(opened.manager.isHistoryLoaded()).toBe(false);
				// The shared reader fetches only the resealed stored prompt line and verifies its stored-form digest.
				expect((await readStoredPrompt(opened.manager, data.digest))?.blocks).toEqual([
					"stored prompt [REDACTED:secrets.yml:global#1]",
				]);
				await opened.session.prompt("the first request after a masked rewrite");
				expect(opened.requests.length).toBeGreaterThan(0);
				noRaw(await readMemoryTranscript(opened.manager, { recallTurns: 3 }, undefined, "caller"));
				expect(opened.manager.isHistoryLoaded()).toBe(false);
			} finally {
				await opened.close();
			}
			// No digest-disagreement or other fallback, no history load, and every range read starts at a re-sealed line.
			expect(SessionManager.historyFallbacks).toEqual(fallbacks);
			expect(SessionManager.transcriptLoads.history).toBe(historyLoads);
			expect(rangeStarts.length).toBeGreaterThan(0);
			for (const start of rangeStarts) expect([...resealed, resealedPromptStart]).toContain(start);
			await fullParity(store.target, store.storage, dir, configuration, false);
			const omitted = omissions() - before;
			generated.stableSessions++;
			generated.stableOmissions += omitted;
			expect(omitted).toBe(0);
		}, 120_000);

		// A copy names a new session, and no reader takes a record of another one.
		for (const copier of ["persistCopy", "forkFrom"] as const) {
			for (const masking of [true, false]) {
				it(`drops the source session's records from a ${copier} copy with masking ${masking ? "on" : "off"}, and the copy answers as a full open`, async () => {
					const dir = directory();
					const configuration = await settings(dir);
					const data = await seed(dir, configuration);
					expect(record(new TextDecoder().decode(data.bytes), data.compaction!).resume).toBeDefined();
					const store = await seededStore(kind.kind, kind.url, data.bytes);
					if (!masking) cfgSecretsMaskSessionStore.override(configuration, false);
					const before = { ...SessionManager.storeMaskRecordOmissions };
					// Keep SQL's disposable session key tree inside its own namespace.
					const sessionDir = path.join(path.dirname(store.target), copier);
					let copy: SessionManager;
					if (copier === "persistCopy") {
						const source = await openManager(store.target, store.storage, dir, configuration);
						copy = await source.persistCopy({ sessionDir, suppressBreadcrumb: true }, store.storage);
					} else {
						copy = await SessionManager.forkFrom(store.target, dir.path(), sessionDir, store.storage, {
							copyArtifacts: false,
							suppressBreadcrumb: true,
							storeMasking: {
								enabled: () => cfgSecretsMaskSessionStore.get(configuration),
								agentDir: dir.path(),
							},
						});
					}
					cleanup.push(() => copy.close());
					const file = copy.getSessionFile()!;
					await copy.close();
					const stored = (await store.storage.readText(file))!;
					// The copy holds the compaction under its own session id, without the source session's record.
					expect(record(stored, data.compaction!).resume).toBeUndefined();
					expect(SessionManager.storeMaskRecordOmissions["foreign-session"]).toBe(before["foreign-session"] + 1);
					await fullParity(file, store.storage, dir, configuration, true);
				}, 120_000);
			}
		}

		// Epochs are process-wide, so a clone compares the source's line epochs with its own soundly.
		for (const moved of [true, false]) {
			it(
				moved
					? "omits the record of a clone's compaction after the source's cwd moved to another snapshot"
					: "keeps the record of a clone's compaction under the source's snapshot, as newSession's handover makes one",
				async () => {
					const dir = directory();
					const configuration = await settings(dir);
					await declareResumeExtensions(dir.path());
					const store = await memoryWindowStore(kind.kind, kind.url);
					cleanup.push(() => store.close());
					// Only project A's mask holds the value: the global mask holds SECRET, project B an unused value.
					const projectA = dir.join("project-a");
					const projectB = dir.join("project-b");
					await Bun.write(path.join(projectA, ".omp", "secrets.yml"), plainYml(JOINED));
					await Bun.write(path.join(projectB, ".omp", "secrets.yml"), plainYml(ROTATED));
					// Keep SQL's disposable session key tree inside its own namespace.
					const source = SessionManager.create(
						projectA,
						path.join(path.dirname(store.target), "clone-source"),
						store.storage,
						{ suppressBreadcrumb: true },
					);
					bind(source, dir, configuration);
					cleanup.push(() => source.close());
					source.appendModelChange("anthropic/claude-sonnet-4-6");
					await source.ensureOnDisk();
					for (let index = 0; index < 4; index++) {
						source.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
					}
					source.appendCustomEntry("user_todo_edit", { phases: [{ name: JOINED, tasks: [] }] });
					for (let turn = 1; turn <= 3; turn++) {
						source.appendMessage(user(`project question ${turn} ${JOINED}`));
						source.appendMessage(assistant(`project answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
					}
					await source.flush();
					const file = source.getSessionFile()!;
					// Every line was written under project A's snapshot, which holds the value.
					const written = (await store.storage.readText(file))!;
					expect(written).not.toContain(JOINED);
					expect(written).toContain(YML_MARKER);
					if (moved) source.setCwdWithoutRelocation(projectB);
					const clone = source.cloneCurrentSession();
					cleanup.push(() => clone.close());
					const before = SessionManager.storeMaskRecordOmissions["written-entry-epoch"];
					const kept = clone.appendMessage(user("kept in the clone"));
					const id = clone.appendCompaction("clone summary", undefined, kept, 100);
					await clone.flush();
					await clone.close();
					await source.close();
					const stored = (await store.storage.readText(file))!;
					if (moved) {
						// The clone builds under project B's snapshot: lines at project A's epoch are not this build's.
						expect(record(stored, id).resume).toBeUndefined();
						expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before + 1);
					} else {
						expect(record(stored, id).resume).toBeDefined();
						expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before);
						noRawRecords(stored, [JOINED]);
					}
					await fullParity(file, store.storage, dir, configuration, moved);
				},
				120_000,
			);
		}

		it("check 4: omits a composed record whose loaded pre-cut todo state holds a newly masked value, without changing the full-read answer", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { raw: true });
			const base = record(new TextDecoder().decode(data.bytes), data.compaction!);
			expect(
				base.resume!.carried.some(
					item => item.entry.type === "custom" && item.entry.customType === "user_todo_edit",
				),
			).toBe(false);
			expect(JSON.stringify(decodeReducerState(base.resume!.reducers, todoReducer.id))).toContain(JOINED);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			await joinMask(dir);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			expect(manager.isHistoryLoaded()).toBe(false);
			const before = SessionManager.storeMaskRecordOmissions["base-state-literal"];
			const kept = manager.appendMessage(user("kept after loading the older record"));
			const id = manager.appendCompaction("composed summary", undefined, kept, 100);
			await manager.flush();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["base-state-literal"]).toBe(before + 1);
			// The older record and line intentionally held this raw value. No new record may copy it onward.
			const appended = stored.slice(new TextDecoder().decode(data.bytes).length);
			noRawRecords(appended, [JOINED]);
			await manager.close();
			const reopened = await fullParity(store.target, store.storage, dir, configuration, true);
			expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(JOINED);
			generated.baseStateOmissions += SessionManager.storeMaskRecordOmissions["base-state-literal"] - before;
		}, 120_000);

		it("check 4 searches a Mnemopi cursor's scope key before copying it into a new record", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, {
				extra: manager =>
					manager.appendCustomEntry(MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE, { scope: JOINED, userTurns: 2 }),
			});
			const base = record(new TextDecoder().decode(data.bytes), data.compaction!).resume!;
			const state = decodeReducerState(base.reducers, memoryTranscriptReducer.id);
			expect(isRecord(state) && isRecord(state.mnemopiCursors) && state.mnemopiCursors[JOINED]).toBe(2);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			await joinMask(dir);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			expect(manager.isHistoryLoaded()).toBe(false);
			const before = SessionManager.storeMaskRecordOmissions["base-state-literal"];
			const kept = manager.appendMessage(user("kept after the cursor"));
			const id = manager.appendCompaction("cursor summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["base-state-literal"]).toBe(before + 1);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, true);
		}, 120_000);

		it("check 4 omits a composed record whose Hindsight UTF-16 scope holds a newly masked value, with full-open answers", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const transcript = "retained question\nretained answer";
			let pending = "";
			const data = await seed(dir, configuration, {
				extra: manager => {
					const first = manager.appendMessage(user("retained question"));
					const last = manager.appendMessage(assistant("retained answer", "anthropic", "claude-sonnet-4-6"));
					pending = persistRetainPending(manager, {
						version: 1,
						scopeCodes: toCodes(JOINED),
						firstEntryCodes: toCodes(first),
						lastEntryCodes: toCodes(last),
						transcriptParts: cutParts(transcript),
						documentTime: Date.now(),
						sourceTime: Date.now(),
						sessionIdCodes: toCodes(manager.getSessionId()),
					});
				},
			});
			const original = new TextDecoder().decode(data.bytes);
			const base = record(original, data.compaction!).resume!;
			const state = decodeReducerState(base.reducers, memoryTranscriptReducer.id);
			if (!memoryTranscriptReducer.validate(state)) throw new Error("Expected the stored memory transcript state");
			const entry = state.journal.find(entry => entry.id === pending);
			if (entry?.type !== "custom" || !isRecord(entry.data)) throw new Error("Expected the retained pending record");
			expect(entry.customType).toBe(HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE);
			expect(entry.data.scopeCodes).toEqual(toCodes(JOINED));
			expect(entry.data.transcriptParts).toEqual([]);
			const storedPending = rows(original).find(entry => entry.id === pending);
			if (storedPending?.type !== "custom" || !isRecord(storedPending.data)) {
				throw new Error("Expected the persisted pending record");
			}
			expect(storedPending.data.scopeCodes).toEqual(entry.data.scopeCodes);
			expect(base.carried.some(item => item.entry.id === pending)).toBe(false);
			// No string or key exposes the scope: only the typed UTF-16 decoder can find it in this state.
			noRaw(state, [JOINED]);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			expect(manager.isHistoryLoaded()).toBe(false);
			await joinMask(dir);
			const before = SessionManager.storeMaskRecordOmissions["encoded-state-literal"];
			const kept = manager.appendMessage(user("kept after the encoded Hindsight scope"));
			const id = manager.appendCompaction("UTF-16 scope summary", undefined, kept, 100);
			await manager.flush();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["encoded-state-literal"]).toBe(before + 1);
			const appended = stored.slice(original.length);
			noRaw(appended, [JOINED]);
			noRawRecords(appended, [JOINED]);
			expect(record(stored, data.compaction!).resume).toEqual(base);
			await manager.close();
			const reopened = await fullParity(store.target, store.storage, dir, configuration, true);
			const memory = await readMemoryTranscript(reopened, { scope: JOINED }, undefined, "caller");
			expect(memory.newestPending).toBe(pending);
			expect(memory.unfinished?.data.scopeCodes).toEqual(toCodes(JOINED));
			expect(memory.unfinishedRetain?.transcript).toBe(transcript);
		}, 120_000);

		it("composes a body-free prompt range after a literal rotates, while an explicit rewrite masks the old line and drops its changed record", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { promptValue: JOINED });
			const base = record(new TextDecoder().decode(data.bytes), data.compaction!).resume!;
			const state = decodeReducerState(base.reducers, promptRecordsReducer.id);
			noRaw(state, [JOINED]);
			if (!isRecord(state) || !Array.isArray(state.stored)) throw new Error("Expected the stored prompt state");
			for (const prompt of state.stored) {
				expect(Object.keys(prompt).sort()).toEqual(["digest", "id", "line", "storedDigest"]);
			}
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			await joinMask(dir);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			expect(manager.isHistoryLoaded()).toBe(false);
			const logged = logs();
			const before = SessionManager.storeMaskRecordOmissions["encoded-state-literal"];
			const kept = manager.appendMessage(user("kept after the body-free prompt"));
			const id = manager.appendCompaction("prompt range summary", undefined, kept, 100);
			await manager.flush();
			const composed = (await store.storage.readText(store.target))!;
			expect(record(composed, id).resume).toBeDefined();
			expect(SessionManager.storeMaskRecordOmissions["encoded-state-literal"]).toBe(before);
			noRawRecords(composed, [JOINED]);
			noRaw(composed.slice(new TextDecoder().decode(data.bytes).length), [JOINED]);
			const full = await openFullReference(store.target, dir.path(), composed);
			try {
				expect(await readStoredPrompt(manager, data.digest)).toEqual(await readStoredPrompt(full, data.digest));
			} finally {
				await full.close();
			}
			for (const log of logged) noRaw(log.mock.calls, [JOINED]);
			await manager.rewriteEntries();
			const rewritten = (await store.storage.readText(store.target))!;
			noRaw(rewritten, [JOINED]);
			expect(record(rewritten, data.compaction!).resume).toBeUndefined();
			expect(record(rewritten, id).resume).toBeUndefined();
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, true);
		}, 120_000);

		it("check 4 omits a record when a later regex rule matches only the copied pre-cut state", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { raw: true });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			await refreshMaskSources(dir, `${plainYml(SECRET)}\n- type: regex\n  content: '${JOINED}'\n`);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			expect(manager.isHistoryLoaded()).toBe(false);
			const before = SessionManager.storeMaskRecordOmissions["base-rule-changed"];
			const kept = manager.appendMessage(user("kept after adding a regex rule"));
			const id = manager.appendCompaction("rule-change summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["base-rule-changed"]).toBe(before + 1);
			await manager.close();
			const reopened = await fullParity(store.target, store.storage, dir, configuration, true);
			expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(JOINED);
		}, 120_000);

		for (const plugins of [false, true]) {
			it.skipIf(plugins && !pluginPathsProvided && !requirePluginReducers)(
				`check 4 keeps a stable hex/base64-regex mask and an unused rotated literal over ${plugins ? "real pi-envoy/pi-legion and core" : "core"} states`,
				async () => {
					const dir = directory();
					const configuration = await settings(dir);
					await Bun.write(dir.join("secrets.yml"), `${plainYml(SECRET)}\n${REGEX_RULES}`);
					const before = omissions();
					const data = await seed(dir, configuration, {
						extra: plugins
							? manager => {
									// Real entry formats from the plugins' producers/tests. Their actual registered reducers build
									// these states; no reducer object, bound result or encoded state is substituted. Card times
									// keep 1,536 rows: the events past them leave into a slice whose filter is base64 text the
									// regex rules match.
									for (let index = 0; index < 1_600; index++) {
										manager.appendCustomEntry("envoy-card-delivered", {
											event_id: `old-delivery-${index}`,
											at: Date.now() - 4 * 24 * 60 * 60_000,
										});
									}
									manager.appendCustomMessageEntry("legion-workspace-recreated", "workspace recreated", true, {
										id: "workspace-notice-1",
									});
									manager.appendCustomEntry("legion-phase-stall", {
										state: "active",
										count: 3,
										reported: true,
										reportKey: "phase-report",
										lastMessage: `phase ${SECRET}`,
									});
								}
							: undefined,
					});
					const base = record(new TextDecoder().decode(data.bytes), data.compaction!).resume!;
					for (const id of [
						todoReducer.id,
						"core.usage",
						memoryTranscriptReducer.id,
						"core.turn-persistence",
						promptRecordsReducer.id,
					])
						expect(Object.hasOwn(base.reducers.states, id)).toBe(true);
					if (plugins) {
						const registered = sessionReducerIdentities()
							.map(item => item.id)
							.filter(id => id.startsWith("pi-envoy.") || id.startsWith("pi-legion."));
						expect(
							registered.toSorted(),
							"OMP_TEST_RESUME_EXTENSIONS must load the real pi-envoy/pi-legion modules",
						).toEqual(PLUGIN_REDUCERS.toSorted());
						for (const id of PLUGIN_REDUCERS) expect(Object.hasOwn(base.reducers.states, id)).toBe(true);
						const cards = decodeReducerState(base.reducers, "pi-envoy.card-times");
						const slices = isRecord(cards) && Array.isArray(cards.slices) ? cards.slices : [];
						expect(
							slices.some(slice => Array.isArray(slice) && /[A-Za-z0-9+/]{48,}/.test(String(slice[2]))),
						).toBe(true);
						const notices = decodeReducerState(base.reducers, "pi-legion.workspace-notices");
						expect(isRecord(notices) && notices.ids).toEqual(["workspace-notice-1"]);
						const listed = decodeReducerState(base.reducers, "pi-envoy.todo-plan");
						expect(isRecord(listed) && isRecord(listed.plan) && listed.plan.entries).toMatchObject([
							{ content: "keep the task", status: "pending" },
						]);
						expect(decodeReducerState(base.reducers, "pi-legion.first-task")).toEqual({ given: true });
					}
					const store = await seededStore(kind.kind, kind.url, data.bytes);
					await joinMask(dir, ROTATED);
					const manager = await openManager(store.target, store.storage, dir, configuration);
					expect(manager.isHistoryLoaded()).toBe(false);
					const kept = manager.appendMessage(user("kept under unchanged regex rules"));
					const id = manager.appendCompaction("stable regex summary", undefined, kept, 100);
					await manager.flush();
					const stored = (await store.storage.readText(store.target))!;
					expect(record(stored, id).resume).toBeDefined();
					noRawRecords(stored);
					await manager.close();
					await fullParity(store.target, store.storage, dir, configuration, false);
					const omitted = omissions() - before;
					generated.stableSessions++;
					generated.stableOmissions += omitted;
					expect(omitted).toBe(0);
				},
				120_000,
			);
		}

		for (const nested of [false, true]) {
			it.skipIf(!pluginPathsProvided && !requirePluginReducers)(
				`check 4 finds a later-joined quote-bearing literal in a real phase-stall message containing ${nested ? "JSON text" : "plain text"}`,
				async () => {
					const dir = directory();
					const configuration = await settings(dir);
					// Plain text holds the literal as it is; JSON text holds it only JSON-escaped.
					const text = nested ? JSON.stringify({ token: QUOTED }) : QUOTED;
					const data = await seed(dir, configuration, {
						extra: manager =>
							manager.appendCustomEntry("legion-phase-stall", {
								state: "active",
								count: 2,
								reported: true,
								reportKey: "quoted-report",
								lastMessage: text,
							}),
					});
					const base = record(new TextDecoder().decode(data.bytes), data.compaction!).resume!;
					expect(
						Object.hasOwn(base.reducers.states, "pi-legion.phase-stall"),
						"OMP_TEST_RESUME_EXTENSIONS must load the real pi-legion reducer",
					).toBe(true);
					expect(
						base.carried.some(
							item => item.entry.type === "custom" && item.entry.customType === "legion-phase-stall",
						),
					).toBe(false);
					const state = decodeReducerState(base.reducers, "pi-legion.phase-stall");
					expect(isRecord(state) && isRecord(state.record) && state.record.lastMessage).toBe(text);
					const store = await seededStore(kind.kind, kind.url, data.bytes);
					await joinMask(dir, QUOTED);
					const manager = await openManager(store.target, store.storage, dir, configuration);
					expect(manager.isHistoryLoaded()).toBe(false);
					const before = SessionManager.storeMaskRecordOmissions["base-state-literal"];
					const kept = manager.appendMessage(user("kept after the phase-stall message"));
					const id = manager.appendCompaction("phase-stall summary", undefined, kept, 100);
					await manager.flush();
					expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
					expect(SessionManager.storeMaskRecordOmissions["base-state-literal"]).toBe(before + 1);
					await manager.close();
					await fullParity(store.target, store.storage, dir, configuration, true);
				},
				120_000,
			);
		}

		it("rebuilds a rejected regex-rule base only after a full open, then resumes partially with the full open's answers", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			await refreshMaskSources(dir, `${plainYml(SECRET)}\n- type: regex\n  content: '[0-9a-f]{64}'\n`);
			const partial = await openManager(store.target, store.storage, dir, configuration);
			expect(partial.isHistoryLoaded()).toBe(false);
			const kept = partial.appendMessage(user("kept after the changed regex list"));
			const omitted = partial.appendCompaction("summary under new regex rules", undefined, kept, 100);
			await partial.flush();
			expect(record((await store.storage.readText(store.target))!, omitted).resume).toBeUndefined();
			await partial.close();
			const whole = await fullParity(store.target, store.storage, dir, configuration, true);
			const before = SessionManager.storeMaskRecordFallbacks["base-rule-changed"];
			const next = whole.appendMessage(user("kept after the full open"));
			const recovered = whole.appendCompaction("summary rebuilt from init", undefined, next, 100);
			await whole.flush();
			expect(record((await store.storage.readText(store.target))!, recovered).resume).toBeDefined();
			expect(SessionManager.storeMaskRecordFallbacks["base-rule-changed"]).toBe(before + 1);
			await whole.close();
			await fullParity(store.target, store.storage, dir, configuration, false);
		}, 120_000);

		it("keeps a record after a loaded result receives two shake-style patches containing an already held literal", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await patchSeed(dir, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			const before = { ...SessionManager.storeMaskPatchChecks };
			await manager.patchEntries([
				{
					entryId: data.target,
					message: { content: [{ type: "text", text: `kept by the first elide pass ${SECRET}` }] },
				},
			]);
			await manager.patchEntries([
				{
					entryId: data.target,
					message: { content: [{ type: "text", text: `kept by the second elide pass ${SECRET}` }] },
				},
			]);
			expect(SessionManager.storeMaskPatchChecks.tests).toBe(before.tests + 1);
			const kept = manager.appendMessage(user("kept after two loaded-target patches"));
			const id = manager.appendCompaction("patched-target summary", undefined, kept, 100);
			await manager.flush();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, id).resume).toBeDefined();
			noRaw(stored);
			noRawRecords(stored);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, false);
		}, 120_000);

		it("omits a patched loaded result when a value joins the mask after its patch was stored", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await patchSeed(dir, configuration, JOINED);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			await manager.patchEntries([
				{
					entryId: data.target,
					message: { content: [{ type: "text", text: `kept before rotation ${SECRET}` }] },
				},
			]);
			await joinMask(dir);
			const before = SessionManager.storeMaskRecordOmissions["written-entry-epoch"];
			const kept = manager.appendMessage(user("kept after the patch epoch changed"));
			const id = manager.appendCompaction("stale-patch summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before + 1);
			await manager.close();
			const reopened = await fullParity(store.target, store.storage, dir, configuration, true);
			expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(JOINED);
		}, 120_000);

		it("does not stamp a loaded target as current when an untouched old field holds a later-joined literal", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await patchSeed(dir, configuration, JOINED);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			await joinMask(dir);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			const before = SessionManager.storeMaskRecordOmissions["patch-source-changed"];
			await manager.patchEntries([
				{
					entryId: data.target,
					message: { content: [{ type: "text", text: `a different field was elided ${SECRET}` }] },
				},
			]);
			const kept = manager.appendMessage(user("kept after the unsafe patch source"));
			const id = manager.appendCompaction("old-field summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["patch-source-changed"]).toBe(before + 1);
			await manager.close();
			const reopened = await fullParity(store.target, store.storage, dir, configuration, true);
			expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(JOINED);
		}, 120_000);

		it("keeps the loaded masked base when masking is switched off before compaction", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			expect(manager.isHistoryLoaded()).toBe(false);
			const before = omissions();
			cfgSecretsMaskSessionStore.override(configuration, false);
			const kept = manager.appendMessage(user("kept after switching masking off"));
			const id = manager.appendCompaction("unmasked summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeDefined();
			expect(omissions()).toBe(before);
			await manager.close();
			await fullParity(store.target, store.storage, dir, configuration, false);
		}, 120_000);

		for (const masking of [true, false]) {
			// If this regresses, a resume starts from a record an earlier build wrote without its rule identity: its to-do
			// state holds the marker that build's mask wrote, while the older stored line, and a full open, hold the value.
			it(`refuses a pre-check masked record without storeMaskRules with masking ${masking ? "on" : "off"}, and answers from the stored lines as a full open does`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seed(dir, configuration, { raw: true });
				const marker = "[REDACTED:secrets.yml:global#2]";
				const legacy = dir.join("pre-check-record.jsonl");
				await Bun.write(legacy, data.bytes);
				// As the earlier build wrote it: the copies masked under a mask that held JOINED, and no rule identity.
				await rewriteCompaction(legacy, data.compaction!, entry => {
					const resume = entry.resume!;
					const todo = JSON.stringify(decodeReducerState(resume.reducers, todoReducer.id));
					expect(todo).toContain(JOINED);
					resume.reducers.states[todoReducer.id] = encodeReducerState(JSON.parse(todo.replaceAll(JOINED, marker)));
					Reflect.deleteProperty(resume, "storeMaskRules");
				});
				const bytes = await Bun.file(legacy).bytes();
				const text = new TextDecoder().decode(bytes);
				const compaction = record(text, data.compaction!);
				expect(compaction.resume).toBeDefined();
				expect(Object.hasOwn(compaction.resume!, "storeMaskRules")).toBe(false);
				expect(JSON.stringify(decodeReducerState(compaction.resume!.reducers, todoReducer.id))).toContain(marker);
				const todoLine = rows(text).find(entry => entry.type === "custom" && entry.customType === "user_todo_edit");
				expect(JSON.stringify(todoLine)).toContain(JOINED);
				const store = await seededStore(kind.kind, kind.url, bytes);
				// The mask the earlier build wrote the record under; it never rewrote the older line.
				await joinMask(dir);
				cfgSecretsMaskSessionStore.override(configuration, masking);
				const reopened = await fullParity(store.target, store.storage, dir, configuration, true);
				const sessionId = reopened.getSessionId();
				expect(readResumeRecord(compaction, sessionId, { deferDeclarations: true })).toBeUndefined();
				expect(readResumeRecord(compaction, sessionId)).toBeUndefined();
				expect(reopened.isHistoryLoaded()).toBe(true);
				expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(JOINED);
			}, 120_000);
		}

		for (const change of ["runtime cwd", "recorded cwd", "setting off", "setting on"] as const) {
			it(`omits a record after ${change} changes its snapshot without rewriting the older lines`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seed(dir, configuration, { record: false });
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				const manager = await openManager(store.target, store.storage, dir, configuration);
				const other = dir.join("other-cwd");
				await Bun.write(path.join(other, ".omp", "secrets.yml"), plainYml(JOINED));
				if (change === "recorded cwd") manager.setCwdWithoutRelocation(other);
				if (change === "setting on") cfgSecretsMaskSessionStore.override(configuration, false);
				manager.appendMessage(user("written under the previous snapshot"));
				await manager.flush();
				const before = SessionManager.storeMaskRecordOmissions["written-entry-epoch"];
				if (change === "runtime cwd") manager.setCwdWithoutRelocation(other);
				if (change === "recorded cwd") manager.adoptRecordedCwd();
				if (change === "setting off") cfgSecretsMaskSessionStore.override(configuration, false);
				if (change === "setting on") cfgSecretsMaskSessionStore.override(configuration, true);
				const kept = manager.appendMessage(user("kept after the snapshot changed"));
				const id = manager.appendCompaction("snapshot-change summary", undefined, kept, 100);
				await manager.flush();
				expect(record((await store.storage.readText(store.target))!, id).resume).toBeUndefined();
				expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before + 1);
				await manager.close();
				await fullParity(store.target, store.storage, dir, configuration, true);
			}, 120_000);
		}

		it("persisted moveTo masks destination storage, drops its loaded record, then writes a fresh record with full-open parity", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration, { raw: true });
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			const destination = dir.join("moved-cwd");
			await Bun.write(path.join(destination, ".omp", "secrets.yml"), plainYml(JOINED));
			const before = SessionManager.storeMaskRecordOmissions["rewrite-epoch"];
			// Keep SQL's disposable session key tree inside its own namespace.
			await manager.moveTo(destination, path.join(path.dirname(store.target), "moved"));
			const file = manager.getSessionFile()!;
			const rewritten = (await store.storage.readText(file))!;
			expect(record(rewritten, data.compaction!).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["rewrite-epoch"]).toBe(before + 1);
			noRaw(rewritten);
			const kept = manager.appendMessage(user("kept at destination"));
			const id = manager.appendCompaction("destination summary", undefined, kept, 100);
			await manager.flush();
			expect(record((await store.storage.readText(file))!, id).resume).toBeDefined();
			await manager.close();
			await fullParity(file, store.storage, dir, configuration, false);
		}, 120_000);

		for (const holder of ["left", "entered"] as const) {
			it(`drops the record this process built where a move to another project changes a line it folded, with the value held only by the project ${holder}`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seed(dir, configuration, { record: false });
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				const manager = await openManager(store.target, store.storage, dir, configuration);
				const destination = dir.join("moved-cwd");
				const holding = holder === "left" ? manager.getCwd() : destination;
				await Bun.write(path.join(holding, ".omp", "secrets.yml"), plainYml(JOINED));
				await Promise.resolve();
				setSystemTime(new Date(Date.now() + 60_001));
				manager.appendMessage({
					role: "toolResult",
					toolCallId: "moved",
					toolName: "read",
					content: [{ type: "text", text: `output ${JOINED}` }],
					isError: false,
					timestamp: Date.now(),
				});
				const kept = manager.appendMessage(user("kept before the move"));
				const id = manager.appendCompaction("summary before the move", undefined, kept, 100);
				await manager.flush();
				const written = (await store.storage.readText(store.target))!;
				expect(written.includes(JOINED)).toBe(holder === "entered");
				expect(record(written, id).resume).toBeDefined();
				const before = SessionManager.storeMaskRecordOmissions["rewrite-epoch"];
				// Keep SQL's disposable session key tree inside its own namespace.
				await manager.moveTo(destination, path.join(path.dirname(store.target), "moved"));
				const file = manager.getSessionFile()!;
				const rewritten = (await store.storage.readText(file))!;
				expect(record(rewritten, id).resume).toBeUndefined();
				expect(SessionManager.storeMaskRecordOmissions["rewrite-epoch"]).toBe(before + 1);
				await manager.close();
				const reopened = await fullParity(file, store.storage, dir, configuration, true);
				expect(reopened.readReducer(newestResultReducer)).toBe(
					`output ${holder === "left" ? JOINED : "[REDACTED:secrets.yml:project#1]"}`,
				);
			}, 120_000);
		}

		it("lazy moveTo drops a pre-move compaction record on materialization, writes a fresh post-move record, stores no raw values, and keeps full-open parity", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			await declareResumeExtensions(dir.path());
			const store = await memoryWindowStore(kind.kind, kind.url);
			cleanup.push(() => store.close());
			const manager = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "lazy-move-source"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(manager, dir, configuration);
			cleanup.push(() => manager.close());
			// No ensureOnDisk() and no assistant message: nothing is on disk, so moveTo takes its lazy branch.
			manager.appendModelChange("anthropic/claude-sonnet-4-6");
			for (let index = 0; index < 4; index++) manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			manager.appendCustomEntry("user_todo_edit", {
				phases: [{ name: JOINED, tasks: [{ content: `keep the task ${SECRET}`, status: "pending" }] }],
			});
			const keptBefore = manager.appendMessage(user("kept before the lazy move"));
			const beforeId = manager.appendCompaction("summary before the lazy move", undefined, keptBefore, 100);
			const built = manager.getEntry(beforeId);
			expect(built?.type === "compaction" ? built.resume : undefined).toBeDefined();
			const oldFile = manager.getSessionFile()!;
			expect(await store.storage.exists(oldFile)).toBe(false);
			const destination = dir.join("lazy-moved-cwd");
			await Bun.write(path.join(destination, ".omp", "secrets.yml"), plainYml(JOINED));
			// Keep SQL's disposable session key tree inside its own namespace.
			await manager.moveTo(destination, path.join(path.dirname(store.target), "lazy-moved"));
			const file = manager.getSessionFile()!;
			// Still not on disk: the move took the lazy branch, not the rewrite at the destination.
			expect(await store.storage.exists(file)).toBe(false);
			manager.appendMessage(assistant("answer at the destination", "anthropic", "claude-sonnet-4-6"));
			const keptAfter = manager.appendMessage(user("kept after the lazy move"));
			await manager.flush();
			const afterId = manager.appendCompaction("summary after the lazy move", undefined, keptAfter, 100);
			await manager.flush();
			await manager.close();
			const stored = (await store.storage.readText(file))!;
			expect(record(stored, beforeId).resume).toBeUndefined();
			expect(record(stored, afterId).resume).toBeDefined();
			noRaw(stored);
			noRawRecords(stored);
			// The header names the destination, so the reopen masks with its project secrets as the writer did.
			await fullParity(file, store.storage, dir, configuration, false);
		}, 120_000);

		it("keeps a stable-mask record through elision, a compaction stamp, usage completion, migrated entries and both carried-entry sources", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const before = omissions();
			const data = await seed(dir, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const partial = await openManager(store.target, store.storage, dir, configuration);
			await partial.patchEntries([{ entryId: data.kept, message: { content: "elided stored request" } }]);
			await partial.patchEntries([
				{ entryId: data.compaction!, entry: { warning: "compaction reached its bound" } },
			]);
			const kept = partial.appendMessage(user("kept after the elide and stamp"));
			const storedCopy = partial.appendCompaction("stable composed summary", undefined, kept, 100);
			await partial.flush();
			expect(record((await store.storage.readText(store.target))!, storedCopy).resume).toBeDefined();
			await partial.loadHistory();
			const next = partial.appendMessage(user("kept with a held carried source"));
			const heldCopy = partial.appendCompaction("stable held summary", undefined, next, 100);
			await partial.flush();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, heldCopy).resume).toBeDefined();
			expect(record(stored, heldCopy).resume!.carried.some(item => item.entry.id === data.carried)).toBe(true);
			noRawRecords(stored);
			await partial.close();
			const prior = await fullParity(store.target, store.storage, dir, configuration, false);
			await prior.close();
			// A genuinely old header and hookMessage exercise the loader's migration, not a modified logical object.
			const old = rows(withoutResumeRecords(data.bytes));
			const header = old.find(entry => entry.type === "session")!;
			if (header.type !== "session") throw new Error("Expected the header");
			header.version = 2;
			const incomplete = old.find(entry => entry.type === "message" && entry.message.role === "assistant");
			if (incomplete?.type !== "message" || incomplete.message.role !== "assistant") {
				throw new Error("Expected an older reply whose usage the loader can complete");
			}
			Object.assign(incomplete.message.usage, { cacheRead: undefined, totalTokens: undefined });
			const last = old.at(-1)!;
			const hook = {
				type: "message",
				id: "legacy-hook-message",
				parentId: last.id,
				timestamp: last.timestamp,
				message: {
					role: "hookMessage",
					customType: "test.store-mask.legacy",
					content: "legacy note",
					display: false,
					timestamp: Date.now(),
				},
			};
			await store.storage.writeText(
				store.target,
				`${old.map(entry => JSON.stringify(entry)).join("\n")}\n${JSON.stringify(hook)}\n`,
			);
			const migrated = await openManager(store.target, store.storage, dir, configuration);
			const migratedHook = migrated.getEntry(hook.id);
			expect(migratedHook?.type === "message" && migratedHook.message.role).toBe("custom");
			const completed = migrated.getEntry(incomplete.id);
			expect(
				completed?.type === "message" &&
					completed.message.role === "assistant" &&
					Number.isFinite(completed.message.usage.cacheRead),
			).toBe(true);
			const tail = migrated.appendMessage(user("kept after migration"));
			const id = migrated.appendCompaction("migration summary", undefined, tail, 100);
			await migrated.flush();
			expect(record((await store.storage.readText(store.target))!, id).resume).toBeDefined();
			await migrated.close();
			await fullParity(store.target, store.storage, dir, configuration, false);
			const omitted = omissions() - before;
			generated.stableSessions++;
			generated.stableOmissions += omitted;
			expect(omitted).toBe(0);
		}, 120_000);

		for (const masking of [true, false]) {
			// Prevents a restored unchanged-journal clone from needlessly dropping resume records under either masking setting.
			it(`keeps the record of an unchanged-journal clone with masking ${masking ? "on" : "off"}`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seed(dir, configuration);
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				if (!masking) cfgSecretsMaskSessionStore.override(configuration, false);
				const source = await openManager(store.target, store.storage, dir, configuration);
				expect(source.isHistoryLoaded()).toBe(false);
				const before = omissions();
				const clone = source.cloneCurrentSession();
				cleanup.push(() => clone.close());
				const kept = clone.appendMessage(user("kept in unchanged-journal clone"));
				const id = clone.appendCompaction("unchanged-journal clone summary", undefined, kept, 100);
				await clone.flush();
				await clone.close();
				await source.close();
				const stored = (await store.storage.readText(store.target))!;
				expect(record(stored, id).resume).toBeDefined();
				expect(omissions()).toBe(before);
				await fullParity(store.target, store.storage, dir, configuration, false);
			}, 120_000);
		}

		// Prevents a failed session switch rollback under masking off from needlessly marking loaded entries stale.
		it("keeps producing resume records after a failed resume switch rollback with masking off", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			const data = await seed(dir, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			cfgSecretsMaskSessionStore.override(configuration, false);
			const manager = await openManager(store.target, store.storage, dir, configuration);
			await manager.loadHistory();
			const snapshot = manager.captureState();
			const malformedTarget = path.join(path.dirname(store.target), "malformed-resume-target.jsonl");
			await store.storage.writeText(malformedTarget, '{"type":"message","id":"bad-no-header"}\n');
			await store.storage.drain(malformedTarget);
			await expect(manager.setSessionFile(malformedTarget)).rejects.toThrow(/header/i);
			manager.restoreState(snapshot);
			const before = omissions();
			const kept = manager.appendMessage(user("kept after failed resume rollback"));
			const id = manager.appendCompaction("failed-resume rollback summary", undefined, kept, 100);
			await manager.flush();
			await manager.close();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, id).resume).toBeDefined();
			expect(omissions()).toBe(before);
			await fullParity(store.target, store.storage, dir, configuration, false);
		}, 120_000);

		// A rollback over a body that changed since the capture (an equal-length masked rewrite) owes the file whole: the
		// next write republishes it under the mask in force instead of appending past a body the rollback does not hold.
		for (const masked of [false, true]) {
			it(`republishes whole under the mask in force after an equal-length rewrite between capture and restore, with masking ${masked ? "on" : "off"} at the republish`, async () => {
				expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
				const dir = directory();
				const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
				await declareResumeExtensions(dir.path());
				const store = await memoryWindowStore(kind.kind, kind.url);
				cleanup.push(() => store.close());
				cfgSecretsMaskSessionStore.override(configuration, false);
				const manager = SessionManager.create(
					dir.path(),
					path.join(path.dirname(store.target), `provenance-case1-${masked ? "on" : "off"}`),
					store.storage,
					{ suppressBreadcrumb: true },
				);
				bind(manager, dir, configuration);
				cleanup.push(() => manager.close());
				manager.appendModelChange("anthropic/claude-sonnet-4-6");
				await manager.ensureOnDisk();
				for (let index = 0; index < 4; index++) {
					manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
				}
				manager.appendCustomEntry("user_todo_edit", {
					phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
				});
				for (let turn = 1; turn <= 3; turn++) {
					manager.appendMessage(user(`case1 question ${turn}`));
					manager.appendMessage(assistant(`case1 answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
				}
				await manager.flush();
				const file = manager.getSessionFile()!;
				const beforeText = (await store.storage.readText(file))!;
				expect(beforeText).toContain(EQUAL_LENGTH_SECRET);

				const snapshot = manager.captureState();
				cfgSecretsMaskSessionStore.override(configuration, true);
				await manager.rewriteEntries();
				const afterText = (await store.storage.readText(file))!;
				expect(afterText).not.toContain(EQUAL_LENGTH_SECRET);
				expect(afterText).toContain(GLOBAL_YML_MARKER);
				expect(Buffer.byteLength(afterText, "utf8")).toBe(Buffer.byteLength(beforeText, "utf8"));

				manager.restoreState(snapshot);
				cfgSecretsMaskSessionStore.override(configuration, masked);
				const kept = manager.appendMessage(user("kept after equal-length rewrite"));
				const since = { ...SessionManager.storeMaskRecordOmissions };
				const id = manager.appendCompaction("equal-length stale restore summary", undefined, kept, 100);
				await manager.flush();

				const stored = (await store.storage.readText(file))!;
				// With masking off only a whole republish writes the older to-do unmasked again; with it on the value
				// stays masked anywhere on disk.
				expect(storedTodoName(stored)).toBe(masked ? GLOBAL_YML_MARKER : EQUAL_LENGTH_SECRET);
				if (masked) expect(stored).not.toContain(EQUAL_LENGTH_SECRET);
				const reopened = await recordParity(
					file,
					store.storage,
					dir,
					configuration,
					id,
					afterRollback(store.storage),
					since,
				);
				expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(
					masked ? GLOBAL_YML_MARKER : EQUAL_LENGTH_SECRET,
				);
				await nextCompactionKeepsRecord(manager, store.storage, dir, configuration);
				await manager.close();
			}, 120_000);
		}

		// Prevents a clone whose captured entry epoch still equals its current mask epoch from trusting a journal rewritten by its source.
		it("omits a clone's record after the source rewrites the journal even when captured epoch equals current mask epoch", async () => {
			expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
			const dir = directory();
			const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
			await declareResumeExtensions(dir.path());
			const store = await memoryWindowStore(kind.kind, kind.url);
			cleanup.push(() => store.close());
			cfgSecretsMaskSessionStore.override(configuration, false);
			const source = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "provenance-case2a"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(source, dir, configuration);
			cleanup.push(() => source.close());
			source.appendModelChange("anthropic/claude-sonnet-4-6");
			await source.ensureOnDisk();
			for (let index = 0; index < 4; index++) {
				source.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			}
			source.appendCustomEntry("user_todo_edit", {
				phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
			});
			for (let turn = 1; turn <= 3; turn++) {
				source.appendMessage(user(`case2a question ${turn}`));
				source.appendMessage(assistant(`case2a answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			await source.flush();
			const file = source.getSessionFile()!;
			const beforeText = (await store.storage.readText(file))!;

			const clone = source.cloneCurrentSession();
			cleanup.push(() => clone.close());
			cfgSecretsMaskSessionStore.override(configuration, true);
			await source.rewriteEntries();
			const afterText = (await store.storage.readText(file))!;
			expect(afterText).not.toContain(EQUAL_LENGTH_SECRET);
			expect(afterText).toContain(GLOBAL_YML_MARKER);
			expect(Buffer.byteLength(afterText, "utf8")).toBe(Buffer.byteLength(beforeText, "utf8"));

			// Switch masking back off so the clone's current epoch (0) matches its captured entry epoch (0).
			cfgSecretsMaskSessionStore.override(configuration, false);
			const logged = logs();
			const beforeOmitted = SessionManager.storeMaskRecordOmissions["restored-provenance"];
			const kept = clone.appendMessage(user("kept in clone after source rewrite"));
			const id = clone.appendCompaction("clone after source rewrite summary", undefined, kept, 100);
			await clone.flush();
			await clone.close();
			await source.close();

			const stored = (await store.storage.readText(file))!;
			expect(record(stored, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["restored-provenance"]).toBe(beforeOmitted + 1);
			const warnings = logged[0]!.mock.calls.map(call => String(call[0]));
			expect(warnings.some(message => message.includes("store mask changed"))).toBe(false);
			expect(warnings.some(message => message.includes("restored journal provenance is unverified"))).toBe(true);
			noRawRecords(stored, [EQUAL_LENGTH_SECRET]);
			const reopened = await fullParity(file, store.storage, dir, configuration, true);
			expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(GLOBAL_YML_MARKER);
		}, 120_000);

		// Prevents a clone sharing entry references from folding a target mutated in place by its source's patchEntries under the same epoch.
		it("omits a clone's record after the source patches a shared entry in place under the same mask epoch", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			await declareResumeExtensions(dir.path());
			// SQL storage recovers the queued size conflict caused by the source's patch only when it claims sessions.
			const store = await memoryWindowStore(kind.kind, kind.url, { claims: true });
			cleanup.push(() => store.close());
			const source = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "provenance-case2b"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(source, dir, configuration);
			cleanup.push(() => source.close());
			source.appendModelChange("anthropic/claude-sonnet-4-6");
			await source.ensureOnDisk();
			for (let index = 0; index < 4; index++) {
				source.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			}
			const target = source.appendCustomMessageEntry(CARRIED, `original message ${SECRET}`, false, {
				kept: SECRET,
			});
			for (let turn = 1; turn <= 3; turn++) {
				source.appendMessage(user(`case2b question ${turn}`));
				source.appendMessage(assistant(`case2b answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			const kept = source.appendMessage(user("kept before source patch"));
			await source.flush();
			const file = source.getSessionFile()!;

			const clone = source.cloneCurrentSession();
			cleanup.push(() => clone.close());
			await source.patchEntries([{ entryId: target, entry: { content: "patched by source" } }]);

			const logged = logs();
			const beforeOmitted = SessionManager.storeMaskRecordOmissions["restored-provenance"];
			const id = clone.appendCompaction("clone after source patch summary", undefined, kept, 100);
			const built = clone.getEntry(id);
			expect(built?.type === "compaction" ? built.resume : "missing").toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["restored-provenance"]).toBe(beforeOmitted + 1);
			const warnings = logged[0]!.mock.calls.map(call => String(call[0]));
			expect(warnings.some(message => message.includes("store mask changed"))).toBe(false);
			expect(warnings.some(message => message.includes("restored journal provenance is unverified"))).toBe(true);

			await clone.flush();
			await clone.close();
			await source.close();

			const stored = (await store.storage.readText(file))!;
			expect(record(stored, id).resume).toBeUndefined();
			noRawRecords(stored, [SECRET]);
			const reopened = await fullParity(file, store.storage, dir, configuration, true);
			const restored = reopened.getEntry(target);
			expect(restored?.type === "custom_message" ? restored.content : undefined).toBe("patched by source");
			expect(restored?.type === "custom_message" ? restored.details : undefined).toEqual({
				kept: GLOBAL_YML_MARKER,
			});
		}, 120_000);

		// Prevents a clone captured while an atomic rewrite is still pending from writing a stale record; once the rewrite
		// lands, a restore of that capture is a rollback over a changed body, which the next write republishes whole.
		it("omits a clone's record during a pending atomic rewrite, and republishes whole under the mask in force after restoring its capture", async () => {
			expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
			const dir = directory();
			const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
			await declareResumeExtensions(dir.path());
			const store = await memoryWindowStore(kind.kind, kind.url);
			cleanup.push(() => store.close());
			cfgSecretsMaskSessionStore.override(configuration, false);
			const source = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "provenance-case3a"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(source, dir, configuration);
			cleanup.push(() => source.close());
			source.appendModelChange("anthropic/claude-sonnet-4-6");
			await source.ensureOnDisk();
			for (let index = 0; index < 4; index++) {
				source.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			}
			source.appendCustomEntry("user_todo_edit", {
				phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
			});
			for (let turn = 1; turn <= 3; turn++) {
				source.appendMessage(user(`case3a question ${turn}`));
				source.appendMessage(assistant(`case3a answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			const kept = source.appendMessage(user("kept before pending rewrite"));
			await source.flush();
			const file = source.getSessionFile()!;

			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			// Reverse cleanup releases the rewrite before source.close() waits on it if a pending-window assertion fails.
			cleanup.push(() => release.resolve());
			let parked = false;
			if (store.storage.writeLinesAtomic) {
				const original = store.storage.writeLinesAtomic.bind(store.storage);
				vi.spyOn(store.storage, "writeLinesAtomic").mockImplementation(async (fpath, lines, options) => {
					if (!parked && fpath === file) {
						parked = true;
						started.resolve();
						await release.promise;
					}
					return original(fpath, lines, options);
				});
			} else {
				const original = store.storage.writeTextAtomic.bind(store.storage);
				vi.spyOn(store.storage, "writeTextAtomic").mockImplementation(async (fpath, content, options) => {
					if (!parked && fpath === file) {
						parked = true;
						started.resolve();
						await release.promise;
					}
					return original(fpath, content, options);
				});
			}

			cfgSecretsMaskSessionStore.override(configuration, true);
			const rewriting = source.rewriteEntries();
			await started.promise;

			// Switch masking off while the rewrite is still pending so epoch (0) matches the captured entries.
			cfgSecretsMaskSessionStore.override(configuration, false);
			const capturedDuringRewrite = source.captureState();
			const pendingClone = source.cloneCurrentSession({ persist: false });
			cleanup.push(() => pendingClone.close());
			const logged = logs();
			const beforePending = SessionManager.storeMaskRecordOmissions["restored-provenance"];
			const pendingId = pendingClone.appendCompaction("compaction while rewrite pending", undefined, kept, 100);
			const pendingEntry = pendingClone.getEntry(pendingId);
			expect(pendingEntry?.type === "compaction" ? pendingEntry.resume : "missing").toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["restored-provenance"]).toBe(beforePending + 1);
			const pendingWarnings = logged[0]!.mock.calls.map(call => String(call[0]));
			expect(pendingWarnings.some(message => message.includes("store mask changed"))).toBe(false);
			expect(pendingWarnings.some(message => message.includes("restored journal provenance is unverified"))).toBe(
				true,
			);

			release.resolve();
			await rewriting;

			source.restoreState(capturedDuringRewrite);
			const since = { ...SessionManager.storeMaskRecordOmissions };
			// Made before any write after the restore: no republish has landed yet, on any store.
			const afterId = source.appendCompaction("compaction after rewrite release", undefined, kept, 100);
			await source.flush();
			await pendingClone.close();

			const stored = (await store.storage.readText(file))!;
			// The rewrite masked the body after the capture; only a whole republish under masking off unmasks the to-do.
			expect(storedTodoName(stored)).toBe(EQUAL_LENGTH_SECRET);
			const reopened = await recordParity(
				file,
				store.storage,
				dir,
				configuration,
				afterId,
				"restored-provenance",
				since,
			);
			expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(EQUAL_LENGTH_SECRET);
			await nextCompactionKeepsRecord(source, store.storage, dir, configuration);
			await source.close();
		}, 120_000);

		// If this regresses, a compaction appended while this manager's own whole rewrite at another mask epoch is still
		// pending folds the pre-rewrite lines into a record stored after the rewritten body, holding what the body masks.
		it.skipIf(kind.kind === "file")(
			"omits a record built while its own pending whole rewrite writes another mask epoch, though every pre-cut line matches the current one",
			async () => {
				expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
				const dir = directory();
				const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
				await declareResumeExtensions(dir.path());
				const store = await memoryWindowStore(kind.kind, kind.url);
				cleanup.push(() => store.close());
				// SQLite, PostgreSQL and MariaDB queue the publish: the rewrite stays pending after serializing its body.
				expect(store.storage.defersSyncPublish).toBe(true);
				cfgSecretsMaskSessionStore.override(configuration, false);
				const manager = SessionManager.create(
					dir.path(),
					path.join(path.dirname(store.target), "pending-whole-epoch"),
					store.storage,
					{ suppressBreadcrumb: true },
				);
				bind(manager, dir, configuration);
				cleanup.push(() => manager.close());
				manager.appendModelChange("anthropic/claude-sonnet-4-6");
				await manager.ensureOnDisk();
				for (let index = 0; index < 4; index++) {
					manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
				}
				manager.appendCustomEntry("user_todo_edit", {
					phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
				});
				for (let turn = 1; turn <= 3; turn++) {
					manager.appendMessage(user(`pending whole question ${turn}`));
					manager.appendMessage(assistant(`pending whole answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
				}
				const kept = manager.appendMessage(user("kept before the pending rewrite"));
				await manager.flush();
				const file = manager.getSessionFile()!;
				expect((await store.storage.readText(file))!).toContain(EQUAL_LENGTH_SECRET);

				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				// Reverse cleanup releases the rewrite before manager.close() waits on it if an assertion fails.
				cleanup.push(() => release.resolve());
				const writeLinesAtomic = store.storage.writeLinesAtomic?.bind(store.storage);
				if (!writeLinesAtomic) throw new Error("Expected the store's streaming atomic write");
				let parked = false;
				vi.spyOn(store.storage, "writeLinesAtomic").mockImplementation(async (fpath, lines, options) => {
					if (!parked && fpath === file) {
						parked = true;
						started.resolve();
						await release.promise;
					}
					return writeLinesAtomic(fpath, lines, options);
				});

				// Masking on: the rewrite serializes its body at this epoch, then parks before publishing it.
				cfgSecretsMaskSessionStore.override(configuration, true);
				const rewriting = manager.rewriteEntries();
				await started.promise;
				// Masking off: the current epoch is again the one every pre-cut line was written at.
				cfgSecretsMaskSessionStore.override(configuration, false);
				const before = SessionManager.storeMaskRecordOmissions["written-entry-epoch"];
				const id = manager.appendCompaction("summary while the rewrite is pending", undefined, kept, 100);

				release.resolve();
				await rewriting;
				await manager.flush();
				await manager.close();

				const stored = (await store.storage.readText(file))!;
				expect(record(stored, id).resume).toBeUndefined();
				expect(SessionManager.storeMaskRecordOmissions["written-entry-epoch"]).toBe(before + 1);
				noRaw(stored, [EQUAL_LENGTH_SECRET]);
				noRawRecords(stored, [EQUAL_LENGTH_SECRET]);
				const reopened = await fullParity(file, store.storage, dir, configuration, true);
				expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(GLOBAL_YML_MARKER);
			},
			120_000,
		);

		// Prevents a manager left in restored state after a failed final rollbackMove rewrite from trusting its stale snapshot.
		it("omits a record after rollbackMove fails its final rewrite", async () => {
			expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
			const dir = directory();
			const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
			await declareResumeExtensions(dir.path());
			const store = await memoryWindowStore(kind.kind, kind.url);
			cleanup.push(() => store.close());
			cfgSecretsMaskSessionStore.override(configuration, false);
			const manager = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "provenance-case3b-src"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(manager, dir, configuration);
			cleanup.push(() => manager.close());
			manager.appendModelChange("anthropic/claude-sonnet-4-6");
			await manager.ensureOnDisk();
			for (let index = 0; index < 4; index++) {
				manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			}
			manager.appendCustomEntry("user_todo_edit", {
				phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
			});
			for (let turn = 1; turn <= 3; turn++) {
				manager.appendMessage(user(`case3b question ${turn}`));
				manager.appendMessage(assistant(`case3b answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			const kept = manager.appendMessage(user("kept before moveTo"));
			await manager.flush();
			const originalFile = manager.getSessionFile()!;
			const snapshot = manager.captureState();

			cfgSecretsMaskSessionStore.override(configuration, true);
			await manager.moveTo(
				dir.join("case3b-moved-cwd"),
				path.join(path.dirname(store.target), "provenance-case3b-moved"),
			);

			// Allow the inverse moveTo rewrite (#1), then fail rollbackMove's final rewrite (#2) after restoreState.
			let rollbackRewrites = 0;
			const rewriteSpy = store.storage.writeLinesAtomic
				? (() => {
						const original = store.storage.writeLinesAtomic.bind(store.storage);
						return vi
							.spyOn(store.storage, "writeLinesAtomic")
							.mockImplementation(async (fpath, lines, options) => {
								rollbackRewrites++;
								if (rollbackRewrites === 2) throw new Error("EIO: synthetic rollback final rewrite failure");
								return original(fpath, lines, options);
							});
					})()
				: (() => {
						const original = store.storage.writeTextAtomic.bind(store.storage);
						return vi
							.spyOn(store.storage, "writeTextAtomic")
							.mockImplementation(async (fpath, content, options) => {
								rollbackRewrites++;
								if (rollbackRewrites === 2) throw new Error("EIO: synthetic rollback final rewrite failure");
								return original(fpath, content, options);
							});
					})();

			await expect(manager.rollbackMove(snapshot)).rejects.toThrow(/synthetic rollback final rewrite failure/);
			expect(rollbackRewrites).toBe(2);
			rewriteSpy.mockRestore();

			cfgSecretsMaskSessionStore.override(configuration, false);
			const logged = logs();
			const beforeOmitted = SessionManager.storeMaskRecordOmissions["restored-provenance"];
			const id = manager.appendCompaction("compaction after failed rollback rewrite", undefined, kept, 100);
			await manager.flush();
			await manager.close();

			const stored = (await store.storage.readText(originalFile))!;
			expect(record(stored, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["restored-provenance"]).toBe(beforeOmitted + 1);
			const warnings = logged[0]!.mock.calls.map(call => String(call[0]));
			expect(warnings.some(message => message.includes("store mask changed"))).toBe(false);
			expect(warnings.some(message => message.includes("restored journal provenance is unverified"))).toBe(true);
			noRawRecords(stored, [EQUAL_LENGTH_SECRET]);
			await fullParity(originalFile, store.storage, dir, configuration, true);
		}, 120_000);

		// Proves a corrective rewriteEntries() restores provenance trust without restarting the manager.
		it("restores resume record production after a corrective rewriteEntries without restarting", async () => {
			expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
			const dir = directory();
			const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
			await declareResumeExtensions(dir.path());
			const store = await memoryWindowStore(kind.kind, kind.url);
			cleanup.push(() => store.close());
			cfgSecretsMaskSessionStore.override(configuration, false);
			const manager = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "provenance-case4"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(manager, dir, configuration);
			cleanup.push(() => manager.close());
			manager.appendModelChange("anthropic/claude-sonnet-4-6");
			await manager.ensureOnDisk();
			for (let index = 0; index < 4; index++) {
				manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			}
			manager.appendCustomEntry("user_todo_edit", {
				phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
			});
			for (let turn = 1; turn <= 3; turn++) {
				manager.appendMessage(user(`case4 question ${turn}`));
				manager.appendMessage(assistant(`case4 answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			await manager.flush();
			const file = manager.getSessionFile()!;
			const snapshot = manager.captureState();

			cfgSecretsMaskSessionStore.override(configuration, true);
			await manager.rewriteEntries();
			manager.restoreState(snapshot);
			cfgSecretsMaskSessionStore.override(configuration, false);

			const firstKept = manager.appendMessage(user("kept while provenance is stale"));
			const since = { ...SessionManager.storeMaskRecordOmissions };
			const staleId = manager.appendCompaction("stale compaction", undefined, firstKept, 100);
			await manager.flush();
			// The masked rewrite changed the body after the capture: the next write republished it whole, unmasked.
			expect(storedTodoName((await store.storage.readText(file))!)).toBe(EQUAL_LENGTH_SECRET);
			await recordParity(file, store.storage, dir, configuration, staleId, afterRollback(store.storage), since);
			await nextCompactionKeepsRecord(manager, store.storage, dir, configuration);

			// Corrective rewrite restores trust without restarting or reopening the manager.
			cfgSecretsMaskSessionStore.override(configuration, true);
			await manager.rewriteEntries();
			const beforeRecovered = omissions();
			const recoveredKept = manager.appendMessage(user("kept after corrective rewrite"));
			const recoveredId = manager.appendCompaction("recovered compaction", undefined, recoveredKept, 100);
			await manager.flush();
			await manager.close();

			const stored = (await store.storage.readText(file))!;
			expect(record(stored, recoveredId).resume).toBeDefined();
			expect(omissions()).toBe(beforeRecovered);
			noRawRecords(stored, [EQUAL_LENGTH_SECRET]);
			await fullParity(file, store.storage, dir, configuration, false);
		}, 120_000);

		// Prevents a partial manager with a stale loaded base from persisting a new resume record or reporting a mask-driven fallback.
		it("omits a compaction's record over a stale loaded base without a mask-driven fallback", async () => {
			expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
			const dir = directory();
			const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
			await declareResumeExtensions(dir.path());
			const store = await memoryWindowStore(kind.kind, kind.url);
			cleanup.push(() => store.close());
			const seedManager = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "provenance-base"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(seedManager, dir, configuration);
			cleanup.push(() => seedManager.close());
			seedManager.appendModelChange("anthropic/claude-sonnet-4-6");
			await seedManager.ensureOnDisk();
			for (let index = 0; index < 4; index++) {
				seedManager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			}
			for (let turn = 1; turn <= 3; turn++) {
				seedManager.appendMessage(user(`base question ${turn}`));
				seedManager.appendMessage(assistant(`base answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			const baseKept = seedManager.appendMessage(user("kept at base compaction"));
			const baseId = seedManager.appendCompaction("base compaction summary", undefined, baseKept, 100);
			await seedManager.flush();
			// Append an unmasked equal-length entry after the masked base compaction.
			cfgSecretsMaskSessionStore.override(configuration, false);
			seedManager.appendCustomEntry("user_todo_edit", {
				phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
			});
			const kept = seedManager.appendMessage(user("kept after base compaction"));
			await seedManager.flush();
			const file = seedManager.getSessionFile()!;
			await seedManager.close();

			const beforeText = (await store.storage.readText(file))!;
			expect(record(beforeText, baseId).resume).toBeDefined();
			expect(beforeText).toContain(EQUAL_LENGTH_SECRET);

			const source = await openManager(file, store.storage, dir, configuration);
			expect(source.isHistoryLoaded()).toBe(false);
			const clone = source.cloneCurrentSession();
			cleanup.push(() => clone.close());
			expect(clone.isHistoryLoaded()).toBe(false);

			cfgSecretsMaskSessionStore.override(configuration, true);
			await source.rewriteEntries();
			await source.close();
			const afterText = (await store.storage.readText(file))!;
			expect(record(afterText, baseId).resume).toBeDefined();
			expect(afterText).not.toContain(EQUAL_LENGTH_SECRET);
			expect(afterText).toContain(GLOBAL_YML_MARKER);
			expect(Buffer.byteLength(afterText, "utf8")).toBe(Buffer.byteLength(beforeText, "utf8"));

			cfgSecretsMaskSessionStore.override(configuration, false);
			const logged = logs();
			const beforeOmitted = SessionManager.storeMaskRecordOmissions["restored-provenance"];
			const beforeFallbacks = { ...SessionManager.storeMaskRecordFallbacks };
			const id = clone.appendCompaction("compaction over stale loaded base", undefined, kept, 100);
			await clone.flush();
			await clone.close();
			const stored = (await store.storage.readText(file))!;
			expect(record(stored, id).resume).toBeUndefined();
			expect(SessionManager.storeMaskRecordOmissions["restored-provenance"]).toBe(beforeOmitted + 1);
			expect(SessionManager.storeMaskRecordFallbacks).toEqual(beforeFallbacks);
			const warnings = logged[0]!.mock.calls.map(call => String(call[0]));
			expect(warnings.some(message => message.includes("store mask changed"))).toBe(false);
			expect(warnings.some(message => message.includes("restored journal provenance is unverified"))).toBe(true);
			noRawRecords(stored, [EQUAL_LENGTH_SECRET]);
			const reopened = await fullParity(file, store.storage, dir, configuration, true);
			expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(GLOBAL_YML_MARKER);
		}, 120_000);

		// Prevents overlapping patchEntries calls on disjoint targets in one valid manager from permanently poisoning its provenance.
		it("keeps producing resume records after overlapping patchEntries on disjoint targets", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			await declareResumeExtensions(dir.path());
			const store = await memoryWindowStore(kind.kind, kind.url);
			cleanup.push(() => store.close());
			const manager = SessionManager.create(
				dir.path(),
				path.join(path.dirname(store.target), "provenance-overlap"),
				store.storage,
				{ suppressBreadcrumb: true },
			);
			bind(manager, dir, configuration);
			cleanup.push(() => manager.close());
			manager.appendModelChange("anthropic/claude-sonnet-4-6");
			await manager.ensureOnDisk();
			for (let index = 0; index < 4; index++) {
				manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
			}
			const targetA = manager.appendCustomMessageEntry(CARRIED, `first message ${SECRET}`, false, {
				kept: SECRET,
			});
			const targetB = manager.appendCustomMessageEntry(CARRIED, `second message ${SECRET}`, false, {
				kept: SECRET,
			});
			for (let turn = 1; turn <= 3; turn++) {
				manager.appendMessage(user(`overlap question ${turn}`));
				manager.appendMessage(assistant(`overlap answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			await manager.flush();
			const file = manager.getSessionFile()!;

			await Promise.all([
				manager.patchEntries([{ entryId: targetA, entry: { content: "patched A" } }]),
				manager.patchEntries([{ entryId: targetB, entry: { content: "patched B" } }]),
			]);

			// Keep both patch records before the cut so they do not force a full-open fallback.
			const kept = manager.appendMessage(user("kept after overlapping disjoint patches"));

			const beforeOmissions = omissions();
			const id = manager.appendCompaction("compaction after overlapping disjoint patches", undefined, kept, 100);
			await manager.flush();
			await manager.close();

			const stored = (await store.storage.readText(file))!;
			const resume = record(stored, id).resume;
			expect(resume).toBeDefined();
			expect(omissions()).toBe(beforeOmissions);
			noRawRecords(stored, [SECRET]);
			const carriedA = resume?.carried.find(item => item.entry.id === targetA)?.entry;
			const carriedB = resume?.carried.find(item => item.entry.id === targetB)?.entry;
			expect(carriedA?.type === "custom_message" ? carriedA.content : undefined).toBe("patched A");
			expect(carriedA?.type === "custom_message" ? carriedA.details : undefined).toEqual({
				kept: GLOBAL_YML_MARKER,
			});
			expect(carriedB?.type === "custom_message" ? carriedB.content : undefined).toBe("patched B");
			expect(carriedB?.type === "custom_message" ? carriedB.details : undefined).toEqual({
				kept: GLOBAL_YML_MARKER,
			});
			await fullParity(file, store.storage, dir, configuration, false);
		}, 120_000);

		for (const startThirdAfterSecondSettles of [false, true]) {
			const schedule = startThirdAfterSecondSettles
				? "a disjoint patch starts between settlements"
				: "three disjoint patches settle in reverse order";
			it(`keeps producing resume records when ${schedule}`, async () => {
				const dir = directory();
				const configuration = await settings(dir);
				await declareResumeExtensions(dir.path());
				const store = await memoryWindowStore(kind.kind, kind.url);
				cleanup.push(() => store.close());
				const manager = SessionManager.create(
					dir.path(),
					path.join(path.dirname(store.target), "provenance-settlement"),
					store.storage,
					{ suppressBreadcrumb: true },
				);
				bind(manager, dir, configuration);
				cleanup.push(() => manager.close());
				manager.appendModelChange("anthropic/claude-sonnet-4-6");
				await manager.ensureOnDisk();
				for (let index = 0; index < 4; index++) {
					manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
				}
				const targetA = manager.appendCustomMessageEntry(CARRIED, `first message ${SECRET}`, false, {
					kept: SECRET,
				});
				const targetB = manager.appendCustomMessageEntry(CARRIED, `second message ${SECRET}`, false, {
					kept: SECRET,
				});
				const targetC = manager.appendCustomMessageEntry(CARRIED, `third message ${SECRET}`, false, {
					kept: SECRET,
				});
				for (let turn = 1; turn <= 3; turn++) {
					manager.appendMessage(user(`settlement question ${turn}`));
					manager.appendMessage(assistant(`settlement answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
				}
				await manager.flush();
				const file = manager.getSessionFile()!;

				const releases = [
					Promise.withResolvers<void>(),
					Promise.withResolvers<void>(),
					Promise.withResolvers<void>(),
				] as const;
				const pending: Promise<void>[] = [];
				const flush = manager.flush.bind(manager);
				let nextFlush = 0;
				const flushSpy = vi.spyOn(manager, "flush").mockImplementation(async () => {
					const release = releases[nextFlush++];
					// Keep the real writes and drains; delay only patch-token settlement.
					await flush();
					await release?.promise;
				});
				const startPatch = (entryId: string, content: string) => {
					const patch = manager.patchEntries([{ entryId, entry: { content } }]);
					pending.push(patch);
					return patch;
				};
				try {
					startPatch(targetA, "patched A");
					const second = startPatch(targetB, "patched B");
					if (startThirdAfterSecondSettles) {
						releases[1].resolve();
						await second;
					}
					const third = startPatch(targetC, "patched C");
					releases[2].resolve();
					await third;
					if (!startThirdAfterSecondSettles) {
						releases[1].resolve();
						await second;
					}
					releases[0].resolve();
					await Promise.all(pending);
				} finally {
					for (const release of releases) release.resolve();
					await Promise.allSettled(pending);
					flushSpy.mockRestore();
				}

				// All patch records precede the cut; no post-cut patch can force a full open.
				const kept = manager.appendMessage(user("kept after disjoint patch settlements"));
				const beforeOmissions = omissions();
				const id = manager.appendCompaction("compaction after disjoint patch settlements", undefined, kept, 100);
				await manager.flush();
				await manager.close();

				const stored = (await store.storage.readText(file))!;
				const resume = record(stored, id).resume;
				expect(resume).toBeDefined();
				expect(omissions()).toBe(beforeOmissions);
				noRawRecords(stored, [SECRET]);
				for (const [target, content] of [
					[targetA, "patched A"],
					[targetB, "patched B"],
					[targetC, "patched C"],
				] as const) {
					const carried = resume?.carried.find(item => item.entry.id === target)?.entry;
					expect(carried?.type === "custom_message" ? carried.content : undefined).toBe(content);
					expect(carried?.type === "custom_message" ? carried.details : undefined).toEqual({
						kept: GLOBAL_YML_MARKER,
					});
				}
				await fullParity(file, store.storage, dir, configuration, false);
			}, 120_000);
		}
	});
}

/** File storage that fails full rewrites on demand while leaving appends untouched. */
class RewriteRefusingStorage extends FileSessionStorage {
	failRewrites = false;
	fullRewrites = 0;

	override writeLinesSync(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		this.fullRewrites++;
		if (this.failRewrites) {
			throw Object.assign(new Error("EROFS: synthetic full rewrite failure"), { code: "EROFS" });
		}
		super.writeLinesSync(fpath, lines, options);
	}

	override async writeLinesAtomic(
		fpath: string,
		lines: Iterable<string>,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		this.fullRewrites++;
		if (this.failRewrites) {
			throw Object.assign(new Error("EROFS: synthetic full rewrite failure"), { code: "EROFS" });
		}
		await super.writeLinesAtomic(fpath, lines, options);
	}
}

/** Make the next raw file write fail, as a full disk fails an append. */
function failNextFileWrite(): void {
	vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
		throw Object.assign(new Error("ENOSPC: synthetic append failure"), { code: "ENOSPC" });
	});
}

describe("file: restored entries without a write epoch", () => {
	// Prevents a compaction resume record from holding raw secret text folded from a restored in-memory entry whose stored line is masked.
	it("a clone's compaction omits its record, with masking switched off, when a restored entry has no write epoch", async () => {
		const dir = directory();
		const configuration = await settings(dir);
		await declareResumeExtensions(dir.path());
		const storage = new RewriteRefusingStorage();
		const source = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		bind(source, dir, configuration);
		cleanup.push(() => source.close());
		await source.ensureOnDisk();
		const file = source.getSessionFile()!;
		const rewritesBefore = storage.fullRewrites;

		storage.failRewrites = true;
		failNextFileWrite();
		source.appendCustomEntry("user_todo_edit", {
			phases: [{ name: SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
		});
		expect((await storage.readText(file))!).not.toContain(GLOBAL_YML_MARKER);

		const clone = source.cloneCurrentSession();
		cleanup.push(() => clone.close());
		await source.flush();
		const healed = (await storage.readText(file))!;
		expect(healed).not.toContain(SECRET);
		expect(healed).toContain(GLOBAL_YML_MARKER);

		cfgSecretsMaskSessionStore.override(configuration, false);
		for (let index = 0; index < 4; index++) {
			clone.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
		}
		const logged = logs();
		const before = SessionManager.storeMaskRecordOmissions["restored-provenance"];
		const kept = clone.appendMessage(user("kept in the clone"));
		const id = clone.appendCompaction("clone restored summary", undefined, kept, 100);
		await clone.flush();
		await clone.close();
		await source.close();

		expect(storage.fullRewrites).toBe(rewritesBefore);
		const stored = (await storage.readText(file))!;
		expect(record(stored, id).resume).toBeUndefined();
		expect(SessionManager.storeMaskRecordOmissions["restored-provenance"]).toBe(before + 1);
		const warnings = logged[0]!.mock.calls.map(call => String(call[0]));
		expect(warnings.some(message => message.includes("store mask changed"))).toBe(false);
		expect(warnings.some(message => message.includes("restored journal provenance is unverified"))).toBe(true);
		noRawRecords(stored, [SECRET]);
		expect(stored).not.toContain(SECRET);
		const reopened = await fullParity(file, new FileSessionStorage(), dir, configuration, true);
		expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(GLOBAL_YML_MARKER);
	}, 120_000);
	// Prevents a first patch of a restored entry without a write epoch from stamping an epoch under masking off and letting a compaction record hold raw secret text from a kept field whose stored line is masked.
	it("a clone's compaction omits its record, with masking switched off, when a restored entry with no write epoch is patched first", async () => {
		const dir = directory();
		const configuration = await settings(dir);
		await declareResumeExtensions(dir.path());
		const storage = new RewriteRefusingStorage();
		const source = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		bind(source, dir, configuration);
		cleanup.push(() => source.close());
		await source.ensureOnDisk();
		const file = source.getSessionFile()!;
		const rewritesBefore = storage.fullRewrites;

		storage.failRewrites = true;
		failNextFileWrite();
		const target = source.appendCustomMessageEntry(CARRIED, `original message ${SECRET}`, false, {
			kept: SECRET,
		});
		expect((await storage.readText(file))!).not.toContain(GLOBAL_YML_MARKER);

		const clone = source.cloneCurrentSession();
		cleanup.push(() => clone.close());
		await source.flush();
		const healed = (await storage.readText(file))!;
		expect(healed).not.toContain(SECRET);
		expect(healed).toContain(GLOBAL_YML_MARKER);

		cfgSecretsMaskSessionStore.override(configuration, false);
		const beforePatchChecks = SessionManager.storeMaskPatchChecks.tests;
		await clone.patchEntries([{ entryId: target, entry: { content: "elided custom message" } }]);
		expect(SessionManager.storeMaskPatchChecks.tests).toBe(beforePatchChecks);

		for (let index = 0; index < 4; index++) {
			clone.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
		}
		const logged = logs();
		const before = SessionManager.storeMaskRecordOmissions["patch-source-changed"];
		const kept = clone.appendMessage(user("kept in the clone"));
		const id = clone.appendCompaction("clone patched restored summary", undefined, kept, 100);
		await clone.flush();
		await clone.close();
		await source.close();

		expect(storage.fullRewrites).toBe(rewritesBefore);
		const stored = (await storage.readText(file))!;
		expect(record(stored, id).resume).toBeUndefined();
		expect(SessionManager.storeMaskRecordOmissions["patch-source-changed"]).toBe(before + 1);
		const warnings = logged[0]!.mock.calls.map(call => String(call[0]));
		expect(warnings.some(message => message.includes("store mask changed"))).toBe(false);
		expect(warnings.some(message => message.includes("patched entry has unverified restored provenance"))).toBe(true);
		noRawRecords(stored, [SECRET]);
		expect(stored).not.toContain(SECRET);
		const reopened = await fullParity(file, new FileSessionStorage(), dir, configuration, true);
		const restored = reopened.getEntry(target);
		expect(restored?.type === "custom_message" ? restored.details : undefined).toEqual({
			kept: GLOBAL_YML_MARKER,
		});
		expect(restored?.type === "custom_message" ? restored.content : undefined).toBe("elided custom message");
	}, 120_000);
});

describe("a record past the size cap without its id set", () => {
	type FirstWrite = "an atomic batch's whole write" | "an append that heals failed appends";
	const THROWING_RULE = "test.store-mask.throwing-rule";
	let carryRuleThrows = false;
	registerCarryRule(THROWING_RULE, {
		rule: "all",
		accepts: () => {
			if (carryRuleThrows) throw new Error("synthetic carry rule failure");
			return true;
		},
	});
	const bytes = (value: unknown) => Buffer.byteLength(stringifyDeepJson(value) ?? "", "utf8");

	/**
	 * A session whose compaction builds its record before the entries it follows have a stored line, so that `write`,
	 * which first stores them, seals the record's memory ranges and makes the record larger. The record carries an entry
	 * of `carriedType` with `carriedBytes` of text; `beforeWrite` runs once the compaction is built.
	 */
	async function firstWrite(
		dir: TempDir,
		configuration: Settings,
		write: FirstWrite,
		carriedType: string,
		carriedBytes: number,
		beforeWrite?: () => void,
	) {
		const storage = new RewriteRefusingStorage();
		const manager = SessionManager.create(dir.path(), dir.join(`sessions-${carriedBytes}`), storage, {
			suppressBreadcrumb: true,
		});
		bind(manager, dir, configuration);
		cleanup.push(() => manager.close());
		manager.appendModelChange("anthropic/claude-sonnet-4-6");
		await manager.ensureOnDisk();
		const rewrites = storage.fullRewrites;
		let kept = "";
		let built: { id: string; resume?: ResumeRecord; resumeLeftOut?: ResumeLeftOut } | undefined;
		const append = () => {
			manager.appendCustomEntry(carriedType, { text: "y".repeat(carriedBytes) });
			for (let turn = 1; turn <= 20; turn++) {
				kept = manager.appendMessage(user(`question ${turn}`));
				manager.appendMessage(assistant(`answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
			}
			const id = manager.appendCompaction("summary", undefined, kept, 100);
			const { resume, resumeLeftOut } = manager.getEntry(id) as CompactionEntry;
			built = { id, resume, resumeLeftOut };
			beforeWrite?.();
		};
		if (write === "an atomic batch's whole write") {
			await manager.appendEntriesAtomically(append);
		} else {
			const failing = vi.spyOn(fs, "writeSync").mockImplementation(() => {
				throw Object.assign(new Error("ENOSPC: synthetic append failure"), { code: "ENOSPC" });
			});
			try {
				append();
			} finally {
				failing.mockRestore();
			}
			await manager.flush();
		}
		expect(storage.fullRewrites - rewrites).toBe(write === "an atomic batch's whole write" ? 1 : 0);
		const { ids: _ids, ...withoutIds } = built!.resume!;
		return {
			manager,
			kept,
			built: built!,
			builtBytes: bytes(withoutIds),
			stored: (await storage.readText(manager.getSessionFile()!))!,
		};
	}

	/**
	 * The text of a carried entry of `carriedType` that leaves its compaction's record built within its size cap by half
	 * the bytes `write`'s sealing adds to it, measured on a session whose carried entry is short: the carried copy adds
	 * its text to the record byte for byte.
	 */
	async function pastCapOnceSealed(dir: TempDir, configuration: Settings, write: FirstWrite, carriedType: string) {
		const probe = await firstWrite(dir, configuration, write, carriedType, 16);
		const { ids: _ids, ...sealed } = record(probe.stored, probe.built.id).resume!;
		const growth = bytes(sealed) - probe.builtBytes;
		expect(growth).toBeGreaterThan(0);
		await probe.manager.close();
		return 16 + RESUME_RECORD_MAX_BYTES - probe.builtBytes - Math.floor(growth / 2);
	}

	// Prevents a compaction whose record the writer's sealing pushes past its size cap from being written with neither
	// its record nor the mark that keeps a later compaction from building one.
	for (const write of ["an atomic batch's whole write", "an append that heals failed appends"] as const) {
		it(`${write} marks the compaction left out for its states, and the next compaction copies the mark`, async () => {
			const dir = directory();
			const configuration = await settings(dir);
			await declareResumeExtensions(dir.path());
			logs();
			const carriedBytes = await pastCapOnceSealed(dir, configuration, write, CARRIED);
			const target = await firstWrite(dir, configuration, write, CARRIED, carriedBytes);
			expect(target.built.resume).toBeDefined();
			expect(target.built.resumeLeftOut).toBeUndefined();
			expect(target.builtBytes).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES);

			const line = record(target.stored, target.built.id);
			expect(line.resume).toBeUndefined();
			expect(line.resumeLeftOut).toMatchObject({
				reason: "size",
				cause: "states",
				sessionId: target.manager.getSessionId(),
				compactionId: target.built.id,
			});
			const held = target.manager.getEntry(target.built.id) as CompactionEntry;
			expect({ resume: held.resume, resumeLeftOut: held.resumeLeftOut }).toEqual({
				resume: undefined,
				resumeLeftOut: line.resumeLeftOut,
			});
			const next = target.manager.getEntry(
				target.manager.appendCompaction("next summary", undefined, target.kept, 100),
			) as CompactionEntry;
			expect({ resume: next.resume, resumeLeftOut: next.resumeLeftOut }).toEqual({
				resume: undefined,
				resumeLeftOut: line.resumeLeftOut,
			});
		}, 120_000);
	}

	// Prevents a carry rule that throws while the writer finds when a record past its cap could fit from failing the write.
	it("a carry rule that throws while the mark is made leaves the record out unmarked, and the write lands", async () => {
		const dir = directory();
		const configuration = await settings(dir);
		await declareResumeExtensions(dir.path());
		const [warn] = logs();
		const write = "an atomic batch's whole write";
		const carriedBytes = await pastCapOnceSealed(dir, configuration, write, THROWING_RULE);
		const target = await firstWrite(dir, configuration, write, THROWING_RULE, carriedBytes, () => {
			carryRuleThrows = true;
		}).finally(() => {
			carryRuleThrows = false;
		});
		expect(target.built.resume).toBeDefined();
		const line = record(target.stored, target.built.id);
		const held = target.manager.getEntry(target.built.id) as CompactionEntry;
		expect([line, held].map(entry => ({ resume: entry.resume, resumeLeftOut: entry.resumeLeftOut }))).toEqual([
			{ resume: undefined, resumeLeftOut: undefined },
			{ resume: undefined, resumeLeftOut: undefined },
		]);
		expect(
			warn!.mock.calls.some(([message]) => String(message).includes(`the carry rule of "${THROWING_RULE}" threw`)),
		).toBe(true);
	}, 120_000);

	// Prevents the build from leaving out a record whose frame takes it past its cap without the mark of its states and
	// the bytes the build read, which hold the mark until the session has grown by them.
	it("a build marks the compaction left out for its states with the bytes it read, and the next compaction copies the mark", () => {
		const session = (carriedBytes: number) => {
			const manager = SessionManager.inMemory();
			manager.appendCustomEntry(CARRIED, { text: "y".repeat(carriedBytes) });
			const kept = manager.appendMessage(user("kept"));
			const id = manager.appendCompaction("summary", undefined, kept, 1);
			return { manager, kept, compaction: manager.getEntry(id) as CompactionEntry };
		};
		const probe = session(16);
		const { ids: _ids, ...withoutIds } = probe.compaction.resume!;
		// Past the cap by fewer bytes than the record's frame, which the build's budget for its copies and states leaves out.
		const target = session(16 + RESUME_RECORD_MAX_BYTES - bytes(withoutIds) + 64);
		expect(target.compaction.resume).toBeUndefined();
		expect(target.compaction.resumeLeftOut).toMatchObject({
			reason: "size",
			cause: "states",
			sessionId: target.manager.getSessionId(),
			compactionId: target.compaction.id,
		});
		expect(target.compaction.resumeLeftOut!.readBytes).toBeGreaterThan(0);
		const next = target.manager.getEntry(
			target.manager.appendCompaction("next summary", undefined, target.kept, 1),
		) as CompactionEntry;
		expect({ resume: next.resume, resumeLeftOut: next.resumeLeftOut }).toEqual({
			resume: undefined,
			resumeLeftOut: target.compaction.resumeLeftOut,
		});
	});

	// Prevents a regex mask rule from changing a size mark's digests in its stored line: once the session is reopened
	// from its file, a later compaction reads that mark as one built under other reducers and builds its record again.
	for (const markedBy of ["the writer", "the build"] as const) {
		it(`a regex rule leaves the mark ${markedBy} made in the stored line as the entry holds it, and a reopened session copies it`, async () => {
			const dir = directory();
			const configuration = await settings(dir);
			await Bun.write(dir.join("secrets.yml"), `${plainYml(SECRET)}\n${HEX_RULE}`);
			await declareResumeExtensions(dir.path());
			logs();
			let marked: { manager: SessionManager; id: string; kept: string };
			if (markedBy === "the writer") {
				const write = "an atomic batch's whole write";
				const carriedBytes = await pastCapOnceSealed(dir, configuration, write, CARRIED);
				const target = await firstWrite(dir, configuration, write, CARRIED, carriedBytes);
				expect(target.built.resumeLeftOut).toBeUndefined();
				marked = { manager: target.manager, id: target.built.id, kept: target.kept };
			} else {
				const manager = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				bind(manager, dir, configuration);
				cleanup.push(() => manager.close());
				manager.appendModelChange("anthropic/claude-sonnet-4-6");
				await manager.ensureOnDisk();
				manager.appendCustomEntry(CARRIED, { text: "y".repeat(RESUME_RECORD_MAX_BYTES) });
				const kept = manager.appendMessage(user("kept"));
				const id = manager.appendCompaction("summary", undefined, kept, 100);
				expect((manager.getEntry(id) as CompactionEntry).resumeLeftOut).toBeDefined();
				await manager.flush();
				marked = { manager, id, kept };
			}
			const { manager, id, kept } = marked;
			const mark = (manager.getEntry(id) as CompactionEntry).resumeLeftOut!;
			expect(mark.reducers).toMatch(/^[0-9a-f]{16,}$/);
			const file = manager.getSessionFile()!;
			const storage = new FileSessionStorage();
			expect(record((await storage.readText(file))!, id).resumeLeftOut).toEqual(mark);
			await manager.close();
			const reopened = await openManager(file, storage, dir, configuration);
			expect((reopened.getEntry(id) as CompactionEntry).resumeLeftOut).toEqual(mark);
			const next = reopened.getEntry(
				reopened.appendCompaction("next summary", undefined, kept, 100),
			) as CompactionEntry;
			expect({ resume: next.resume, resumeLeftOut: next.resumeLeftOut }).toEqual({
				resume: undefined,
				resumeLeftOut: mark,
			});
		}, 120_000);
	}
});

describe("file: superseded atomic rewrite", () => {
	// Prevents a synchronous append superseding a parked atomic rewrite from leaving the manager permanently invalidated.
	it("keeps producing resume records after a synchronous append supersedes a parked atomic rewrite", async () => {
		const dir = directory();
		const configuration = await settings(dir);
		await declareResumeExtensions(dir.path());
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		bind(manager, dir, configuration);
		cleanup.push(() => manager.close());
		manager.appendModelChange("anthropic/claude-sonnet-4-6");
		await manager.ensureOnDisk();
		for (let index = 0; index < 4; index++) {
			manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
		}
		manager.appendCustomEntry("user_todo_edit", {
			phases: [{ name: SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
		});
		for (let turn = 1; turn <= 3; turn++) {
			manager.appendMessage(user(`supersede question ${turn}`));
			manager.appendMessage(assistant(`supersede answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
		}
		await manager.flush();
		const file = manager.getSessionFile()!;

		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let parked = false;
		const original = storage.writeLinesAtomic.bind(storage);
		vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (fpath, lines, options) => {
			if (!parked && fpath === file) {
				parked = true;
				started.resolve();
				await release.promise;
			}
			return original(fpath, lines, options);
		});

		const rewriting = manager.rewriteEntries();
		await started.promise;

		// Takes the atomic-fence #rewriteSynchronously path while the atomic rewrite is still active.
		const kept = manager.appendMessage(user("supersedes parked atomic rewrite"));

		release.resolve();
		await rewriting;

		const beforeOmissions = omissions();
		const id = manager.appendCompaction("compaction after superseded atomic rewrite", undefined, kept, 100);
		await manager.flush();
		await manager.close();

		const stored = (await storage.readText(file))!;
		expect(record(stored, id).resume).toBeDefined();
		expect(omissions()).toBe(beforeOmissions);
		noRawRecords(stored, [SECRET]);
		await fullParity(file, new FileSessionStorage(), dir, configuration, false);
	}, 120_000);
});

/** File storage that counts the whole publishes it made, synchronous and atomic. */
class CountingWholePublishes extends FileSessionStorage {
	publishes = 0;

	override writeLinesSync(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		this.publishes++;
		super.writeLinesSync(fpath, lines, options);
	}

	override writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions): Promise<void> {
		this.publishes++;
		return super.writeLinesAtomic(fpath, lines, options);
	}
}

describe("file: an append after a clone's whole rewrite", () => {
	// Prevents a write that owes only new entries from republishing its own lines over a clone's file, and from
	// vouching with a resume record for that file's lines, which hold what the clone's masking pass wrote.
	it("appends after a clone's masked rewrite of the same length, builds no record over its lines until its own whole write, and a partial open answers as a full read", async () => {
		expect(EQUAL_LENGTH_SECRET.length).toBe(GLOBAL_YML_MARKER.length);
		const dir = directory();
		const configuration = await settings(dir, EQUAL_LENGTH_SECRET);
		await declareResumeExtensions(dir.path());
		cfgSecretsMaskSessionStore.override(configuration, false);
		const storage = new CountingWholePublishes();
		const source = SessionManager.create(dir.path(), dir.join("sessions"), storage, { suppressBreadcrumb: true });
		bind(source, dir, configuration);
		cleanup.push(() => source.close());
		source.appendModelChange("anthropic/claude-sonnet-4-6");
		await source.ensureOnDisk();
		for (let index = 0; index < 4; index++) {
			source.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
		}
		source.appendCustomEntry("user_todo_edit", {
			phases: [{ name: EQUAL_LENGTH_SECRET, tasks: [{ content: "keep the task", status: "pending" }] }],
		});
		for (let turn = 1; turn <= 3; turn++) {
			source.appendMessage(user(`clone question ${turn}`));
			source.appendMessage(assistant(`clone answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
		}
		await source.flush();
		const file = source.getSessionFile()!;
		const size = fs.statSync(file).size;

		const clone = source.cloneCurrentSession();
		cleanup.push(() => clone.close());
		cfgSecretsMaskSessionStore.override(configuration, true);
		await clone.rewriteEntries();
		await clone.close();
		const rewritten = fs.readFileSync(file, "utf8");
		expect({ size: fs.statSync(file).size, masked: !rewritten.includes(EQUAL_LENGTH_SECRET) }).toEqual({
			size,
			masked: true,
		});

		cfgSecretsMaskSessionStore.override(configuration, false);
		const reads = SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0;
		const publishes = storage.publishes;
		const kept = source.appendMessage(user("kept after the clone's rewrite"));
		await source.flush();
		const id = source.appendCompaction("compaction over the clone's lines", undefined, kept, 100);
		await source.flush();
		const stored = (await storage.readText(file))!;
		expect({
			reads: (SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0) - reads,
			publishes: storage.publishes - publishes,
			masked: !stored.includes(EQUAL_LENGTH_SECRET),
			record: record(stored, id).resume,
		}).toEqual({ reads: 1, publishes: 0, masked: true, record: undefined });
		// The session as it stands now, opened apart from the manager that still writes it.
		const copy = dir.join("after-the-append.jsonl");
		fs.writeFileSync(copy, stored);
		const reopened = await fullParity(copy, new FileSessionStorage(), dir, configuration, true);
		expect(reopened.readReducer(todoReducer, undefined).phases[0]?.name).toBe(GLOBAL_YML_MARKER);

		cfgSecretsMaskSessionStore.override(configuration, true);
		await source.rewriteEntries();
		const next = source.appendMessage(user("kept after the manager's own rewrite"));
		const recorded = source.appendCompaction("compaction after the manager's own rewrite", undefined, next, 100);
		await source.flush();
		await source.close();
		expect(record((await storage.readText(file))!, recorded).resume).toBeDefined();
		await fullParity(file, new FileSessionStorage(), dir, configuration, false);
	}, 120_000);
});

/** Exercise SessionTools' real live-prompt append and the writer's stored-form masking, with no fixture hash repair. */
async function seedBoundMaskedPrompt(dir: TempDir, configuration: Settings, changesPrompt: boolean) {
	cfgProvidersCacheRetention.override(configuration, "long");
	const manager = SessionManager.create(dir.path(), dir.join("bound-seed"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	bind(manager, dir, configuration);
	manager.appendModelChange("anthropic/claude-opus-5-5");
	const inputs = {
		settings: configuration,
		appendSystemPrompt: changesPrompt ? `Review the parser with ${SECRET}.` : "Review the parser.",
		toolNames: ["read"],
		contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with make." }],
	};
	const opened = await openAgentSession(
		"",
		dir.path(),
		manager.getStorage(),
		{ ...inputs, sessionManager: manager },
		turn => answer(turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" }),
	);
	try {
		await opened.session.prompt("write the real bound prompt");
		for (let index = 0; index < 4; index++) manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
		const kept = manager.appendMessage(user("keep the current request"));
		const compaction = manager.appendCompaction("summary before the restored bound prompt", undefined, kept, 1000);
		opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
		await opened.session.prompt("leave a cached reply after the cut");
		const digest = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
		if (!digest) throw new Error("Expected the real primary call's live prompt identity");
		await manager.flush();
		const file = manager.getSessionFile()!;
		return { bytes: await Bun.file(file).bytes(), file, digest, compaction, inputs };
	} finally {
		await opened.close();
	}
}

for (const kind of MEMORY_STORES.filter(store => store.kind !== "redis")) {
	const available = kind.kind === "file" || kind.kind === "sqlite" || kind.url !== undefined;
	for (const shape of [
		{ name: "masking changes the prompt", changesPrompt: true, rewrite: false },
		{ name: "masking leaves the prompt unchanged", changesPrompt: false, rewrite: false },
		{ name: "a stable masked rewrite moves the unchanged prompt", changesPrompt: false, rewrite: true },
	]) {
		it.skipIf(!available && !requireAllStores)(
			`${kind.kind}: real writer ${shape.name}: one verified range and full-open prefix decision and first request`,
			async () => {
				const dir = directory();
				const configuration = await settings(dir);
				const data = await seedBoundMaskedPrompt(dir, configuration, shape.changesPrompt);
				const store = await seededStore(kind.kind, kind.url, data.bytes);
				let storedText = new TextDecoder().decode(data.bytes);
				if (shape.rewrite) {
					const writer = await openManager(store.target, store.storage, dir, configuration);
					const before = SessionManager.storeMaskRewriteKeptRecords;
					await writer.setSessionName("a title that moves the stored prompt's physical range", "user");
					await writer.rewriteEntries();
					await writer.close();
					storedText = (await store.storage.readText(store.target))!;
					expect(SessionManager.storeMaskRewriteKeptRecords).toBeGreaterThan(before);
				}
				const state = decodeReducerState(
					record(storedText, data.compaction).resume!.reducers,
					promptRecordsReducer.id,
				);
				if (!isRecord(state) || !Array.isArray(state.stored)) throw new Error("Expected body-free prompt metadata");
				const located = state.stored.find(item => isRecord(item) && item.digest === data.digest);
				if (
					!isRecord(located) ||
					!isRecord(located.line) ||
					typeof located.line.start !== "number" ||
					typeof located.line.bytes !== "number"
				) {
					throw new Error("Expected a stored prompt range");
				}
				const expectedLine = { start: located.line.start, bytes: located.line.bytes };
				const source = rows(storedText).find(entry => entry.type === "custom" && entry.id === located.id);
				if (source?.type !== "custom") throw new Error("Expected the real stored system-prompt entry");
				const stored = storedPromptOfEntry(source);
				if (!stored) throw new Error("Expected normalized stored prompt blocks");
				expect(located.storedDigest).toBe(systemPromptDigest(stored.blocks));
				expect(located.storedDigest !== located.digest).toBe(shape.changesPrompt);
				if (shape.rewrite) {
					const old = decodeReducerState(
						record(new TextDecoder().decode(data.bytes), data.compaction).resume!.reducers,
						promptRecordsReducer.id,
					);
					if (!isRecord(old) || !Array.isArray(old.stored)) throw new Error("Expected the original range");
					const previous = old.stored.find(item => isRecord(item) && item.digest === data.digest);
					if (!isRecord(previous)) throw new Error("Expected the original prompt entry");
					expect(located.line).not.toEqual(previous.line);
				}
				const observed: unknown[] = [];
				for (const full of [false, true]) {
					const reset = deterministic(REOPEN_IDS);
					const manager = full ? await openFullReference(store.target, dir.path(), storedText) : undefined;
					const opened = await openAgentSession(
						store.target,
						dir.path(),
						store.storage,
						{
							...data.inputs,
							contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with ninja." }],
							sessionManager: manager,
						},
						turn => answer(1000 + turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" }),
					);
					const range = vi.spyOn(store.storage, "readBytesRange");
					const chunks = vi.spyOn(store.storage, "readChunks");
					const whole = vi.spyOn(store.storage, "readText");
					const warn = vi.spyOn(logger, "warn");
					const fallbacks = { ...SessionManager.historyFallbacks };
					try {
						await opened.session.applyPendingPrompt("stored prompt RPC get_state");
						const adopted = JSON.stringify(opened.session.baseSystemPrompt) === JSON.stringify(stored.blocks);
						expect(adopted).toBe(!shape.changesPrompt);
						await opened.session.prompt("the first request under the verified stored form");
						if (!full) {
							expect(range.mock.calls.map(([, start, bytes]) => ({ start, bytes }))).toEqual([expectedLine]);
							expect(chunks).not.toHaveBeenCalled();
							expect(whole).not.toHaveBeenCalled();
							expect(opened.manager.isHistoryLoaded()).toBe(false);
						}
						expect(SessionManager.historyFallbacks).toEqual(fallbacks);
						expect(warn.mock.calls.filter(([message]) => String(message).includes("window disagrees"))).toEqual(
							[],
						);
						observed.push({
							adopted,
							system: withoutCacheControl(opened.requests[0]?.system),
							tools: withoutCacheControl(opened.requests[0]?.tools),
							messages: withoutCacheControl(opened.requests[0]?.messages),
						});
					} finally {
						range.mockRestore();
						chunks.mockRestore();
						whole.mockRestore();
						warn.mockRestore();
						await opened.close();
						reset();
					}
				}
				expect(observed[0]).toEqual(observed[1]);
			},
			240_000,
		);
	}
}
