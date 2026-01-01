/**
 * A resume record stores a Hindsight scope the session store mask holds in a masked form: a marker of an HMAC-SHA-256
 * of the scope under this user's key, so the record holds no part of it, a reader with the key still finds that scope's
 * state, and a reader without it (another host) refuses the record and reads the session whole (INFRA-3570). A scope a
 * record stored masked stays masked in every later record, whatever the mask then holds, also where a rewrite or a copy
 * leaves that record out. Every other held literal a build's state holds, in any valid JSON spelling at any decode
 * level, still leaves the compaction without a record. Each row's control shows that its search can see the value it
 * looks for.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { appendDocumentId, persistAppendClaim } from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import {
	type MemoryTranscriptQuery,
	memoryTranscriptReducer,
	memoryTranscriptSettings,
	memoryTranscriptWindow,
	readMemoryTranscript,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import {
	cutParts,
	persistRetainedThrough,
	persistRetainPending,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { cfgSecretsMaskSessionStore } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { systemPromptDigest } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { resumeStateMaskChange } from "@oh-my-pi/pi-coding-agent/session/resume-state-mask";
import type { CompactionEntry, FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	encodeReducerState,
	registerSessionReducer,
	sessionReducersDigest,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { plainYml } from "../helpers/masker-sources";
import {
	installMemoryTranscript,
	MEMORY_STORES,
	type MemoryStoreKind,
	memoryWindowStore,
} from "../helpers/memory-window-store";
import { assistant, declareResumeExtensions, openFullReference, user } from "./resume-tail-fixture";

const SECRET = "synthetic-store-mask-stable-394721";
const JOINED = "synthetic-store-mask-later-583902";
const PADDING = "test.store-mask.padding";
const CARRIED = "test.store-mask.carried";
const cleanup: Array<() => void | Promise<void>> = [];
registerCarryRule(PADDING, "none");

afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
	vi.restoreAllMocks();
	resetSettingsForTest();
	setSystemTime();
});

function directory(): TempDir {
	const dir = TempDir.createSync("@omp-resume-mask-scope-");
	cleanup.push(() => dir.remove());
	return dir;
}

async function settings(dir: TempDir): Promise<Settings> {
	setSystemTime(new Date(Date.UTC(2026, 10, 1)));
	await Bun.write(dir.join("secrets.yml"), plainYml(SECRET));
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

async function joinMask(dir: TempDir, values: readonly string[] = [JOINED]): Promise<void> {
	await Bun.write(dir.join("secrets.yml"), [SECRET, ...values].map(value => `${plainYml(value)}\n`).join(""));
	await Promise.resolve();
	setSystemTime(new Date(Date.now() + 60_001));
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

/** Every decoded state of every record in `text`, as JSON text. */
function recordStates(text: string): string[] {
	const out: string[] = [];
	for (const entry of rows(text)) {
		if (entry.type !== "compaction" || !entry.resume) continue;
		for (const id of Object.keys(entry.resume.reducers.states)) {
			out.push(JSON.stringify(decodeReducerState(entry.resume.reducers, id)));
		}
	}
	return out;
}

const CODES = JSON.stringify(toCodes(JOINED));
const SECOND = "synthetic-store-mask-second-170483";
const THIRD = "synthetic-store-mask-third-806215";

/** This user's key, which the first record that stored a scope masked made in the agent directory. */
function scopeKey(dir: TempDir): Buffer {
	const file = path.join(dir.path(), "hindsight-scope.key");
	return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
}

/**
 * The form a record stores a held scope in, spelled out here rather than taken from the code these rows check: a
 * marker of the key's id and of an HMAC-SHA-256 of the scope under that key.
 */
function maskedScope(dir: TempDir, scope: string): string {
	const key = scopeKey(dir);
	const id = createHmac("sha256", key).update("omp.resume-record.hindsight-scope-key-id").digest("hex").slice(0, 16);
	const mac = createHmac("sha256", key).update(`omp.resume-record.hindsight-scope\u0000${scope}`).digest("hex");
	return `[REDACTED:hindsight-scope#${id}:${mac}]`;
}

/** A digest of `scope` anyone can take, with no key: the form the first round of this fix stored was its marker. */
function unkeyedDigest(scope: string): string {
	return new Bun.CryptoHasher("sha256").update(`omp.resume-record.hindsight-scope\u0000${scope}`).digest("hex");
}

/** The form the first round of this fix stored, with no key: a marker of a public digest anyone can recompute. */
function unkeyedScope(scope: string): string {
	return `[REDACTED:hindsight-scope#${unkeyedDigest(scope)}]`;
}
const counts = () => ({
	omitted: { ...SessionManager.storeMaskRecordOmissions },
	fallbacks: { ...SessionManager.storeMaskRecordFallbacks },
});
function delta(before: ReturnType<typeof counts>) {
	const after = counts();
	const diff: Record<string, number> = {};
	for (const [k, v] of Object.entries(after.omitted)) {
		const d = v - before.omitted[k as keyof typeof before.omitted];
		if (d) diff[`omit:${k}`] = d;
	}
	for (const [k, v] of Object.entries(after.fallbacks)) {
		const d = v - before.fallbacks[k as keyof typeof before.fallbacks];
		if (d) diff[`fallback:${k}`] = d;
	}
	return diff;
}

async function seed(dir: TempDir, configuration: Settings, extra?: (manager: SessionManager) => void) {
	await declareResumeExtensions(dir.path());
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.join("seed"), storage, { suppressBreadcrumb: true });
	bind(manager, dir, configuration);
	try {
		manager.appendSessionInit({ systemPrompt: [`system ${SECRET}`], task: "test masking", tools: [] });
		manager.appendModelChange("anthropic/claude-sonnet-4-6");
		await manager.ensureOnDisk();
		for (let index = 0; index < 4; index++) manager.appendCustomEntry(PADDING, { text: "x ".repeat(160_000) });
		const blocks = [`stored prompt ${SECRET}`];
		manager.appendCustomEntry("system-prompt", {
			digest: systemPromptDigest(blocks),
			blocks,
			toolNames: [],
			xdevNames: [],
			skills: [],
			operatorDigest: "another-build",
		});
		manager.appendCustomEntry(CARRIED, { text: SECRET });
		extra?.(manager);
		let kept = "";
		for (let turn = 1; turn <= 5; turn++) {
			kept = manager.appendMessage(user(`stored question ${turn} ${SECRET}`));
			manager.appendMessage(assistant(`final answer ${turn} ${SECRET}`, "anthropic", "claude-sonnet-4-6"));
		}
		const compaction = manager.appendCompaction("stored summary", undefined, kept, 100);
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected the generated session file");
		return { bytes: await Bun.file(file).bytes(), compaction, sessionId: manager.getSessionId() };
	} finally {
		await manager.close();
	}
}

async function seededStore(kind: MemoryStoreKind, url: string | undefined, bytes: Uint8Array) {
	const store = await memoryWindowStore(kind, url);
	cleanup.push(() => store.close());
	await installMemoryTranscript(store, bytes);
	return store;
}

async function open(file: string, storage: SessionStorage, dir: TempDir, configuration: Settings) {
	const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
	bind(manager, dir, configuration);
	await manager.admitHistory();
	return manager;
}

function quiet() {
	for (const level of ["warn", "info", "debug", "error"] as const)
		vi.spyOn(logger, level).mockImplementation(() => {});
}

/** A Hindsight append claim naming `first`..`last`, of `scope`, with its document and operation codes from `options`. */
function claim(
	manager: SessionManager,
	first: string,
	last: string,
	options: { scope?: string; document?: string; operation?: string } = {},
): string {
	const scope = options.scope ?? JOINED;
	return persistAppendClaim(manager, {
		version: 1,
		scopeCodes: toCodes(scope),
		lastEntryCodes: toCodes(last),
		documentCodes: toCodes(options.document ?? appendDocumentId(manager.getSessionId(), scope)),
		operationCodes: toCodes(options.operation ?? crypto.randomUUID()),
		replace: false,
		parts: cutParts("appended question\nappended answer"),
		sourceTime: Date.now(),
		sessionIdCodes: toCodes(manager.getSessionId()),
		metadata: {},
		entities: [],
		firstEntryCodes: toCodes(first),
	});
}

/** A `last-turn` pending retain of `scope` naming `first`..`last`. */
function pendingRetain(manager: SessionManager, first: string, last: string, scope = JOINED): string {
	return persistRetainPending(manager, {
		version: 1,
		scopeCodes: toCodes(scope),
		firstEntryCodes: toCodes(first),
		lastEntryCodes: toCodes(last),
		transcriptParts: cutParts("retained question\nretained answer"),
		documentTime: Date.now(),
		sourceTime: Date.now(),
		sessionIdCodes: toCodes(manager.getSessionId()),
	});
}

/** A user and an assistant message, then `record` naming them. */
function window(manager: SessionManager, record: (first: string, last: string) => string): string {
	const first = manager.appendMessage(user("retained question"));
	const last = manager.appendMessage(assistant("retained answer", "anthropic", "claude-sonnet-4-6"));
	return record(first, last);
}

/**
 * The newest compaction of `file` read by a manager that opens on its record, and by a full read of the same text:
 * whether the first opened partially, and both answers for each of `queries`, which must agree.
 */
async function scopedParity(
	file: string,
	storage: SessionStorage,
	dir: TempDir,
	configuration: Settings,
	queries: readonly MemoryTranscriptQuery[],
) {
	const stored = (await storage.readText(file))!;
	const actual = await open(file, storage, dir, configuration);
	cleanup.push(() => actual.close());
	const full = await openFullReference(file, dir.path(), stored);
	cleanup.push(() => full.close());
	bind(full, dir, configuration);
	// One instant for both reads: a memory answer's document time comes from the clock.
	setSystemTime(new Date(Date.now()));
	const read = async (manager: SessionManager) =>
		JSON.parse(
			JSON.stringify(
				await Promise.all(queries.map(query => readMemoryTranscript(manager, { recallTurns: 3, ...query }))),
			),
		) as Awaited<ReturnType<typeof readMemoryTranscript>>[];
	const answers = await read(actual);
	expect(answers).toEqual(await read(full));
	return { partial: !actual.isHistoryLoaded(), answers };
}

/** Whether a record state in `text` holds the scope `masked` names in its masked form, as UTF-16 codes. */
function holdsMasked(dir: TempDir, text: string, scope: string): boolean {
	// No key: nothing was stored masked here.
	if (!fs.existsSync(path.join(dir.path(), "hindsight-scope.key"))) return false;
	const codes = JSON.stringify(toCodes(maskedScope(dir, scope)));
	return recordStates(text).some(state => state.includes(codes));
}

/**
 * P1: a partial manager composes on a clean base (no Hindsight entry before its cut); a pending retain with the
 * scope's UTF-16 codes is after the base's cut. `join` false is the control: the record holds the codes.
 */
async function partialCleanBase(kind: { kind: MemoryStoreKind; url?: string }, join: boolean) {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	const data = await seed(dir, configuration);
	const original = new TextDecoder().decode(data.bytes);
	const baseStates = recordStates(original);
	expect(baseStates.length).toBeGreaterThan(0);
	for (const state of baseStates) {
		expect(state).not.toContain(CODES);
		expect(state).not.toContain(JOINED);
	}
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	const writer = await open(store.target, store.storage, dir, configuration);
	expect(writer.isHistoryLoaded()).toBe(false);
	const pending = window(writer, (first, last) => pendingRetain(writer, first, last));
	await writer.flush();
	await writer.close();
	const written = (await store.storage.readText(store.target))!;
	const manager = await open(store.target, store.storage, dir, configuration);
	cleanup.push(() => manager.close());
	expect(manager.isHistoryLoaded()).toBe(false);
	if (join) await joinMask(dir);
	const before = counts();
	const masked = SessionManager.storeMaskRecordMaskedScopes;
	const kept = manager.appendMessage(user("kept after the tail's Hindsight scope"));
	const id = manager.appendCompaction("clean base summary", undefined, kept, 100);
	await manager.flush();
	const stored = (await store.storage.readText(store.target))!;
	const appended = stored.slice(written.length);
	await manager.close();
	return {
		pending,
		record: record(stored, id).resume !== undefined,
		codes: recordStates(appended).some(state => state.includes(CODES)),
		masked: holdsMasked(dir, appended, JOINED),
		maskedBuilds: SessionManager.storeMaskRecordMaskedScopes - masked,
		delta: delta(before),
		parity: await scopedParity(store.target, store.storage, dir, configuration, [{ scope: JOINED }]),
	};
}

/**
 * P2: a whole manager whose base state holds an append claim's scope as plain text (`claims[].scope`), and a full open
 * of the same text. `join` false is the control: the records hold the raw scope.
 */
async function appendClaimScope(kind: { kind: MemoryStoreKind; url?: string }, join: boolean) {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	let sessionId = "";
	const data = await seed(dir, configuration, manager => {
		sessionId = manager.getSessionId();
		window(manager, (first, last) => claim(manager, first, last));
	});
	const original = new TextDecoder().decode(data.bytes);
	const base = record(original, data.compaction).resume!;
	const baseState = decodeReducerState(base.reducers, memoryTranscriptReducer.id) as { claims?: { scope: string }[] };
	// Control: the stored base state holds the scope as plain text in its claims, written before the mask held it.
	expect(baseState.claims?.some(item => item.scope === JOINED)).toBe(true);
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	const manager = await open(store.target, store.storage, dir, configuration);
	cleanup.push(() => manager.close());
	await manager.loadHistory();
	expect(manager.isHistoryLoaded()).toBe(true);
	if (join) await joinMask(dir);
	const before = counts();
	const kept = manager.appendMessage(user("kept after the append claim"));
	const id = manager.appendCompaction("append claim summary", undefined, kept, 100);
	await manager.flush();
	const stored = (await store.storage.readText(store.target))!;
	const appended = stored.slice(original.length);
	const whole = {
		record: record(stored, id).resume !== undefined,
		raw: recordStates(appended).some(state => state.includes(JOINED)),
		masked: holdsMasked(dir, appended, JOINED),
		delta: delta(before),
	};
	const fullBefore = counts();
	const full = await openFullReference(store.target, dir.path(), stored);
	cleanup.push(() => full.close());
	bind(full, dir, configuration);
	const fullKept = full.appendMessage(user("kept by the full open"));
	const fullId = full.appendCompaction("append claim summary of the full open", undefined, fullKept, 100);
	await full.flush();
	const fullStored = (await full.getStorage().readText(store.target))!;
	const fullOpen = {
		record: record(fullStored, fullId).resume !== undefined,
		raw: recordStates(fullStored).some(state => state.includes(JOINED)),
		delta: delta(fullBefore),
	};
	await manager.close();
	const documentId = appendDocumentId(sessionId, JOINED);
	const parity = await scopedParity(store.target, store.storage, dir, configuration, [{ scope: JOINED, documentId }]);
	return { whole, fullOpen, parity };
}

/**
 * P3: a whole manager holds a pending retain of JOINED. Three compactions ten turns apart, a reopen, a fourth
 * compaction, then a new pending retain of JOINED and a fifth on the record that holds the scope masked.
 */
async function heldScopeLifetime(kind: { kind: MemoryStoreKind; url?: string }, join: boolean) {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	const data = await seed(dir, configuration, manager => {
		window(manager, (first, last) => pendingRetain(manager, first, last));
	});
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	let manager = await open(store.target, store.storage, dir, configuration);
	await manager.loadHistory();
	if (join) await joinMask(dir);
	const before = counts();
	const written: boolean[] = [];
	const compact = async (summary: string, kept: string) => {
		const id = manager.appendCompaction(summary, undefined, kept, 100);
		await manager.flush();
		written.push(record((await store.storage.readText(store.target))!, id).resume !== undefined);
	};
	for (let round = 0; round < 3; round++) {
		let kept = "";
		for (let turn = 0; turn < 10; turn++) {
			kept = manager.appendMessage(user(`round ${round} question ${turn}`));
			manager.appendMessage(assistant(`round ${round} answer ${turn}`, "anthropic", "claude-sonnet-4-6"));
		}
		await compact(`round ${round} summary`, kept);
	}
	await manager.close();
	manager = await open(store.target, store.storage, dir, configuration);
	const reopenedPartial = !manager.isHistoryLoaded();
	await compact("after the reopen summary", manager.appendMessage(user("after the reopen")));
	// A later record of the same scope, in its own form, composed on the record that holds it masked.
	const newer = window(manager, (first, last) => pendingRetain(manager, first, last));
	await compact("after the newer retain summary", manager.appendMessage(user("after the newer retain")));
	const stored = (await store.storage.readText(store.target))!;
	await manager.close();
	const withRecord = rows(stored).filter(entry => entry.type === "compaction" && entry.resume !== undefined);
	const last = withRecord.at(-1) as CompactionEntry;
	const state = decodeReducerState(last.resume!.reducers, memoryTranscriptReducer.id) as { journal: FileEntry[] };
	const pendingKept = state.journal.filter(
		entry => entry.type === "custom" && entry.customType === "hindsight_retain_pending",
	).length;
	return {
		written,
		reopenedPartial,
		newer,
		// The record keeps a scope's newest pending record alone, whichever form each was folded in.
		pendingKept,
		codes: recordStates(stored.slice(new TextDecoder().decode(data.bytes).length)).some(state =>
			state.includes(CODES),
		),
		delta: delta(before),
		parity: await scopedParity(store.target, store.storage, dir, configuration, [{ scope: JOINED }]),
	};
}

/**
 * P5: a whole manager holds a pending retain of JOINED; after the mask holds JOINED it runs an explicit full rewrite
 * and compacts; then a full open of the stored text compacts. `join` false is the control.
 */
async function heldScopeRewrite(kind: { kind: MemoryStoreKind; url?: string }, join: boolean) {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	const data = await seed(dir, configuration, manager => {
		window(manager, (first, last) => pendingRetain(manager, first, last));
	});
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	const manager = await open(store.target, store.storage, dir, configuration);
	cleanup.push(() => manager.close());
	await manager.loadHistory();
	if (join) await joinMask(dir);
	await manager.rewriteEntries();
	const kept = manager.appendMessage(user("kept after the explicit rewrite"));
	const id = manager.appendCompaction("summary after the explicit rewrite", undefined, kept, 100);
	await manager.flush();
	const stored = (await store.storage.readText(store.target))!;
	const afterRewrite = record(stored, id).resume !== undefined;
	const full = await openFullReference(store.target, dir.path(), stored);
	cleanup.push(() => full.close());
	bind(full, dir, configuration);
	const fullKept = full.appendMessage(user("kept by the full open"));
	const fullId = full.appendCompaction("summary of the full open", undefined, fullKept, 100);
	await full.flush();
	const fullStored = (await full.getStorage().readText(store.target))!;
	return {
		afterRewrite,
		afterFullOpen: record(fullStored, fullId).resume !== undefined,
		codes:
			recordStates(stored).some(state => state.includes(CODES)) ||
			recordStates(fullStored).some(state => state.includes(CODES)),
	};
}

/** Two held scopes, each with its own pending retain, in one record: each read finds its own scope's state. */
async function twoHeldScopes(kind: { kind: MemoryStoreKind; url?: string }) {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	const pending: string[] = [];
	const data = await seed(dir, configuration, manager => {
		pending.push(window(manager, (first, last) => pendingRetain(manager, first, last, JOINED)));
		pending.push(window(manager, (first, last) => pendingRetain(manager, first, last, SECOND)));
	});
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	const manager = await open(store.target, store.storage, dir, configuration);
	await manager.loadHistory();
	await joinMask(dir, [JOINED, SECOND]);
	const kept = manager.appendMessage(user("kept after two scopes"));
	const id = manager.appendCompaction("two scopes summary", undefined, kept, 100);
	await manager.flush();
	const stored = (await store.storage.readText(store.target))!;
	await manager.close();
	return {
		pending,
		record: record(stored, id).resume !== undefined,
		masked: [holdsMasked(dir, stored, JOINED), holdsMasked(dir, stored, SECOND)],
		parity: await scopedParity(store.target, store.storage, dir, configuration, [
			{ scope: JOINED },
			{ scope: SECOND },
		]),
	};
}

/**
 * A built state that holds a held literal outside a scope: an append claim of a clean scope whose document or
 * operation codes hold JOINED. `whole` false is a partial manager on a clean base with the claim after its cut; true
 * is a whole manager whose base holds the claim, so the base is rejected and the record rebuilt from every entry.
 */
async function literalOutsideScope(
	kind: { kind: MemoryStoreKind; url?: string },
	options: { whole: boolean; field: "document" | "operation"; join: boolean },
) {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	const add = (manager: SessionManager) =>
		window(manager, (first, last) =>
			claim(manager, first, last, { scope: "synthetic-clean-bank", [options.field]: `held ${JOINED}` }),
		);
	const data = await seed(dir, configuration, options.whole ? add : undefined);
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	if (!options.whole) {
		const writer = await open(store.target, store.storage, dir, configuration);
		add(writer);
		await writer.flush();
		await writer.close();
	}
	const manager = await open(store.target, store.storage, dir, configuration);
	cleanup.push(() => manager.close());
	if (options.whole) await manager.loadHistory();
	expect(manager.isHistoryLoaded()).toBe(options.whole);
	if (options.join) await joinMask(dir);
	const before = counts();
	const kept = manager.appendMessage(user("kept after the claim"));
	const id = manager.appendCompaction("claim summary", undefined, kept, 100);
	await manager.flush();
	const stored = (await store.storage.readText(store.target))!;
	const resume = record(stored, id).resume;
	// The manager's own counts, before the full open below adds its own.
	const managerDelta = delta(before);
	// A full open of the same text has no record to start from: it builds from every entry, and the same search runs.
	const fullBefore = counts();
	const full = await openFullReference(store.target, dir.path(), stored);
	cleanup.push(() => full.close());
	bind(full, dir, configuration);
	const fullKept = full.appendMessage(user("kept by the full open"));
	const fullId = full.appendCompaction("claim summary of the full open", undefined, fullKept, 100);
	await full.flush();
	const fullStored = (await full.getStorage().readText(store.target))!;
	return {
		fullRecord: record(fullStored, fullId).resume !== undefined,
		fullDelta: delta(fullBefore),
		record: resume !== undefined,
		// The claim's document id is plain text in the state's claims; its operation id only UTF-16 codes in its frame.
		held:
			resume !== undefined &&
			JSON.stringify(decodeReducerState(resume.reducers, memoryTranscriptReducer.id)).includes(
				options.field === "document" ? JOINED : JSON.stringify(toCodes(`held ${JOINED}`)).slice(1, -1),
			),
		delta: managerDelta,
	};
}

it("finds a masked literal in an Envoy answer's JSON text with an optional Unicode escape", async () => {
	const QUOTED = 'synthetic-"quoted"-answer-491723';
	const dir = directory();
	const configuration = await settings(dir);
	const manager = SessionManager.create(dir.path(), dir.join("unicode-escape"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	cleanup.push(() => manager.close());
	bind(manager, dir, configuration);
	await joinMask(dir, [QUOTED]);
	const mask = manager.storeMask()!;
	const standard = JSON.stringify({ token: QUOTED });
	const alternative = standard.replace('"synthetic-', '"\\u0073ynthetic-');
	const lettered = standard.replace("-answer", "-\\u0061nswer");
	expect(alternative).not.toBe(standard);
	expect(JSON.parse(alternative)).toEqual(JSON.parse(standard));
	expect(JSON.parse(lettered)).toEqual(JSON.parse(standard));
	const [standardWord, alternativeWord, letteredWord] = [standard, alternative, lettered].map(body =>
		JSON.stringify(["message", "answer-1", "person", null, null, null, null, body, "own"]),
	);
	expect(resumeStateMaskChange("pi-envoy.answers", { records: [{ words: [standardWord] }] }, mask)).toBe(
		"encoded-state-literal",
	);
	expect(resumeStateMaskChange("pi-envoy.answers", { records: [{ words: [alternativeWord] }] }, mask)).toBe(
		"encoded-state-literal",
	);
	expect(resumeStateMaskChange("pi-envoy.answers", { records: [{ words: [letteredWord] }] }, mask)).toBe(
		"encoded-state-literal",
	);
	// Any state, any string: an escape of a held literal outside an Envoy word is the same value.
	expect(resumeStateMaskChange("core.example", { note: "\\u0073ynthetic-store-mask-stable-394721" }, mask)).toBe(
		"encoded-state-literal",
	);
	// Control: the same escapes of a value the mask does not hold find nothing.
	expect(
		resumeStateMaskChange("core.example", { note: "\\u0073ynthetic-store-mask-other-000000" }, mask),
	).toBeUndefined();
	// The surrogate escapes of an astral character decode to the character: `\ud835\udc1a` is MATHEMATICAL BOLD SMALL A.
	const astral = "synthetic-\u{1d41a}stral-value-660213";
	await joinMask(dir, [QUOTED, astral]);
	const astralMask = manager.storeMask()!;
	expect(
		resumeStateMaskChange("core.example", { note: "synthetic-\\ud835\\udc1astral-value-660213" }, astralMask),
	).toBe("encoded-state-literal");
});

it("finds a held literal at an intermediate JSON decode level", async () => {
	const slash = "synthetic-\\next-value-513402";
	const control = "synthetic-next-value-314581";
	const dir = directory();
	const configuration = await settings(dir);
	const manager = SessionManager.create(dir.path(), dir.join("reader-escape"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	cleanup.push(() => manager.close());
	bind(manager, dir, configuration);
	await joinMask(dir, [slash, control]);
	const mask = manager.storeMask()!;
	const encodeInitialS = /^"s/;
	const check = (note: string) => resumeStateMaskChange("core.example", { note }, mask);
	const encoded = JSON.stringify(slash).replace(encodeInitialS, '"\\u0073');
	const encodedControl = JSON.stringify(control).replace(encodeInitialS, '"\\u0073');
	// The ordinary JSON spelling and an alternate spelling without a literal backslash are positive controls.
	expect(mask.hasLiteral(slash)).toBe(true);
	expect(JSON.parse(encoded)).toBe(slash);
	expect(check(JSON.stringify(slash))).toBe("base-state-literal");
	expect(check(encodedControl)).toBe("encoded-state-literal");
	// This spelling is valid JSON and denotes the same held literal as the positive control: its first decode spells
	// the literal, and its second decodes the literal's own `\n` to a newline.
	expect(check(encoded)).toBe("encoded-state-literal");
});

it("a reader of the previous memory-transcript version refuses a record this build writes, and reads the session whole to find its pending retain", async () => {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	let pending = "";
	const data = await seed(dir, configuration, manager => {
		pending = window(manager, (first, last) => pendingRetain(manager, first, last));
	});
	const store = await seededStore("file", undefined, data.bytes);
	const writer = await open(store.target, store.storage, dir, configuration);
	await writer.loadHistory();
	await joinMask(dir);
	const kept = writer.appendMessage(user("kept by this build"));
	const id = writer.appendCompaction("summary of this build", undefined, kept, 100);
	await writer.flush();
	await writer.close();
	const stored = (await store.storage.readText(store.target))!;
	expect(record(stored, id).resume).toBeDefined();
	expect(holdsMasked(dir, stored, JOINED)).toBe(true);
	const query = { scope: JOINED, metadataOnly: true, resolveAppendResults: true, resolveDocuments: true };
	const readWith = (manager: SessionManager, reducer: typeof memoryTranscriptReducer) =>
		manager.readReducerWindow(reducer, query, memoryTranscriptWindow);
	// Control: this build's reader opens on the record, and finds the retain there.
	const current = await open(store.target, store.storage, dir, configuration);
	cleanup.push(() => current.close());
	expect(current.isHistoryLoaded()).toBe(false);
	expect((await readWith(current, memoryTranscriptReducer)).newestPending).toBe(pending);
	// The reader before this change: the same reducer at version 5, so the digest a record stores is that version's.
	const previous = { ...memoryTranscriptReducer, version: 5 };
	registerSessionReducer(previous, { settings: memoryTranscriptSettings });
	cleanup.push(() => registerSessionReducer(memoryTranscriptReducer, { settings: memoryTranscriptSettings }));
	const reader = await open(store.target, store.storage, dir, configuration);
	cleanup.push(() => reader.close());
	const refused = reader.isHistoryLoaded();
	const answer = await readWith(reader, previous);
	expect({ refused, newestPending: answer.newestPending }).toEqual({ refused: true, newestPending: pending });
}, 120_000);

it("reader: a pre-upgrade reader must reject a masked record or give full-read scope answers", async () => {
	const dir = directory();
	const configuration = await settings(dir);
	let pending = "";
	const seedData = await seed(dir, configuration, manager => {
		pending = window(manager, (first, last) => pendingRetain(manager, first, last));
	});
	const original = new TextDecoder().decode(seedData.bytes);
	const store = await seededStore("file", undefined, seedData.bytes);
	const before = await open(store.target, store.storage, dir, configuration);
	const query = { scope: JOINED, metadataOnly: true };
	// Control: this build accepts and answers an otherwise identical record with the original scope spelling.
	expect(before.isHistoryLoaded()).toBe(false);
	expect((await readMemoryTranscript(before, query)).newestPending).toBe(pending);
	await before.close();

	const entry = record(original, seedData.compaction);
	const resume = entry.resume;
	if (!resume) throw new Error("Expected the ordinary compaction to contain a resume record");
	const reducerId = memoryTranscriptReducer.id;
	const state = decodeReducerState(resume.reducers, reducerId);
	if (!memoryTranscriptReducer.validate(state)) throw new Error("Expected the original state to validate");
	let replaced = 0;
	for (const journalEntry of state.journal) {
		if (journalEntry.type !== "custom" || journalEntry.id !== pending) continue;
		const pendingData = journalEntry.data;
		if (!pendingData || typeof pendingData !== "object" || !("scopeCodes" in pendingData)) {
			throw new Error("Expected the retained pending entry to hold scope codes");
		}
		// A marker of a form this reader does not resolve: the first round's digest, with no key.
		pendingData.scopeCodes = toCodes(unkeyedScope(JOINED));
		replaced++;
	}
	expect(replaced).toBe(1);
	resume.reducers.states[reducerId] = encodeReducerState(state);
	const oldLine = original.split("\n").find(line => line.includes(`"id":"${seedData.compaction}"`));
	if (!oldLine) throw new Error("Expected the compaction in the physical journal");
	const changed = original.replace(oldLine, () => JSON.stringify(entry));
	expect(changed).not.toBe(original);

	const restored = await seededStore("file", undefined, new TextEncoder().encode(changed));
	const full = await openFullReference(restored.target, dir.path(), changed);
	cleanup.push(() => full.close());
	expect((await readMemoryTranscript(full, query)).newestPending).toBe(pending);
	const reader = await open(restored.target, restored.storage, dir, configuration);
	cleanup.push(() => reader.close());
	const partial = !reader.isHistoryLoaded();
	const answer = await readMemoryTranscript(reader, query);
	const acceptedButLostScope = partial && answer.newestPending !== pending;
	expect({ newestPending: answer.newestPending, acceptedButLostScope }).toEqual({
		newestPending: pending,
		acceptedButLostScope: false,
	});
});

/**
 * A record stores JOINED masked (`maskedBefore`) or as codes; a partial manager on it, with store masking off, retains
 * JOINED again and compacts. The new record's memory-transcript state as JSON text, and the retain a read finds.
 */
async function continuationWithMaskingOff(kind: { kind: MemoryStoreKind; url?: string }, maskedBefore: boolean) {
	const dir = directory();
	const configuration = await settings(dir);
	quiet();
	const data = await seed(dir, configuration);
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	const writer = await open(store.target, store.storage, dir, configuration);
	await writer.loadHistory();
	if (maskedBefore) await joinMask(dir);
	window(writer, (first, last) => pendingRetain(writer, first, last));
	const cut = writer.appendMessage(user("after the first retain"));
	writer.appendCompaction("summary of the first retain", undefined, cut, 100);
	await writer.flush();
	await writer.close();
	const manager = await open(store.target, store.storage, dir, configuration);
	cleanup.push(() => manager.close());
	manager.setStoreMasking({ enabled: () => false, agentDir: dir.path() });
	const partial = !manager.isHistoryLoaded();
	const pending = window(manager, (first, last) => pendingRetain(manager, first, last));
	const nextCut = manager.appendMessage(user("after a retain with masking off"));
	const nextId = manager.appendCompaction("summary with masking off", undefined, nextCut, 100);
	await manager.flush();
	const resume = record((await store.storage.readText(store.target))!, nextId).resume;
	return {
		partial,
		maskHolds: manager.storeMask()?.hasLiteral(JOINED) === true,
		record: resume !== undefined,
		state: resume ? JSON.stringify(decodeReducerState(resume.reducers, memoryTranscriptReducer.id)) : "",
		pending,
		newestPending: (await readMemoryTranscript(manager, { scope: JOINED, metadataOnly: true })).newestPending,
		dir,
	};
}

/** Why a build refuses the record R1 that {@link refusedRecordBuild} writes. */
type RefusalCause = "literal" | "foreign" | "later" | "unreadable";

/**
 * `text` with the memory-transcript state of the record of compaction `id` changed by `change`, under reducers this
 * build does not have, as a record a build of another memory-transcript version stores it.
 */
function otherBuildRecord(text: string, id: string, change: (state: Record<string, unknown>) => string): string {
	const entry = record(text, id);
	const resume = entry.resume;
	if (!resume) throw new Error("Expected the compaction's resume record");
	const state = decodeReducerState(resume.reducers, memoryTranscriptReducer.id) as Record<string, unknown>;
	resume.reducers.states[memoryTranscriptReducer.id] = change(state);
	(resume.reducers as { digest: string }).digest = "the reducers of another build";
	const stored = text.split("\n").find(line => line.includes(`"id":"${id}"`));
	if (!stored) throw new Error("Expected the compaction in the stored transcript");
	const changed = text.replace(stored, () => JSON.stringify(entry));
	expect(changed).not.toBe(text);
	return changed;
}

/**
 * A record R1 holds a pending retain of JOINED and one of SECOND. With `positive`, R1 stores JOINED masked for
 * `literal` and `foreign` (its mask holds JOINED); SECOND, which no mask holds then, as codes. A whole manager then
 * refuses R1 and compacts under a mask that does not hold JOINED:
 * - `literal`: its mask holds SECOND, which R1 stores as codes, so it refuses R1 and folds every entry;
 * - `foreign`: another host, with a key of its own, refuses R1 for its masked form and composes on an older record;
 * - `later`: R1's memory-transcript state names version 7, of reducers this build does not have (6 for the control);
 * - `unreadable`: R1's memory-transcript state does not decode (left as it is for the control).
 * Then the same manager retains THIRD, which no record stored masked, and compacts again. The two new records'
 * memory-transcript states as JSON text, and the omissions and fallbacks the first counted.
 */
async function refusedRecordBuild(
	kind: { kind: MemoryStoreKind; url?: string },
	cause: RefusalCause,
	positive: boolean,
	options: { keyBlocked?: boolean } = {},
) {
	const host = directory();
	const configuration = await settings(host);
	quiet();
	const data = await seed(host, configuration);
	const first = await seededStore(kind.kind, kind.url, data.bytes);
	const writer = await open(first.target, first.storage, host, configuration);
	await writer.loadHistory();
	const maskedBefore = positive && (cause === "literal" || cause === "foreign");
	if (maskedBefore) await joinMask(host);
	window(writer, (a, b) => pendingRetain(writer, a, b));
	window(writer, (a, b) => pendingRetain(writer, a, b, SECOND));
	const cut = writer.appendMessage(user("after both retains"));
	const firstId = writer.appendCompaction("summary of both retains", undefined, cut, 100);
	await writer.flush();
	await writer.close();
	let text = (await first.storage.readText(first.target))!;
	expect(record(text, firstId).resume).toBeDefined();
	expect(holdsMasked(host, text, JOINED)).toBe(maskedBefore);
	if (cause === "later") {
		text = otherBuildRecord(text, firstId, state => encodeReducerState({ ...state, version: positive ? 7 : 6 }));
	} else if (cause === "unreadable" && positive) {
		text = otherBuildRecord(text, firstId, () => "not a stored state");
	}
	const store =
		cause === "later" || cause === "unreadable"
			? await seededStore(kind.kind, kind.url, new TextEncoder().encode(text))
			: first;
	let dir = host;
	let buildConfiguration = configuration;
	if (cause === "foreign") {
		dir = directory();
		buildConfiguration = await settings(dir);
	}
	if (options.keyBlocked) fs.mkdirSync(path.join(dir.path(), "hindsight-scope.key"));
	// One instant past every record's build time.
	setSystemTime(new Date(Date.UTC(2026, 10, 2)));
	const manager = await open(store.target, store.storage, dir, buildConfiguration);
	cleanup.push(() => manager.close());
	if (cause === "literal") {
		// The same user's key, under a store mask configuration of its own: it holds SECOND, and no longer JOINED.
		const other = directory();
		await Bun.write(other.join("secrets.yml"), [SECRET, SECOND].map(value => `${plainYml(value)}\n`).join(""));
		bind(manager, other, buildConfiguration);
		expect(manager.storeMask()!.hasLiteral(SECOND)).toBe(true);
	}
	await manager.loadHistory();
	expect(manager.storeMask()!.hasLiteral(JOINED)).toBe(false);
	const before = counts();
	const kept = manager.appendMessage(user("kept by the build that refused the record"));
	const id = manager.appendCompaction("summary of the refusing build", undefined, kept, 100);
	await manager.flush();
	const counted = delta(before);
	window(manager, (a, b) => pendingRetain(manager, a, b, THIRD));
	const nextCut = manager.appendMessage(user("after a retain of a scope no record stored masked"));
	const nextId = manager.appendCompaction("summary after the third scope", undefined, nextCut, 100);
	await manager.flush();
	const stored = (await store.storage.readText(store.target))!;
	const stateOf = (compactionId: string) => {
		const resume = record(stored, compactionId).resume;
		return resume ? JSON.stringify(decodeReducerState(resume.reducers, memoryTranscriptReducer.id)) : undefined;
	};
	const masked = (scope: string) =>
		fs.existsSync(path.join(dir.path(), "hindsight-scope.key")) && !options.keyBlocked
			? JSON.stringify(toCodes(maskedScope(dir, scope)))
			: "no key";
	return {
		state: stateOf(id),
		next: stateOf(nextId),
		delta: counted,
		codes: { joined: CODES, second: JSON.stringify(toCodes(SECOND)), third: JSON.stringify(toCodes(THIRD)) },
		masked: { joined: masked(JOINED), second: masked(SECOND), third: masked(THIRD) },
	};
}

/** {@link maskedScope}, or "no key" where nothing made one in `dir`. */
function keyedForm(dir: TempDir, scope: string): string {
	return fs.existsSync(path.join(dir.path(), "hindsight-scope.key")) ? maskedScope(dir, scope) : "no key";
}

/** A manager of the same user's key under a store mask configuration of its own: it holds SECOND, and no longer JOINED. */
async function secondMask(): Promise<TempDir> {
	const other = directory();
	await Bun.write(other.join("secrets.yml"), [SECRET, SECOND].map(value => `${plainYml(value)}\n`).join(""));
	return other;
}

/**
 * A record R1 holds a pending retain of JOINED and one of SECOND; with `maskedBefore` it stores JOINED masked (else as
 * codes), and SECOND, which no mask holds then, as codes. A manager then binds a mask that holds SECOND and no longer
 * JOINED, so R1 holds a held literal, and with `rewrite` rewrites the journal, which leaves R1's record out
 * (`rewrite-epoch`). With `reopen` it closes and a new manager opens the journal; else the same manager goes on. Either
 * compacts once more. R1's line after the rewrite, the new record's memory-transcript state as JSON text, JOINED's
 * masked form, and the pending retain of JOINED with what a read of the scope finds.
 */
async function rewriteCarry(
	kind: { kind: MemoryStoreKind; url?: string },
	options: { maskedBefore: boolean; rewrite: boolean; reopen: boolean },
) {
	const host = directory();
	const configuration = await settings(host);
	quiet();
	const data = await seed(host, configuration);
	const store = await seededStore(kind.kind, kind.url, data.bytes);
	const writer = await open(store.target, store.storage, host, configuration);
	await writer.loadHistory();
	if (options.maskedBefore) await joinMask(host);
	const pending = window(writer, (a, b) => pendingRetain(writer, a, b));
	window(writer, (a, b) => pendingRetain(writer, a, b, SECOND));
	const firstCut = writer.appendMessage(user("after both retains"));
	const firstId = writer.appendCompaction("first masked resume record", undefined, firstCut, 100);
	await writer.flush();
	await writer.close();
	const before = (await store.storage.readText(store.target))!;
	expect(record(before, firstId).resume).toBeDefined();
	expect(holdsMasked(host, before, JOINED)).toBe(options.maskedBefore);
	const other = await secondMask();
	const opened = async () => {
		const manager = await open(store.target, store.storage, host, configuration);
		cleanup.push(() => manager.close());
		await manager.loadHistory();
		bind(manager, other, configuration);
		return manager;
	};
	let manager = await opened();
	expect(manager.storeMask()!.hasLiteral(JOINED)).toBe(false);
	expect(manager.storeMask()!.hasLiteral(SECOND)).toBe(true);
	if (options.rewrite) await manager.rewriteEntries();
	const rewritten = record((await store.storage.readText(store.target))!, firstId);
	if (options.reopen) {
		await manager.close();
		manager = await opened();
	}
	const cut = manager.appendMessage(user("next cut after the rewrite"));
	const id = manager.appendCompaction("resume record after the rewrite", undefined, cut, 100);
	await manager.flush();
	const resume = record((await store.storage.readText(store.target))!, id).resume;
	return {
		rewritten,
		state: resume ? JSON.stringify(decodeReducerState(resume.reducers, memoryTranscriptReducer.id)) : undefined,
		form: keyedForm(host, JOINED),
		masked: JSON.stringify(toCodes(keyedForm(host, JOINED))),
		pending,
		newestPending: (await readMemoryTranscript(manager, { scope: JOINED, metadataOnly: true })).newestPending,
	};
}

/** How {@link copiedRecordBuild} copies a session without a record's body. */
type RecordCopy = "branch" | "fork" | "reset-fork" | "entry-copies";

/**
 * R1 holds a pending retain of JOINED; with `maskedBefore` it stores JOINED masked (else as codes). The session is then
 * copied without R1's record: `branch` copies the path to a session of its own (`createBranchedSession`), `fork` forks
 * it (`forkFrom`, whose write leaves out a record of another session), `reset-fork` forks it resetting the inherited
 * cost (which drops the record as it loads), and `entry-copies` copies R1 onto another branch of the same session
 * (`appendEntryCopies`). The copy then compacts under a mask that no longer holds JOINED. R1's copy as the copy's
 * journal holds it, the new record's memory-transcript state as JSON text, and JOINED's masked form.
 */
async function copiedRecordBuild(how: RecordCopy, maskedBefore: boolean) {
	const host = directory();
	const configuration = await settings(host);
	quiet();
	const data = await seed(host, configuration);
	const store = await seededStore("file", undefined, data.bytes);
	const writer = await open(store.target, store.storage, host, configuration);
	cleanup.push(() => writer.close());
	await writer.loadHistory();
	if (maskedBefore) await joinMask(host);
	window(writer, (a, b) => pendingRetain(writer, a, b));
	const firstCut = writer.appendMessage(user("after the retain"));
	const firstId = writer.appendCompaction("masked resume record", undefined, firstCut, 100);
	await writer.flush();
	const stored = (await store.storage.readText(store.target))!;
	expect(record(stored, firstId).resume).toBeDefined();
	expect(holdsMasked(host, stored, JOINED)).toBe(maskedBefore);
	let manager = writer;
	let copyId = firstId;
	if (how === "branch") {
		writer.createBranchedSession(writer.getLeafId()!);
	} else if (how === "entry-copies") {
		writer.branch(firstCut);
		writer.appendEntryCopies([writer.getEntry(firstId)!]);
		copyId = writer.getLeafId()!;
	} else {
		const forked = await SessionManager.forkFrom(store.target, host.path(), host.join(how), store.storage, {
			suppressBreadcrumb: true,
			resetInheritedCost: how === "reset-fork",
		});
		cleanup.push(() => forked.close());
		manager = forked;
	}
	await manager.flush();
	const copyFile = manager.getSessionFile()!;
	const copyStorage = manager.getStorage();
	await manager.close();
	// The copy is opened as the next process opens it, under a mask that no longer holds the scope.
	const next = await open(copyFile, copyStorage, await secondMask(), configuration);
	cleanup.push(() => next.close());
	await next.loadHistory();
	expect(next.storeMask()!.hasLiteral(JOINED)).toBe(false);
	const cut = next.appendMessage(user("after the copy"));
	const id = next.appendCompaction("record of the copy", undefined, cut, 100);
	await next.flush();
	const text = (await copyStorage.readText(copyFile))!;
	const resume = record(text, id).resume;
	return {
		copy: record(text, copyId),
		state: resume ? JSON.stringify(decodeReducerState(resume.reducers, memoryTranscriptReducer.id)) : undefined,
		masked: JSON.stringify(toCodes(keyedForm(host, JOINED))),
	};
}

for (const kind of MEMORY_STORES.filter(store => store.kind !== "redis")) {
	const available = kind.kind === "file" || kind.kind === "sqlite" || kind.url !== undefined;
	describe.skipIf(!available)(`${kind.kind}: masked Hindsight scopes in resume records`, () => {
		it("P1c control: a partial manager on a clean base writes a record whose state holds the tail's scope codes", async () => {
			const result = await partialCleanBase(kind, false);
			expect(result.record).toBe(true);
			expect(result.codes).toBe(true);
			expect(result.maskedBuilds).toBe(0);
		}, 120_000);

		it("P1: a partial manager on a clean base stores a newly masked tail scope masked, and resumes with full-read answers", async () => {
			const result = await partialCleanBase(kind, true);
			expect(result.codes).toBe(false);
			expect(result.record).toBe(true);
			expect(result.masked).toBe(true);
			expect(result.maskedBuilds).toBe(1);
			expect(result.delta).toEqual({});
			expect(result.parity.partial).toBe(true);
			expect(result.parity.answers[0]!.newestPending).toBe(result.pending);
			expect(result.parity.answers[0]!.unfinished?.data.scopeCodes).toEqual(toCodes(JOINED));
		}, 120_000);

		it("P2c control: an append claim's scope is stored as plain text in a record's claims while the mask does not hold it", async () => {
			const result = await appendClaimScope(kind, false);
			expect(result.whole.record).toBe(true);
			expect(result.whole.raw).toBe(true);
			expect(result.fullOpen.record).toBe(true);
			expect(result.fullOpen.raw).toBe(true);
		}, 120_000);

		it("P2: a whole manager and a full open store a newly masked append-claim scope masked, with full-read answers", async () => {
			const result = await appendClaimScope(kind, true);
			expect(result.whole.raw).toBe(false);
			expect(result.whole.record).toBe(true);
			expect(result.whole.masked).toBe(true);
			// The base holds the scope as plain text: a whole manager rebuilds from every entry, counted as a fallback.
			expect(result.whole.delta).toEqual({ "fallback:base-state-literal": 1 });
			expect(result.fullOpen.raw).toBe(false);
			expect(result.fullOpen.record).toBe(true);
			expect(result.fullOpen.delta).toEqual({});
			expect(result.parity.partial).toBe(true);
			expect(result.parity.answers[0]!.appendState?.written).toBe(true);
		}, 120_000);

		it("P3: with the scope held, every later compaction writes a record, the reopen is partial, and a newer retain of the scope resumes", async () => {
			const control = await heldScopeLifetime(kind, false);
			expect(control.written).toEqual([true, true, true, true, true]);
			expect(control.codes).toBe(true);
			const result = await heldScopeLifetime(kind, true);
			expect(result.written).toEqual([true, true, true, true, true]);
			expect(result.reopenedPartial).toBe(true);
			expect(result.codes).toBe(false);
			expect(result.parity.partial).toBe(true);
			expect(result.parity.answers[0]!.newestPending).toBe(result.newer);
			expect(result.pendingKept).toBe(control.pendingKept);
			expect(result.pendingKept).toBe(1);
			expect(result.delta).toEqual({ "fallback:encoded-state-literal": 1 });
		}, 180_000);

		it("P5: after an explicit full rewrite, and on a full open, a compaction writes a record again", async () => {
			const control = await heldScopeRewrite(kind, false);
			expect(control.afterRewrite).toBe(true);
			expect(control.afterFullOpen).toBe(true);
			expect(control.codes).toBe(true);
			const result = await heldScopeRewrite(kind, true);
			expect(result.afterRewrite).toBe(true);
			expect(result.afterFullOpen).toBe(true);
			expect(result.codes).toBe(false);
		}, 180_000);

		it("two held scopes keep two masked forms: each read of a resumed record finds its own scope's state", async () => {
			const result = await twoHeldScopes(kind);
			expect(result.record).toBe(true);
			expect(result.masked).toEqual([true, true]);
			expect(result.parity.partial).toBe(true);
			expect(result.parity.answers.map(answer => answer.newestPending)).toEqual(result.pending);
		}, 120_000);

		it("a partial manager on a clean base omits a record whose built state holds a literal outside a scope, as built-state-literal", async () => {
			const control = await literalOutsideScope(kind, { whole: false, field: "document", join: false });
			expect(control.record).toBe(true);
			expect(control.held).toBe(true);
			const result = await literalOutsideScope(kind, { whole: false, field: "document", join: true });
			expect(result.record).toBe(false);
			expect(result.delta).toEqual({ "omit:built-state-literal": 1 });
		}, 120_000);

		it("a whole manager omits the record it rebuilds when its state holds a literal outside a scope, raw or as UTF-16 codes", async () => {
			const control = await literalOutsideScope(kind, { whole: true, field: "operation", join: false });
			expect(control.record).toBe(true);
			expect(control.held).toBe(true);
			const coded = await literalOutsideScope(kind, { whole: true, field: "operation", join: true });
			expect(coded.record).toBe(false);
			expect(coded.delta).toEqual({ "fallback:encoded-state-literal": 1, "omit:encoded-state-literal": 1 });
			const raw = await literalOutsideScope(kind, { whole: true, field: "document", join: true });
			expect(raw.record).toBe(false);
			expect(raw.delta).toEqual({ "fallback:base-state-literal": 1, "omit:built-state-literal": 1 });
			expect(control.fullRecord).toBe(true);
			expect(raw.fullRecord).toBe(false);
			expect(raw.fullDelta).toEqual({ "omit:built-state-literal": 1 });
		}, 120_000);

		it("reader: retains separate state for scopes with a common prefix", async () => {
			const child = `${JOINED}-child`;
			const dir = directory();
			const configuration = await settings(dir);
			const pending: string[] = [];
			const data = await seed(dir, configuration, manager => {
				for (const scope of [JOINED, child]) {
					pending.push(window(manager, (first, last) => pendingRetain(manager, first, last, scope)));
				}
			});
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await open(store.target, store.storage, dir, configuration);
			await manager.loadHistory();
			await joinMask(dir);
			const kept = manager.appendMessage(user("kept after prefix scopes"));
			const id = manager.appendCompaction("prefix scope summary", undefined, kept, 100);
			await manager.flush();
			const stored = (await store.storage.readText(store.target))!;
			await manager.close();
			const entry = record(stored, id);
			expect(entry.resume).toBeDefined();
			const serialized = JSON.stringify(decodeReducerState(entry.resume!.reducers, memoryTranscriptReducer.id));
			for (const scope of [JOINED, child]) {
				expect(serialized).not.toContain(JSON.stringify(toCodes(scope)));
				expect(serialized).toContain(JSON.stringify(toCodes(maskedScope(dir, scope))));
			}
			const read = await scopedParity(store.target, store.storage, dir, configuration, [
				{ scope: JOINED },
				{ scope: child },
			]);
			expect(read.partial).toBe(true);
			expect(pending[0]).not.toBe(pending[1]);
			expect(read.answers.map(answer => answer.newestPending)).toEqual(pending);
		}, 120_000);

		it("reader: a continuation by a different store-mask configuration keeps a previously masked marker masked", async () => {
			const source = directory();
			const configuration = await settings(source);
			const data = await seed(source, configuration);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const writer = await open(store.target, store.storage, source, configuration);
			await writer.loadHistory();
			await joinMask(source);
			const oldPosition = window(writer, (_first, last) => {
				persistRetainedThrough(writer, JOINED, last);
				return last;
			});
			const cut = writer.appendMessage(user("after the source marker"));
			const sourceId = writer.appendCompaction("source summary", undefined, cut, 100);
			await writer.flush();
			await writer.close();
			const marker = (text: string, id: string) => {
				const resume = record(text, id).resume;
				if (!resume) throw new Error("Expected a stored resume record");
				const state = decodeReducerState(resume.reducers, memoryTranscriptReducer.id);
				if (!memoryTranscriptReducer.validate(state)) throw new Error("Expected a valid memory transcript");
				for (const entry of state.journal) {
					if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
					const data = entry.data;
					if ("lastEntryId" in data && data.lastEntryId === oldPosition && "scope" in data) return data.scope;
				}
				throw new Error("Expected the original retained position marker");
			};
			const sourceText = (await store.storage.readText(store.target))!;
			expect(marker(sourceText, sourceId)).toBe(maskedScope(source, JOINED));

			const dest = directory();
			await Bun.write(dest.join("secrets.yml"), plainYml(SECRET));
			const manager = await open(store.target, store.storage, source, configuration);
			bind(manager, dest, configuration);
			cleanup.push(() => manager.close());
			expect(manager.isHistoryLoaded()).toBe(false);
			expect(manager.storeMask()!.hasLiteral(SECRET)).toBe(true);
			expect(manager.storeMask()!.hasLiteral(JOINED)).toBe(false);
			const read = await readMemoryTranscript(manager, { scope: JOINED, metadataOnly: true });
			expect(read.retained?.entryId).toBe(oldPosition);

			// Control: a scope read followed by a compaction with no new entry for it leaves the old marker masked.
			const quietCut = manager.appendMessage(user("after reading the marker"));
			const quietId = manager.appendCompaction("read-only continuation", undefined, quietCut, 100);
			await manager.flush();
			expect(marker((await store.storage.readText(store.target))!, quietId)).toBe(maskedScope(source, JOINED));

			window(manager, (first, last) => pendingRetain(manager, first, last));
			const nextCut = manager.appendMessage(user("after a new pending retain"));
			const nextId = manager.appendCompaction("same-scope continuation", undefined, nextCut, 100);
			await manager.flush();
			const nextText = (await store.storage.readText(store.target))!;
			expect(marker(nextText, nextId)).toBe(maskedScope(source, JOINED));
			// The new pending retain is stored masked too: the record holds no part of the scope.
			const nextResume = record(nextText, nextId).resume!;
			const nextState = JSON.stringify(decodeReducerState(nextResume.reducers, memoryTranscriptReducer.id));
			expect(nextState).not.toContain(CODES);
			expect(nextState).not.toContain(JOINED);
		}, 120_000);

		it("a continuation with store masking off stores a scope a record stored masked before masked again", async () => {
			const control = await continuationWithMaskingOff(kind, false);
			expect(control.record).toBe(true);
			expect(control.state).toContain(CODES);
			const result = await continuationWithMaskingOff(kind, true);
			expect(result.partial).toBe(true);
			expect(result.maskHolds).toBe(false);
			expect(result.record).toBe(true);
			expect(result.state).not.toContain(CODES);
			expect(result.state).not.toContain(JOINED);
			expect(result.state).toContain(JSON.stringify(toCodes(maskedScope(result.dir, JOINED))));
			expect(result.newestPending).toBe(result.pending);
		}, 120_000);

		it("the masked form is an HMAC-SHA-256 under this user's key, made with mode 0600 on first need: no digest without the key gives it", async () => {
			const dir = directory();
			const configuration = await settings(dir);
			quiet();
			const keyFile = path.join(dir.path(), "hindsight-scope.key");
			const data = await seed(dir, configuration, manager => {
				window(manager, (first, last) => pendingRetain(manager, first, last));
			});
			// Control: no scope was masked yet, so no key was made.
			expect(fs.existsSync(keyFile)).toBe(false);
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const manager = await open(store.target, store.storage, dir, configuration);
			cleanup.push(() => manager.close());
			await manager.loadHistory();
			await joinMask(dir);
			const kept = manager.appendMessage(user("kept after the keyed scope"));
			const id = manager.appendCompaction("keyed scope summary", undefined, kept, 100);
			await manager.flush();
			const stored = (await store.storage.readText(store.target))!;
			const state = decodeReducerState(record(stored, id).resume!.reducers, memoryTranscriptReducer.id) as {
				maskedScopes?: string[];
			};
			const text = JSON.stringify(state);
			// A digest anyone can take without the key is in no stored form, as text or as UTF-16 codes.
			const digest = unkeyedDigest(JOINED);
			expect(text).not.toContain(digest);
			expect(text).not.toContain(JSON.stringify(toCodes(digest)).slice(1, -1));
			expect(text).not.toContain(CODES);
			expect(text).not.toContain(JOINED);
			expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
			const form = maskedScope(dir, JOINED);
			expect(text).toContain(JSON.stringify(toCodes(form)));
			expect(state.maskedScopes).toEqual([form]);
		}, 120_000);

		it("a reader without this user's key (another host) refuses the record and finds the pending retain by a full read; with the key it resumes on the record", async () => {
			const host = directory();
			const configuration = await settings(host);
			quiet();
			let pending = "";
			const data = await seed(host, configuration, manager => {
				pending = window(manager, (first, last) => pendingRetain(manager, first, last));
			});
			const store = await seededStore(kind.kind, kind.url, data.bytes);
			const writer = await open(store.target, store.storage, host, configuration);
			await writer.loadHistory();
			await joinMask(host);
			const kept = writer.appendMessage(user("kept on the first host"));
			const id = writer.appendCompaction("summary on the first host", undefined, kept, 100);
			await writer.flush();
			await writer.close();
			const stored = (await store.storage.readText(store.target))!;
			expect(record(stored, id).resume).toBeDefined();
			expect(holdsMasked(host, stored, JOINED)).toBe(true);
			// Another host: another agent directory, a store mask that holds the scope too, and no key of this user's.
			const other = directory();
			const otherConfiguration = await settings(other);
			await joinMask(other);
			// One instant past every record's build time, for both reads below.
			setSystemTime(new Date(Date.UTC(2026, 10, 2)));
			const otherKey = path.join(other.path(), "hindsight-scope.key");
			const read = async () => {
				const started = performance.now();
				const reader = await open(store.target, store.storage, other, otherConfiguration);
				try {
					const answer = await readMemoryTranscript(reader, { scope: JOINED, metadataOnly: true });
					return {
						partial: !reader.isHistoryLoaded(),
						newestPending: answer.newestPending,
						ms: performance.now() - started,
					};
				} finally {
					await reader.close();
				}
			};
			const without = await read();
			// A read makes no key: only a record that stores a scope masked needs one.
			expect(fs.existsSync(otherKey)).toBe(false);
			// Control: the same reader with this user's key resumes on the record, so the key alone decides.
			fs.copyFileSync(path.join(host.path(), "hindsight-scope.key"), otherKey);
			const withKey = await read();
			expect(withKey).toMatchObject({ partial: true, newestPending: pending });
			expect(without).toMatchObject({ partial: false, newestPending: pending });
			const cost = { store: kind.kind, bytes: stored.length, withoutKeyMs: without.ms, withKeyMs: withKey.ms };
			console.log(`CROSS_HOST_READ ${JSON.stringify(cost)}`);
		}, 120_000);

		it("a whole manager that refuses a record for a literal keeps each scope that record stored masked masked, in the record it folds from every entry", async () => {
			// Control: a scope no record stored masked is stored as codes once the mask no longer holds it.
			const control = await refusedRecordBuild(kind, "literal", false);
			expect(control.state).toContain(control.codes.joined);
			const result = await refusedRecordBuild(kind, "literal", true);
			expect(Object.keys(result.delta).some(reason => reason.startsWith("fallback:"))).toBe(true);
			expect(result.state).toBeDefined();
			expect(result.state).not.toContain(result.codes.joined);
			expect(result.state).not.toContain(JOINED);
			expect(result.state).toContain(result.masked.joined);
			// The mask holds SECOND now; THIRD no record stored masked, and no mask holds: only a held or stored scope.
			expect(result.state).toContain(result.masked.second);
			expect(result.next).toContain(result.masked.joined);
			expect(result.next).toContain(result.codes.third);
		}, 180_000);

		it("a build that refuses a record of another host's key stores every scope masked, then and in each later record", async () => {
			// Control: a record of no masked form is the other host's base, and a scope no mask holds stays codes.
			const control = await refusedRecordBuild(kind, "foreign", false);
			expect(control.state).toContain(control.codes.joined);
			const result = await refusedRecordBuild(kind, "foreign", true);
			expect(result.delta).toEqual({});
			expect(result.state).toBeDefined();
			for (const scope of ["joined", "second"] as const) {
				expect(result.state).not.toContain(result.codes[scope]);
				expect(result.state).toContain(result.masked[scope]);
			}
			expect(result.state).not.toContain(JOINED);
			expect(result.state).toContain('"maskedEveryScope":true');
			// A scope first retained after that record is stored masked too: the other key's forms stay unknown here.
			expect(result.next).not.toContain(result.codes.third);
			expect(result.next).toContain(result.masked.third);
		}, 180_000);

		it("a build that refuses a record of a later memory-transcript version stores every scope masked", async () => {
			// Control: a record of other reducers that names this version and holds no masked form adds none.
			const control = await refusedRecordBuild(kind, "later", false);
			expect(control.state).toContain(control.codes.joined);
			expect(control.state).toContain(control.codes.second);
			const result = await refusedRecordBuild(kind, "later", true);
			expect(result.state).toBeDefined();
			for (const scope of ["joined", "second"] as const) {
				expect(result.state).not.toContain(result.codes[scope]);
				expect(result.state).toContain(result.masked[scope]);
			}
			expect(result.next).toContain(result.masked.third);
		}, 180_000);

		it("a rewrite that leaves a record out keeps what it stored masked: after close, reopen and compaction the next record stores the scope masked", async () => {
			// Control: a scope the record stored as codes leaves no masking to keep, and the next record stores it as codes.
			const control = await rewriteCarry(kind, { maskedBefore: false, rewrite: true, reopen: true });
			expect(control.rewritten.resume).toBeUndefined();
			expect(control.rewritten.resumeMaskPolicy).toBeUndefined();
			expect(control.state).toContain(CODES);
			// Without the rewrite the record stays, and the next build refuses it and keeps its masked form.
			const kept = await rewriteCarry(kind, { maskedBefore: true, rewrite: false, reopen: true });
			expect(kept.rewritten.resume).toBeDefined();
			expect(kept.state).not.toContain(CODES);
			const result = await rewriteCarry(kind, { maskedBefore: true, rewrite: true, reopen: true });
			expect(result.rewritten.resume).toBeUndefined();
			expect(result.rewritten.resumeMaskPolicy).toEqual({ maskedScopes: [result.form] });
			expect(result.state).toBeDefined();
			expect(result.state).not.toContain(CODES);
			expect(result.state).not.toContain(JOINED);
			expect(result.state).toContain(result.masked);
			expect(result.newestPending).toBe(result.pending);
		}, 240_000);

		it("a rewrite that leaves a record out keeps what it stored masked in the same process: the next compaction stores the scope masked", async () => {
			// Control: a scope the record stored as codes stays codes in the next record of the same manager.
			const control = await rewriteCarry(kind, { maskedBefore: false, rewrite: true, reopen: false });
			expect(control.state).toContain(CODES);
			const result = await rewriteCarry(kind, { maskedBefore: true, rewrite: true, reopen: false });
			expect(result.rewritten.resume).toBeUndefined();
			expect(result.state).toBeDefined();
			expect(result.state).not.toContain(CODES);
			expect(result.state).not.toContain(JOINED);
			expect(result.state).toContain(result.masked);
			expect(result.newestPending).toBe(result.pending);
		}, 180_000);
	});
}

it("a build that refuses a record whose memory-transcript state does not decode stores every scope masked", async () => {
	// Control: the same record, left as it is, is the build's base, and a scope no mask holds stays codes.
	const control = await refusedRecordBuild({ kind: "file" }, "unreadable", false);
	expect(control.state).toContain(control.codes.joined);
	const result = await refusedRecordBuild({ kind: "file" }, "unreadable", true);
	expect(result.state).toBeDefined();
	for (const scope of ["joined", "second"] as const) {
		expect(result.state).not.toContain(result.codes[scope]);
		expect(result.state).toContain(result.masked[scope]);
	}
}, 180_000);

it("a build that must store a scope masked and can make no key leaves the record out, never stores the scope as it is", async () => {
	// The key's path holds a directory: no key can be read there or made.
	const result = await refusedRecordBuild({ kind: "file" }, "foreign", true, { keyBlocked: true });
	expect(result.state).toBeUndefined();
	expect(result.delta).toEqual({ "omit:masked-scope-key": 1 });
	// Control: with a key, the same build writes the record, with every scope masked.
	const control = await refusedRecordBuild({ kind: "file" }, "foreign", true);
	expect(control.state).toContain(control.masked.joined);
}, 180_000);

for (const how of ["branch", "fork", "reset-fork", "entry-copies"] as const) {
	it(`a copy that leaves a record out (${how}) keeps what it stored masked: the copy's next record stores the scope masked`, async () => {
		// Control: a scope the record stored as codes leaves no masking to keep, and the copy's record stores it as codes.
		const control = await copiedRecordBuild(how, false);
		expect(control.copy.resume).toBeUndefined();
		expect(control.copy.resumeMaskPolicy).toBeUndefined();
		expect(control.state).toContain(CODES);
		const result = await copiedRecordBuild(how, true);
		expect(result.copy.resume).toBeUndefined();
		expect(result.state).toBeDefined();
		expect(result.state).not.toContain(CODES);
		expect(result.state).not.toContain(JOINED);
		expect(result.state).toContain(result.masked);
	}, 180_000);
}

it("reads a kept policy as a refused record is read: forms of this key stay masked; another key's, every scope, or an unknown shape mask every scope", async () => {
	const dir = directory();
	await settings(dir);
	quiet();
	// Not a static import: on the reviewed head, which lacks `keptResumeMaskPolicy`, that import fails to link and every
	// row of the file fails with it; read at run time, only this row fails there.
	const { keptResumeMaskPolicy, refusedRecordsMaskedScopes } =
		await import("@oh-my-pi/pi-coding-agent/hindsight/memory-transcript");
	fs.writeFileSync(path.join(dir.path(), "hindsight-scope.key"), `${"ab".repeat(32)}\n`, { mode: 0o600 });
	const own = maskedScope(dir, JOINED);
	const foreign = `[REDACTED:hindsight-scope#${"0".repeat(16)}:${"1".repeat(64)}]`;
	// Control: no record and no policy keep nothing.
	expect(refusedRecordsMaskedScopes([], [])).toEqual({ all: false, forms: new Set() });
	expect(refusedRecordsMaskedScopes([], [{ maskedScopes: [own] }])).toEqual({ all: false, forms: new Set([own]) });
	expect(refusedRecordsMaskedScopes([], [{ maskedEveryScope: true }]).all).toBe(true);
	// Every scope stored masked lists no form of another key: this user's key resolves every form the record holds.
	expect(refusedRecordsMaskedScopes([], [{ maskedScopes: [own, foreign] }])).toEqual({ all: true, forms: new Set() });
	expect(refusedRecordsMaskedScopes([], [{ maskedScopes: [own] }, { maskedEveryScope: true }])).toEqual({
		all: true,
		forms: new Set(),
	});
	expect(refusedRecordsMaskedScopes([], [{ maskedScopes: [JOINED] }]).all).toBe(true);
	expect(refusedRecordsMaskedScopes([], [{ maskedScopes: [own], keptByALaterBuild: true }]).all).toBe(true);
	expect(refusedRecordsMaskedScopes([], ["not a policy"]).all).toBe(true);
	// What a left-out record keeps: the forms it stored, of any key, joined with the policy kept before.
	const stored = (state: Record<string, unknown>, digest = sessionReducersDigest()) => ({
		reducers: { digest, states: { [memoryTranscriptReducer.id]: encodeReducerState(state) } },
	});
	const masked = stored({ journal: [], claims: [], maskedScopes: [own], version: 6 });
	expect(keptResumeMaskPolicy(masked, undefined)).toEqual({ maskedScopes: [own] });
	expect(keptResumeMaskPolicy(masked, { maskedScopes: [foreign] })).toEqual({ maskedScopes: [foreign, own].sort() });
	// A record of the previous version stored no scope masked: it keeps nothing, and nothing masks every scope.
	expect(
		keptResumeMaskPolicy(stored({ journal: [], claims: [] }, "the reducers of the previous build"), undefined),
	).toBe(undefined);
	expect(keptResumeMaskPolicy("not a record", undefined)).toEqual({ maskedEveryScope: true });
	expect(keptResumeMaskPolicy(masked, { maskedEveryScope: true })).toEqual({ maskedEveryScope: true });
});

it("opening after another host or a key removed under a live process reads the retained scope whole, and its own record restores the fast open", async () => {
	const a = directory();
	const b = directory();
	const confA = await settings(a);
	quiet();
	const seedData = await seed(a, confA);
	const store = await seededStore("file", undefined, seedData.bytes);
	const first = await open(store.target, store.storage, a, confA);
	await first.loadHistory();
	await joinMask(a);
	const pending = window(first, (start, end) => pendingRetain(first, start, end));
	const initialCut = first.appendMessage(user("kept after pending retain"));
	const initialId = first.appendCompaction("host A summary", undefined, initialCut, 100);
	await first.flush();
	await first.close();
	const initial = (await store.storage.readText(store.target))!;
	expect(record(initial, initialId).resume).toBeDefined();
	expect(holdsMasked(a, initial, JOINED)).toBe(true);
	const query = { scope: JOINED, metadataOnly: true };
	const aKeyPath = path.join(a.path(), "hindsight-scope.key");
	const cycles = [
		{ dir: b, label: "B1" },
		{ dir: a, label: "A2" },
		{ dir: b, label: "B2" },
		{ dir: a, label: "A3" },
		{ dir: a, label: "A removed" },
	];
	for (const [index, cycle] of cycles.entries()) {
		const configuration = await settings(cycle.dir);
		setSystemTime(new Date(Date.UTC(2026, 10, 2 + index)));
		// This process read and used host A's key in each earlier cycle; the file is now moved aside.
		if (cycle.label === "A removed") fs.renameSync(aKeyPath, `${aKeyPath}.retired`);
		const manager = await open(store.target, store.storage, cycle.dir, configuration);
		cleanup.push(() => manager.close());
		expect(manager.isHistoryLoaded(), cycle.label).toBe(true);
		expect((await readMemoryTranscript(manager, query)).newestPending).toBe(pending);
		// A read makes no key.
		if (cycle.label === "A removed") expect(fs.existsSync(aKeyPath)).toBe(false);
		const kept = manager.appendMessage(user(`kept by ${cycle.label}`));
		const id = manager.appendCompaction(`summary by ${cycle.label}`, undefined, kept, 100);
		await manager.flush();
		await manager.close();
		const saved = (await store.storage.readText(store.target))!;
		const resume = record(saved, id).resume;
		expect(resume, cycle.label).toBeDefined();
		const state = JSON.stringify(decodeReducerState(resume!.reducers, memoryTranscriptReducer.id));
		expect(state).toContain('"maskedEveryScope":true');
		expect(state).not.toContain(CODES);
		const sameHost = await open(store.target, store.storage, cycle.dir, configuration);
		try {
			expect(sameHost.isHistoryLoaded(), cycle.label).toBe(false);
			expect((await readMemoryTranscript(sameHost, query)).newestPending).toBe(pending);
		} finally {
			await sameHost.close();
		}
	}
}, 180_000);

it("a key replaced under a live process is honoured from its next use: a record of the new key resumes", async () => {
	const a = directory();
	const b = directory();
	const confA = await settings(a);
	quiet();
	const seedData = await seed(a, confA);
	const store = await seededStore("file", undefined, seedData.bytes);
	// Host A stores the scope masked under its key, which this process then holds.
	const first = await open(store.target, store.storage, a, confA);
	await first.loadHistory();
	await joinMask(a);
	const pending = window(first, (start, end) => pendingRetain(first, start, end));
	const aCut = first.appendMessage(user("kept by host A"));
	first.appendCompaction("host A summary", undefined, aCut, 100);
	await first.flush();
	await first.close();
	// Host B refuses that record, reads whole, and stores every scope masked under a key of its own.
	const confB = await settings(b);
	setSystemTime(new Date(Date.UTC(2026, 10, 2)));
	const hostB = await open(store.target, store.storage, b, confB);
	expect(hostB.isHistoryLoaded()).toBe(true);
	const bCut = hostB.appendMessage(user("kept by host B"));
	const bId = hostB.appendCompaction("host B summary", undefined, bCut, 100);
	await hostB.flush();
	await hostB.close();
	expect(record((await store.storage.readText(store.target))!, bId).resume).toBeDefined();
	const readA = async () => {
		const configuration = await settings(a);
		setSystemTime(new Date(Date.UTC(2026, 10, 3)));
		const reader = await open(store.target, store.storage, a, configuration);
		try {
			const answer = await readMemoryTranscript(reader, { scope: JOINED, metadataOnly: true });
			return { partial: !reader.isHistoryLoaded(), newestPending: answer.newestPending };
		} finally {
			await reader.close();
		}
	};
	// Control: under its own key, host A refuses host B's record and reads whole.
	expect(await readA()).toEqual({ partial: false, newestPending: pending });
	// Host A's key file is replaced whole by host B's key while this process lives.
	const aKey = path.join(a.path(), "hindsight-scope.key");
	fs.copyFileSync(path.join(b.path(), "hindsight-scope.key"), `${aKey}.next`);
	fs.renameSync(`${aKey}.next`, aKey);
	expect(await readA()).toEqual({ partial: true, newestPending: pending });
}, 180_000);
