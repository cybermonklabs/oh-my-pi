/**
 * `c-resume-reads`: a resume of a session whose newest compaction lies near its end reads the header and the
 * entries from that compaction's first kept entry on, in windows read back from the end, each four times the one
 * before, until one holds that entry. Of the sessions here, whose tail from that entry on is about 400 KB, this is no
 * more of the store than the tail plus one window and, since the store returns a part whole, what each window reads
 * before its start in the part it starts in. A longer tail can need windows that together are more than that. A
 * session with no compaction, with a compaction an older build wrote (no record), with a record too large, of an
 * older format or unreadable, or with no usable compaction in the second half, is read whole as before. Sessions of 1,
 * 10 and 50 MB are generated through `SessionManager` as the design report's generator made them, and stored in SQL
 * storage as a long session is: the first lines in the session row, the rest as appended parts of about 64 KiB, a line
 * over 1 MiB as a part of its own. Each open counts the rows and bytes the store returned to it, and prints them.
 *
 * Runs on SQLite always, and on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionContext, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { readRpcPromptState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionMigrations from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import {
	FileSessionStorage,
	RACED_READ_RETRIES,
	SessionReadConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { promptRecordsReducer } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { storedPromptDigestOf } from "@oh-my-pi/pi-coding-agent/session/stored-system-prompt";
import * as promptBuilder from "@oh-my-pi/pi-coding-agent/system-prompt";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { ContextUsage } from "@oh-my-pi/pi-tui/status-line/types";
import { SQL } from "bun";
import { answer, withoutCacheControl } from "../helpers/anthropic-gateway";
import { byteSize } from "../helpers/longest-value";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { type FullHistoryReadChecks, watchFullHistoryReads } from "./reducer-readers";
import {
	damageOlderLines,
	deterministic,
	FIXED_NOW,
	generateEveryKindSession,
	generatePromptedSession,
	generateSession,
	type GeneratedSession,
	KiB,
	MiB,
	openAgentSession,
	type OpenedSession,
	openFullReference,
	pathSince,
	PROMPTED_OPTIONS,
	recordsWithOffsets,
	REOPEN_IDS,
	RESUME_EXTENSIONS,
	registerFoldedCards,
	rewriteCompaction,
	shapeOf,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { reserveWrapped } from "./sql-session-lease-fixture";
import { raceAfterFirstChunk } from "./chunked-read-race";

const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
];
const TIMEOUT = 600_000;
/** Bytes of each part a long session's appends store. */
const PART_BYTES = 64 * KiB;
const FIRST_WINDOW = sessionLoader.SESSION_TAIL_FIRST_WINDOW_BYTES;
const READS_VARIANT_PADDING = "test.reads-variant.padding";
const VARIANT_PREFIX_END = 1_200_000;
const VARIANT_PART_LINE = 66_000;
const VARIANT_TAIL_PARTS = 8;
const VARIANT_TOTAL_SIZE = 1_788_000;
registerCarryRule(READS_VARIANT_PADDING, "none");

const cachedAnswerFrom = (base: number) => (turn: number) =>
	answer(base + turn, { cacheWriteTokens: 100, cacheWriteTtl: "1h" });

/** Each hook receives the same manager facade as its runner's createContext call. */
const readsStartupObservers = new WeakMap<ExtensionContext["sessionManager"], (ctx: ExtensionContext) => void>();

/** Stand-in extension matching startup session_start default-inactive tool activation. */
const readsToolActivationExtension: ExtensionFactory = pi => {
	pi.registerSessionReducer({
		id: "test.reads-variant.tool-activation",
		version: 1,
		scope: "path",
		retains: "entry count for the tool-activation stand-in",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } =>
			typeof state === "object" && state !== null && "count" in state && typeof state.count === "number",
	});
	pi.on("session_start", async () => {
		pi.registerTool({
			name: "reads_variant_status",
			label: "Reads variant status",
			description: "Stand-in tool activated during session_start.",
			parameters: type({}),
			defaultInactive: true,
			async execute() {
				return { content: [{ type: "text", text: "status recorded" }] };
			},
		});
		await pi.setActiveTools([...pi.getActiveTools(), "reads_variant_status"]);
	});
	pi.on("session_start", (_event, ctx) => readsStartupObservers.get(ctx.sessionManager)?.(ctx));
};

/** Stand-in extension matching startup resources_discover skill directory discovery. */
const readsSkillDiscoveryExtension: ExtensionFactory = pi => {
	pi.registerSessionReducer({
		id: "test.reads-variant.skill-discovery",
		version: 1,
		scope: "path",
		retains: "entry count for the skill-discovery stand-in",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } =>
			typeof state === "object" && state !== null && "count" in state && typeof state.count === "number",
	});
	pi.on("resources_discover", (_event, ctx) => ({ skillPaths: [`${ctx.cwd}/variant-skills`] }));
};

/** Read-only startup hooks leave the SDK's initial prompt unchanged. */
const readsSameInputExtension: ExtensionFactory = pi => {
	pi.registerSessionReducer({
		id: "test.reads-variant.same-input",
		version: 1,
		scope: "path",
		retains: "entry count for the same-input startup reader",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } =>
			typeof state === "object" && state !== null && "count" in state && typeof state.count === "number",
	});
	pi.on("session_start", (_event, ctx) => {
		ctx.getSystemPrompt();
		ctx.getContextUsage();
	});
	pi.on("session_start", (_event, ctx) => readsStartupObservers.get(ctx.sessionManager)?.(ctx));
	pi.on("resources_discover", () => ({ skillPaths: [] }));
};

function variantOptions(workDir: string, context: string, sameInputs = false): Partial<CreateAgentSessionOptions> {
	return {
		appendSystemPrompt: "You review the parser changes of this repository.",
		contextFiles: [{ path: path.join(workDir, "AGENTS.md"), content: context }],
		toolNames: ["read"],
		extensions: sameInputs ? [readsSameInputExtension] : [readsToolActivationExtension, readsSkillDiscoveryExtension],
		mergeDiscoveredSkillPaths: true,
		settings: Settings.isolated({
			"providers.cacheRetention": "long",
			"compaction.enabled": false,
			"retry.enabled": false,
		}),
	};
}

interface VariantSession {
	file: string;
	digest: string | undefined;
	system: string;
}

/**
 * Seed one >1 MiB session through the real writer with a compaction near the end and identical tail part layout:
 * `withPrompt: true` uses a prefix-bound model that writes a `system-prompt` entry before the cut; `false` writes none.
 */
async function seedReadsVariant(workDir: string, withPrompt: boolean, sameInputs = false): Promise<VariantSession> {
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(workDir, path.join(workDir, withPrompt ? "prompted" : "baseline"), storage, {
		suppressBreadcrumb: true,
	});
	manager.appendModelChange(withPrompt ? "anthropic/claude-opus-5-5" : "anthropic/claude-sonnet-4-6");
	const opened = await openAgentSession(
		"",
		workDir,
		storage,
		{ ...variantOptions(workDir, "Build with make.", sameInputs), sessionManager: manager },
		cachedAnswerFrom(withPrompt ? 100 : 500),
	);
	try {
		await initializeExtensions(opened.session, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(JSON.stringify(error));
			},
		});
		await opened.session.prompt("first");
		await opened.session.prompt("second");
		// Every reply records its prompt's digest; only a prefix-bound model also stores the prompt's blocks.
		const recorded = manager.readReducer(promptRecordsReducer, undefined).recordedPromptDigest;
		if (!recorded) throw new Error("Expected each reply to record its prompt digest");
		const storedOnBranch = manager.getBranchView().filter(entry => storedPromptDigestOf(entry) !== undefined);
		if (withPrompt) {
			if (!storedOnBranch.some(entry => storedPromptDigestOf(entry) === recorded)) {
				throw new Error("Expected the prefix-bound model to store the system-prompt entry before the cut");
			}
		} else if (storedOnBranch.length > 0) {
			throw new Error("Expected the no-prompt baseline to store no system-prompt entry");
		}
		const digest = withPrompt ? recorded : undefined;
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted variant session");
		// Pad to an exact part-aligned prefix boundary above 1 MiB so both variants share identical tail parts.
		while (Bun.file(file).size < VARIANT_PREFIX_END - 190_000) {
			manager.appendCustomEntry(READS_VARIANT_PADDING, { text: "p".repeat(60_000) });
			await manager.flush();
		}
		const beforeProbe = Bun.file(file).size;
		manager.appendCustomEntry(READS_VARIANT_PADDING, { text: "p".repeat(60_000) });
		await manager.flush();
		const afterProbe = Bun.file(file).size;
		const overhead = afterProbe - beforeProbe - 60_000;
		const prefixNeed = VARIANT_PREFIX_END - afterProbe - overhead;
		if (prefixNeed < PART_BYTES) {
			throw new Error(`Expected alignment padding >= PART_BYTES, got ${prefixNeed}`);
		}
		manager.appendCustomEntry(READS_VARIANT_PADDING, { text: "p".repeat(prefixNeed) });
		await manager.flush();
		expect(Bun.file(file).size).toBe(VARIANT_PREFIX_END);
		for (let index = 0; index < VARIANT_TAIL_PARTS; index++) {
			manager.appendCustomEntry(READS_VARIANT_PADDING, { text: "p".repeat(VARIANT_PART_LINE - overhead) });
		}
		const keep = manager.appendMessage(user("keep this request"));
		manager.appendCompaction("summary of the earlier turns", undefined, keep, 1000);
		opened.session.agent.replaceMessages(opened.session.buildDisplaySessionContext().messages);
		await opened.session.prompt("after the compaction");
		if (withPrompt) {
			expect(manager.getBranchView().filter(entry => storedPromptDigestOf(entry) === digest)).toHaveLength(1);
		}
		await manager.flush();
		const beforeTrail = Bun.file(file).size;
		const trailNeed = VARIANT_TOTAL_SIZE - beforeTrail - overhead;
		if (trailNeed < 0) {
			throw new Error(`Tail exceeded VARIANT_TOTAL_SIZE (${beforeTrail} > ${VARIANT_TOTAL_SIZE})`);
		}
		manager.appendCustomEntry(READS_VARIANT_PADDING, { text: "p".repeat(trailNeed) });
		await manager.flush();
		expect(Bun.file(file).size).toBe(VARIANT_TOTAL_SIZE);
		return {
			file,
			digest,
			system: withoutCacheControl(opened.requests.at(-1)?.system),
		};
	} finally {
		await opened.close();
	}
}

/** Rows, values' bytes and statements a store's client returned while `counting` is on. */
class Counter {
	counting = false;
	rows = 0;
	bytes = 0;
	statements = 0;

	reset(): void {
		this.rows = 0;
		this.bytes = 0;
		this.statements = 0;
	}

	/** `client` with every statement's returned rows counted, its transactions' and reserved connections' too. */
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const exec = async (
			executor: SqlSessionStorageTransaction,
			query: string,
			values: unknown[] | undefined,
		): Promise<SqlSessionStorageResult> => {
			const rows = await executor.unsafe(query, values);
			if (
				!this.counting ||
				!query.includes("_parts") ||
				!/\bselect\b/i.test(query) ||
				/\b(insert|update|delete)\b/i.test(query)
			)
				return rows;
			this.statements++;
			const results = rows.length > 0 && rows.every(Array.isArray) ? (rows as unknown[][]) : [rows];
			for (const result of results) {
				for (const row of result as Array<Record<string, unknown>>) {
					this.rows++;
					for (const [column, value] of Object.entries(row)) {
						// On PostgreSQL a part's identity is the transaction that wrote it, whose digits grow with the server's use.
						if (column !== "first_id") this.bytes += byteSize(value);
					}
				}
			}
			return rows;
		};
		const counted = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe: (query, values) => exec(executor, query, values),
		});
		return {
			options: client.options,
			unsafe: (query, values) => exec(client, query, values),
			transaction: callback => client.transaction(async transaction => callback(counted(transaction))),
			...reserveWrapped(client, counted),
		};
	}
}

let tableSeq = 0;

/** One backend's store: a fresh table, the counter on its client, and the cleanup that drops the tables. */
class Db {
	readonly table = `omp_m6_reads_${process.pid}_${Date.now().toString(36)}_${tableSeq++}`;
	readonly client: InstanceType<typeof SQL>;
	readonly counter = new Counter();
	readonly #dir: TempDir | undefined;

	constructor(adapter: SqlSessionStorageAdapter, url: string) {
		if (adapter === "sqlite") {
			this.#dir = TempDir.createSync("@omp-m6-reads-sqlite-");
			this.client = new SQL(`sqlite:${this.#dir.join("sessions.sqlite")}`);
		} else {
			this.client = new SQL(url);
		}
	}

	open(): Promise<SqlSessionStorage> {
		return SqlSessionStorage.create({ client: this.counter.wrap(this.client), table: this.table });
	}

	async close(): Promise<void> {
		await dropSessionStoreTables(this.client, this.table);
		await this.client.end();
		this.#dir?.removeSync();
	}
}

/** Store the file `file` at `target` as a long session stores it: its first two lines whole, then 64 KiB appends. */
async function store(storage: SqlSessionStorage, file: string, target: string): Promise<void> {
	const bytes = await Bun.file(file).bytes();
	let head = 0;
	for (let lines = 0; lines < 2; lines++) head = bytes.indexOf(0x0a, head) + 1;
	await storage.writeText(target, Buffer.from(bytes.subarray(0, head)).toString("utf8"));
	const writer = storage.openWriter(target);
	let at = head;
	while (at < bytes.length) {
		let end = Math.min(at + PART_BYTES, bytes.length);
		// Cut at a line end, as an append of whole entries does.
		const newline = bytes.indexOf(0x0a, end - 1);
		end = newline === -1 ? bytes.length : newline + 1;
		// An entry longer than 1 MiB is appended alone, which stores it as one part.
		const line = bytes.lastIndexOf(0x0a, end - 2) + 1;
		if (line > at && end - line > MiB) end = line;
		await writer.append(Buffer.from(bytes.subarray(at, end)).toString("utf8"));
		at = end;
	}
	await writer.close();
	await storage.drain();
}

/** A session `name` for the cases: generated, then changed by `change` where given. */
interface Case {
	name: string;
	session: GeneratedSession;
	/** The open reads from the newest compaction on. */
	partial: boolean;
	/** The resume masks its store. */
	masked?: true;
	/** The first window starts more than 1 MiB inside a part, a line appended alone. */
	longLine?: true;
}

/** Masks what `manager` stores, and gives the secret file `file` a new value 48 minutes of session time after its last. */
function withChangingSecret(file: string, agentDir: string): (manager: SessionManager) => () => Promise<void> {
	return manager => {
		let change = 0;
		const value = () => `synthetic-pod-token-${change}-7f3a90`;
		fs.writeFileSync(file, value());
		manager.setStoreMasking({ enabled: () => true, agentDir });
		return async () => {
			manager.appendMessage(user(`the token is ${value()}`));
			await manager.flush();
			change++;
			fs.writeFileSync(file, value());
			setSystemTime(new Date(Date.now() + 48 * 60_000));
		};
	};
}

/** The first window back from the end that holds the line at `offset` of a session of `size` bytes. */
function windowHolding(size: number, offset: number): number {
	let window = FIRST_WINDOW;
	while (size - window > offset) window *= 4;
	return window;
}

/**
 * The bytes each window up to `window` reads before its start, in the part of the session at `target` it starts in: the
 * store returns a part whole.
 */
async function bytesBeforeWindows(db: Db, target: string, size: number, window: number): Promise<number> {
	const parts: { start_offset: number | string }[] = await db.client.unsafe(
		`SELECT start_offset FROM ${db.table}_parts WHERE path = '${target}'`,
	);
	const starts = parts.map(part => Number(part.start_offset));
	let bytes = 0;
	for (let read = FIRST_WINDOW; read <= window; read *= 4) {
		// A window's read begins at the byte before it, which says whether a line starts there.
		bytes += size - read - Math.max(...starts.filter(start => start < size - read));
	}
	return bytes;
}

describe("c-resume-reads: what a resume reads of the store", () => {
	let root: TempDir;
	const cases: Case[] = [];

	beforeAll(async () => {
		root = TempDir.createSync("@omp-m6-reads-");
		const at = (name: string) => {
			const dir = path.join(root.path(), name);
			return dir;
		};
		// The design report's layout: a compaction every 8 MB, the last one 300 KB before the end.
		for (const [name, bytes] of [
			["1 MB", 1 * MiB],
			["10 MB", 10 * MiB],
			["50 MB", 50 * MiB],
		] as const) {
			cases.push({
				name,
				session: await generatePromptedSession(at(name), bytes, { every: 8 * MiB, lastBefore: 300 * KiB }),
				partial: true,
			});
		}
		cases.push({
			name: "1.6 MB with a line of 1.25 MB where the window starts",
			session: await generatePromptedSession(at("long-line"), 1.6 * MiB, {
				lastBefore: 150 * KiB,
				attach: manager => {
					// Several strings: persistence cuts one of over 500,000 characters.
					manager.appendCustomEntry(READS_VARIANT_PADDING, { text: Array(4).fill("p".repeat(320 * KiB)) });
					return async () => {};
				},
			}),
			partial: true,
			longLine: true,
		});
		const changing = at("changing-secret");
		fs.mkdirSync(changing, { recursive: true });
		process.env.READS_TEST_TOKEN_FILE = path.join(changing, "pod-token");
		// A record from a clock ahead of the resume's is refused.
		setSystemTime(new Date(Date.now() - 24 * 60 * 60_000));
		try {
			cases.push({
				name: "4 MB with a secret file that changes before each compaction",
				session: await generatePromptedSession(changing, 4 * MiB, {
					every: 512 * KiB,
					lastBefore: 300 * KiB,
					attach: withChangingSecret(process.env.READS_TEST_TOKEN_FILE, changing),
				}),
				partial: true,
				masked: true,
			});
		} finally {
			setSystemTime();
		}
		const fallback = (name: string, session: GeneratedSession) => cases.push({ name, session, partial: false });
		fallback("no compaction", await generateSession(at("none"), 1.5 * MiB));
		const newest = async (name: string, change: (resume: Record<string, unknown>) => unknown) => {
			const session = await generateSession(at(name), 1.5 * MiB, { lastBefore: 300 * KiB });
			await rewriteCompaction(session.file, session.compactions.at(-1)!, compaction => {
				const resume = change(compaction.resume as unknown as Record<string, unknown>);
				if (resume === undefined) delete compaction.resume;
				else Object.assign(compaction, { resume });
			});
			fallback(name, session);
		};
		await newest("an older build's compaction (no record)", () => undefined);
		await newest("a record too large", resume => ({
			...resume,
			carried: [
				...(resume.carried as unknown[]),
				{
					entry: {
						type: "custom",
						id: "padding",
						parentId: null,
						timestamp: "",
						customType: "pad",
						data: "x".repeat(300 * KiB),
					},
					onPath: false,
				},
			],
		}));
		await newest("a record of an older format", resume => ({ ...resume, version: 0 }));
		await newest("an unreadable record", resume => ({ ...resume, entryCount: -1 }));
		await newest("a record built under other carry rules", resume => ({ ...resume, rules: "other rules" }));
		await newest("a record built under other reducer settings", resume => ({
			...resume,
			reducers: { ...(resume.reducers as Record<string, unknown>), digest: "other settings" },
		}));
		fallback(
			"no usable compaction in the second half",
			await generateSession(at("early"), 1.5 * MiB, { firstAt: 300 * KiB }),
		);
	}, TIMEOUT);

	afterAll(() => {
		delete process.env.READS_TEST_TOKEN_FILE;
		root?.removeSync();
	});

	afterEach(() => vi.restoreAllMocks());
	for (const { adapter, url } of BACKENDS) {
		it.skipIf(!url)(
			`rejects a peer replacement during the recovery snapshot without splicing mixed history (${adapter})`,
			async () => {
				const db = new Db(adapter, url ?? "");
				let manager: SessionManager | undefined;
				try {
					// A one-page SQL read already owns a coherent snapshot before its first chunk is yielded.
					// Use the 10 MiB body so the replacement races queries, not iteration of one completed query.
					const source = cases[1]!.session;
					const file = path.join(root.path(), `recovery-${adapter}.jsonl`);
					await Bun.write(file, await Bun.file(source.file).bytes());
					await damageOlderLines(file, "inserted junk");
					const records = await recordsWithOffsets(file);
					const cut = records.find(record => record.entry.id === source.cut);
					if (!cut) throw new Error("Expected the generated compaction's cut");
					const holder = await db.open();
					const target = `/sessions/m6/recovery-${adapter}.jsonl`;
					await store(holder, file, target);
					const reader = await db.open();
					const before = { ...SessionManager.transcriptLoads };
					manager = await SessionManager.open(target, root.path(), reader, { suppressBreadcrumb: true });
					expect(pathSince(before)).toBe("partial");
					const identity = manager.getSessionId();
					const leaf = manager.getLeafId();
					const header = JSON.stringify(manager.getHeader());
					const text = await Bun.file(file).text();
					const compaction = records.find(record => record.entry.id === source.compactions.at(-1));
					if (!compaction || compaction.entry.type !== "compaction") {
						throw new Error("Expected the compaction whose successful window recovery proves");
					}
					const size = Buffer.byteLength(text);
					expect(size).toBeGreaterThan(2 * MiB);
					const window = windowHolding(size, cut.offset);
					const proofFrom = size - window - 1;
					const olderSummaryAt = text.indexOf("summary 1");
					expect(olderSummaryAt).toBeGreaterThanOrEqual(0);
					expect(Buffer.byteLength(text.slice(0, olderSummaryAt))).toBeLessThan(proofFrom);
					const summary = JSON.stringify(compaction.entry.summary);
					expect(window).toBe(FIRST_WINDOW);
					expect(compaction.offset).toBeGreaterThanOrEqual(proofFrom);
					const at = text.indexOf(compaction.line);
					expect(Buffer.byteLength(text.slice(0, at))).toBe(compaction.offset);
					const replacement = compaction.line.replace(
						`"summary":${summary}`,
						`"summary":${JSON.stringify(compaction.entry.summary.toUpperCase())}`,
					);
					const changed = text.replace(compaction.line, replacement);
					expect(changed).not.toBe(text);
					expect(Buffer.byteLength(changed)).toBe(size);
					expect(changed.slice(0, at)).toBe(text.slice(0, at));
					// The ordinary prefix contributes exactly cut.offset bytes. The next byte belongs to recovery:
					// replace the body after that snapshot has started, through the real independent writer.
					const race = raceAfterFirstChunk(
						reader,
						target,
						() => holder.writeTextAtomic(target, changed),
						cut.offset + 1,
					);
					await expect(manager.loadHistory()).rejects.toThrow("do not match its resume record");
					expect(race.ran).toBe(true);
					expect(manager.isHistoryLoaded()).toBe(false);
					expect(manager.getSessionId()).toBe(identity);
					expect(manager.getLeafId()).toBe(leaf);
					expect(JSON.stringify(manager.getHeader())).toBe(header);
					expect(SessionManager.transcriptLoads.recovery - before.recovery).toBeGreaterThan(0);
					expect(SessionManager.transcriptLoads.history - before.history).toBe(0);
					const stored = await db.open();
					expect(await stored.readText(target)).toBe(changed);
					await manager.close();
					manager = undefined;
					expect(await stored.readText(target)).toBe(changed);
				} finally {
					await manager?.close();
					await db.close();
				}
			},
			TIMEOUT,
		);
		it.skipIf(!url)(
			`preserves the native read conflict when every recovery snapshot is replaced (${adapter})`,
			async () => {
				const db = new Db(adapter, url ?? "");
				let manager: SessionManager | undefined;
				try {
					const file = path.join(root.path(), `recovery-conflicts-${adapter}.jsonl`);
					await Bun.write(file, await Bun.file(cases[1]!.session.file).bytes());
					await damageOlderLines(file, "inserted junk");
					const text = await Bun.file(file).text();
					const size = Buffer.byteLength(text);
					expect(size).toBeGreaterThan(2 * MiB);
					const records = await recordsWithOffsets(file);
					const newest = records.findLast(record => record.entry.type === "compaction");
					if (!newest || newest.entry.type !== "compaction") throw new Error("Expected the newest compaction");
					const changed = text.replace(
						newest.line,
						newest.line.replace(
							`"summary":${JSON.stringify(newest.entry.summary)}`,
							`"summary":${JSON.stringify(newest.entry.summary.toUpperCase())}`,
						),
					);
					expect(changed).not.toBe(text);
					expect(Buffer.byteLength(changed)).toBe(size);
					const holder = await db.open();
					const target = `/sessions/m6/recovery-conflicts-${adapter}.jsonl`;
					await store(holder, file, target);
					const reader = await db.open();
					manager = await SessionManager.open(target, root.path(), reader, { suppressBreadcrumb: true });
					expect(manager.isHistoryLoaded()).toBe(false);
					const identity = manager.getSessionId();
					const leaf = manager.getLeafId();
					const before = { ...SessionManager.transcriptLoads };
					const readChunks = reader.readChunks.bind(reader);
					let recoveryReads = 0;
					let nativeError: unknown;
					let stored = text;
					vi.spyOn(reader, "readChunks").mockImplementation((chunkPath: string, ...rest: unknown[]) => {
						const pass = { readChunks };
						if (chunkPath === target && rest[1] === "stored" && rest[2] === size) {
							recoveryReads++;
							raceAfterFirstChunk(pass, target, async () => {
								stored = stored === text ? changed : text;
								await holder.writeTextAtomic(target, stored);
							});
						}
						return (async function* () {
							try {
								yield* Reflect.apply(pass.readChunks, pass, [chunkPath, ...rest]);
							} catch (error) {
								nativeError = error;
								throw error;
							}
						})();
					});
					const loading = manager.loadHistory();
					await expect(loading).rejects.toBeInstanceOf(SessionReadConflictError);
					await expect(loading).rejects.toBe(nativeError);
					expect(recoveryReads).toBe(RACED_READ_RETRIES + 1);
					expect(SessionManager.transcriptLoads.recovery - before.recovery).toBe(RACED_READ_RETRIES + 1);
					expect(SessionManager.transcriptLoads.history - before.history).toBe(0);
					expect(manager.isHistoryLoaded()).toBe(false);
					expect(manager.getSessionId()).toBe(identity);
					expect(manager.getLeafId()).toBe(leaf);
					const verification = await db.open();
					expect(await verification.readText(target)).toBe(stored);
					await manager.close();
					manager = undefined;
					expect(await verification.readText(target)).toBe(stored);
				} finally {
					await manager?.close();
					await db.close();
				}
			},
			TIMEOUT,
		);
		it.skipIf(!url)(
			`reads the tail and one window by the partial path, and the whole session where it must (${adapter})`,
			async () => {
				const db = new Db(adapter, url ?? "");
				const report: string[] = [];
				// Every case is opened and measured before any is judged, so a failure still prints them all.
				const observed: unknown[] = [];
				const expected: unknown[] = [];
				try {
					const storage = await db.open();
					for (const item of cases) {
						const target = `/sessions/m6/${item.name.replaceAll(/[^a-z0-9]+/gi, "-")}.jsonl`;
						await store(storage, item.session.file, target);
						const records = await recordsWithOffsets(item.session.file);
						const size = Bun.file(item.session.file).size;
						const beforeFences = SessionManager.historyFenceHits.total;
						const reader = await db.open();
						const before = { ...SessionManager.transcriptLoads };
						db.counter.reset();
						db.counter.counting = true;
						const manager = await SessionManager.open(target, "/sessions/m6", reader, {
							suppressBreadcrumb: true,
						});
						let opened: OpenedSession | undefined;
						const phases: unknown[] = [];
						const capture = (phase: string) =>
							phases.push({
								phase,
								loaded: manager.isHistoryLoaded(),
								partial: SessionManager.transcriptLoads.partial - before.partial,
								full: SessionManager.transcriptLoads.full - before.full,
								history: SessionManager.transcriptLoads.history - before.history,
								recovery: SessionManager.transcriptLoads.recovery - before.recovery,
								fences: SessionManager.historyFenceHits.total - beforeFences,
								rows: db.counter.rows,
								bytes: db.counter.bytes,
								statements: db.counter.statements,
							});
						capture("open");
						const openBytes = db.counter.bytes;
						if (item.partial) {
							opened = await openAgentSession(target, path.dirname(item.session.file), reader, {
								...PROMPTED_OPTIONS,
								settings: Settings.isolated({
									"compaction.enabled": false,
									"retry.enabled": false,
									"secrets.maskSessionStore": item.masked === true,
								}),
								sessionManager: manager,
							});
							capture("SDK");
							const errors: unknown[] = [];
							await initializeExtensions(opened.session, {
								reportSendError: (_action, error) => errors.push(error),
								reportRuntimeError: error => errors.push(error),
							});
							expect(errors).toEqual([]);
							capture("hooks");
							await opened.session.prompt("one measured turn");
							expect(opened.requests).toHaveLength(1);
							capture("first request");
							expect(manager.isHistoryLoaded()).toBe(false);
							expect(SessionManager.transcriptLoads.history - before.history).toBe(0);
							expect(SessionManager.transcriptLoads.recovery - before.recovery).toBe(0);
							expect(SessionManager.historyFenceHits.total - beforeFences).toBe(0);
						}
						if (!item.partial) await manager.admitHistory();
						db.counter.counting = false;
						const took = manager.isHistoryLoaded() ? "full" : pathSince(before);
						const { rows, bytes, statements } = db.counter;
						expect(rows).toBeGreaterThan(0);
						report.push(
							`${adapter} | ${item.name} | ${size} bytes | ${took} | ${rows} rows | ${bytes} bytes | ${statements} statements | phases ${JSON.stringify(phases)}`,
						);
						const entries = records.slice(1).map(record => record.entry as SessionEntry);
						if (item.partial) {
							const cut = records.find(
								record => record.entry.type !== "session" && record.entry.id === item.session.cut,
							)!;
							const tail = size - cut.offset;
							const window = windowHolding(size, cut.offset);
							const beforeWindows = await bytesBeforeWindows(db, target, size, window);
							if (item.longLine) expect(beforeWindows).toBeGreaterThan(MiB);
							const bound = tail + window + beforeWindows;
							const prompt = records.find(
								({ entry }) => entry.type !== "session" && storedPromptDigestOf(entry) !== undefined,
							)!;
							expect(prompt.offset).toBeLessThan(cut.offset);
							const promptBytes = Buffer.byteLength(prompt.line) + 1;
							report.push(
								`${adapter} | ${item.name} bound | tail ${tail} + window ${window} + ${beforeWindows} before the windows in their parts = ${bound} bytes | ${bytes} bytes read, ${bytes - openBytes} of them after the open | stored prompt's line ${promptBytes} bytes at ${prompt.offset}, cut at ${cut.offset}`,
							);
							const fromCut = entries.slice(entries.findIndex(entry => entry.id === item.session.cut));
							const withRecord = entries.filter(
								entry => entry.type === "compaction" && entry.resume !== undefined,
							);
							observed.push({
								name: item.name,
								took,
								compactionsWithRecord: withRecord.map(entry => entry.id),
								bytesWithinTailAndWindow: bytes <= bound,
								// Also the parts the window's start and the cut fall in, the header's slice and the prompt's.
								rowsWithinTailAndWindow: rows <= Math.ceil((tail + window) / PART_BYTES) + 4,
								bytesAfterOpen: bytes - openBytes,
								loaded: manager.isHistoryLoaded(),
								// Every entry from the cut on is held; the accessors that list entries meet the fence.
								entriesFromCut: shapeOf(fromCut.flatMap(entry => manager.getEntry(entry.id) ?? [])),
							});
							expected.push({
								name: item.name,
								took: "partial",
								compactionsWithRecord: item.session.compactions,
								bytesWithinTailAndWindow: true,
								rowsWithinTailAndWindow: true,
								// The plugins' skill folders have start-up read the stored prompt's line, inside the bound above.
								bytesAfterOpen: RESUME_EXTENSIONS.length > 0 ? promptBytes : 0,
								loaded: false,
								entriesFromCut: shapeOf(fromCut),
							});
						} else {
							observed.push({
								name: item.name,
								took,
								loaded: manager.isHistoryLoaded(),
								entries: shapeOf(manager.getEntries()),
							});
							expected.push({ name: item.name, took: "full", loaded: true, entries: shapeOf(entries) });
						}
						if (opened) await opened.close();
						else await manager.close();
						if (item.partial) {
							const baselineWriter = await db.open();
							await store(baselineWriter, item.session.file, target);
							const baselineReader = await db.open();
							Object.defineProperty(baselineReader, "readChunks", { value: undefined });
							db.counter.reset();
							db.counter.counting = true;
							const baselineBefore = { ...SessionManager.transcriptLoads };
							const baseline = await SessionManager.open(target, "/sessions/m6", baselineReader, {
								suppressBreadcrumb: true,
							});
							db.counter.counting = false;
							expect(pathSince(baselineBefore)).toBe("full");
							expect(baseline.isHistoryLoaded()).toBe(true);
							expect(db.counter.rows).toBeGreaterThan(0);
							expect(db.counter.bytes).toBeGreaterThanOrEqual(size);
							report.push(
								`${adapter} | ${item.name} full reference | ${size} bytes | full | ${db.counter.rows} rows | ${db.counter.bytes} bytes | ${db.counter.statements} statements`,
							);
							await baseline.close();
						}
					}
				} finally {
					console.log(
						`resume reads (adapter | session | size | path | rows | bytes | statements):\n${report.join("\n")}`,
					);
					await db.close();
				}
				expect(observed).toEqual(expected);
			},
			TIMEOUT,
		);
	}

	const variantFixtures = new Map<
		string,
		{
			workDir: string;
			baseline: VariantSession;
			prompted: VariantSession;
			fullSystem: string;
			hookSystem: string[] | undefined;
			hookUsage: ContextUsage | undefined;
		}
	>();
	const loadVariantFixtures = async (context: string, sameInputs: boolean) => {
		const cached = variantFixtures.get(context);
		if (cached) return cached;
		const workDir = path.join(root.path(), sameInputs ? "same-prompt-variant" : "stored-prompt-variant");
		await Bun.write(
			path.join(workDir, "variant-skills/check/SKILL.md"),
			"---\nname: reads-variant-check\ndescription: Inspect the parser state for the reads variant.\n---\nInspect parser state.\n",
		);
		if (variantFixtures.size === 0) {
			// Reducer declarations are process-wide: warm all variants before caching their first records.
			// The same factories keep their owners even when a scenario loads them at different inline indices.
			const storage = new FileSessionStorage();
			const declarations = await openAgentSession("", workDir, storage, {
				extensions: [readsToolActivationExtension, readsSkillDiscoveryExtension, readsSameInputExtension],
				sessionManager: SessionManager.create(workDir, path.join(workDir, "declarations"), storage, {
					suppressBreadcrumb: true,
				}),
			});
			await declarations.close();
		}
		const baseline = await seedReadsVariant(workDir, false, sameInputs);
		const prompted = await seedReadsVariant(workDir, true, sameInputs);
		expect(prompted.system).toContain("Build with make.");
		expect(prompted.system).not.toContain("Build with ninja.");
		let hookSystem: string[] | undefined;
		let hookUsage: ContextUsage | undefined;
		const fullManager = await openFullReference(prompted.file, workDir, await Bun.file(prompted.file).bytes());
		const full = await openAgentSession(
			"",
			workDir,
			fullManager.getStorage(),
			{
				...variantOptions(workDir, context, sameInputs),
				sessionManager: fullManager,
			},
			cachedAnswerFrom(6000),
		);
		const hookManager = full.session.extensionRunner?.createContext().sessionManager;
		let fullSystem: string;
		try {
			if (!hookManager) throw new Error("Expected the declared startup extension");
			readsStartupObservers.set(hookManager, ctx => {
				hookSystem = ctx.getSystemPrompt();
				hookUsage = ctx.getContextUsage();
			});
			expect(fullManager.isHistoryLoaded()).toBe(true);
			await initializeExtensions(full.session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(JSON.stringify(error));
				},
			});
			await full.session.prompt("one measured stored-prompt turn");
			fullSystem = withoutCacheControl(full.requests[0]?.system);
		} finally {
			if (hookManager) readsStartupObservers.delete(hookManager);
			await full.close();
		}
		const fixture = { workDir, baseline, prompted, fullSystem, hookSystem, hookUsage };
		variantFixtures.set(context, fixture);
		return fixture;
	};

	for (const { adapter, url, context, sameInputs } of BACKENDS.flatMap(backend =>
		[
			{ context: "Build with ninja.", sameInputs: false },
			{ context: "Build with make.", sameInputs: true },
		].map(scenario => ({ ...backend, ...scenario })),
	)) {
		// The plugins give skill folders at start-up, so the prompt is built again there even where no other input changed,
		// and that build reads the stored prompt's line once.
		const hooksRebuildPrompt = !sameInputs || RESUME_EXTENSIONS.length > 0;
		const hookReads = !hooksRebuildPrompt
			? "and zero through same-input hooks"
			: sameInputs
				? "then one exact clamped range for the plugins' skill folders"
				: "then one exact clamped range before session_start";
		it.skipIf(!url)(
			`reads zero extra rows or bytes at open for a stored prompt before the cut, ${hookReads} (${adapter})`,
			async () => {
				const { workDir, baseline, prompted, fullSystem, hookSystem, hookUsage } = await loadVariantFixtures(
					context,
					sameInputs,
				);
				const db = new Db(adapter, url ?? "");
				const report: string[] = [];
				interface PhaseCounts {
					phase: string;
					rows: number;
					bytes: number;
					statements: number;
					totalRows: number;
					totalBytes: number;
					totalStatements: number;
				}
				try {
					const storage = await db.open();
					for (const boundary of ["first request", "get_state"] as const) {
						const measure = async (
							variant: "no-prompt" | "stored-prompt",
							session: VariantSession,
							target: string,
							replyBase: number,
						) => {
							await store(storage, session.file, target);
							const reader = await db.open();
							const byPhase: Record<string, PhaseCounts> = Object.create(null);
							let prev = { rows: 0, bytes: 0, statements: 0 };
							const capture = (phase: string) => {
								const current = {
									rows: db.counter.rows,
									bytes: db.counter.bytes,
									statements: db.counter.statements,
								};
								const entry: PhaseCounts = {
									phase,
									rows: current.rows - prev.rows,
									bytes: current.bytes - prev.bytes,
									statements: current.statements - prev.statements,
									totalRows: current.rows,
									totalBytes: current.bytes,
									totalStatements: current.statements,
								};
								prev = current;
								byPhase[phase] = entry;
								report.push(
									`${adapter} | ${variant} | ${boundary} | ${phase} | ${entry.rows} rows (cum ${entry.totalRows}) | ${entry.bytes} bytes (cum ${entry.totalBytes}) | ${entry.statements} statements (cum ${entry.totalStatements})`,
								);
							};
							db.counter.reset();
							db.counter.counting = true;
							const manager = await SessionManager.open(target, "/sessions/m6", reader, {
								suppressBreadcrumb: true,
							});
							capture("open");
							const ranges = vi.spyOn(reader, "readBytesRange");
							const chunks = vi.spyOn(reader, "readChunks");
							const whole = vi.spyOn(reader, "readText");
							const render = vi.spyOn(promptBuilder, "buildSystemPrompt");
							let startupSystem: string[] | undefined;
							let startupUsage: ContextUsage | undefined;
							const opened = await openAgentSession(
								target,
								workDir,
								reader,
								{
									...variantOptions(workDir, context, sameInputs),
									sessionManager: manager,
								},
								cachedAnswerFrom(replyBase),
							);
							const hookManager = opened.session.extensionRunner?.createContext().sessionManager;
							capture("SDK");
							try {
								if (!hookManager) throw new Error("Expected the declared startup extension");
								readsStartupObservers.set(hookManager, ctx => {
									startupSystem = ctx.getSystemPrompt();
									startupUsage = ctx.getContextUsage();
								});
								const rendersBeforeHooks = render.mock.calls.length;
								const errors: unknown[] = [];
								await initializeExtensions(opened.session, {
									reportSendError: (_action, error) => errors.push(error),
									reportRuntimeError: error => errors.push(error),
								});
								expect(errors).toEqual([]);
								capture("hooks");
								if (!sameInputs) {
									expect(render.mock.calls.length).toBeGreaterThan(rendersBeforeHooks);
									expect(opened.session.getActiveToolNames()).toContain("reads_variant_status");
								}
								let rpcState:
									| { systemPrompt: readonly string[]; dumpTools: ReadonlyArray<{ name: string }> }
									| undefined;
								if (boundary === "get_state") {
									rpcState = await readRpcPromptState(opened.session);
									capture("get_state");
								}
								await opened.session.prompt("one measured stored-prompt turn");
								expect(opened.requests).toHaveLength(1);
								capture("first request");
								return {
									byPhase,
									rangeCalls: ranges.mock.calls.map(([, start, bytes]) => ({ start, bytes })),
									chunksCalls: chunks.mock.calls.length,
									wholeCalls: whole.mock.calls.length,
									loaded: manager.isHistoryLoaded(),
									line: session.digest
										? manager.readReducer(promptRecordsReducer, { record: session.digest }).storedPromptRecord
												?.line
										: undefined,
									system: withoutCacheControl(opened.requests[0]?.system),
									rpcState,
									startupSystem,
									startupUsage,
								};
							} finally {
								if (hookManager) readsStartupObservers.delete(hookManager);
								db.counter.counting = false;
								ranges.mockRestore();
								chunks.mockRestore();
								whole.mockRestore();
								render.mockRestore();
								await opened.close();
							}
						};

						const tag = boundary === "get_state" ? "get" : "req";
						const baselineResult = await measure(
							"no-prompt",
							baseline,
							`/sessions/m6/v-base-${tag}.jsonl`,
							boundary === "get_state" ? 4000 : 5000,
						);
						const promptedResult = await measure(
							"stored-prompt",
							prompted,
							`/sessions/m6/v-prmt-${tag}.jsonl`,
							boundary === "get_state" ? 2000 : 3000,
						);
						for (const phase of hooksRebuildPrompt ? ["open", "SDK"] : ["open", "SDK", "hooks"]) {
							expect(promptedResult.byPhase[phase]!.rows).toBe(baselineResult.byPhase[phase]!.rows);
							expect(promptedResult.byPhase[phase]!.bytes).toBe(baselineResult.byPhase[phase]!.bytes);
							expect(promptedResult.byPhase[phase]!.statements).toBe(baselineResult.byPhase[phase]!.statements);
						}
						expect(promptedResult.byPhase.SDK).toMatchObject({ rows: 0, bytes: 0, statements: 0 });
						if (!hooksRebuildPrompt) {
							expect(promptedResult.byPhase.hooks).toMatchObject({ rows: 0, bytes: 0, statements: 0 });
						}
						expect(baselineResult.rangeCalls).toEqual([]);
						if (boundary === "get_state") {
							expect(baselineResult.byPhase.get_state).toMatchObject({ rows: 0, bytes: 0, statements: 0 });
						}
						expect(baselineResult.byPhase["first request"]).toMatchObject({ rows: 0, bytes: 0, statements: 0 });
						const line = promptedResult.line;
						if (!line) throw new Error("Expected the stored prompt's physical range");
						expect(line.start + line.bytes).toBeLessThan(VARIANT_PREFIX_END);
						expect(promptedResult.rangeCalls).toEqual(hooksRebuildPrompt ? [line] : []);
						expect(promptedResult.chunksCalls).toBe(0);
						expect(promptedResult.wholeCalls).toBe(0);
						if (hooksRebuildPrompt) {
							const applyPhase = promptedResult.byPhase.hooks!;
							expect(applyPhase.statements).toBe(1);
							expect(applyPhase.bytes).toBe(line.bytes);
							expect(applyPhase.rows).toBeGreaterThanOrEqual(2);
							expect(applyPhase.rows).toBeLessThanOrEqual(3);
						}
						expect(promptedResult.byPhase["first request"]).toMatchObject({ rows: 0, bytes: 0, statements: 0 });
						expect(hookSystem).toBeDefined();
						expect(promptedResult.startupSystem).toBeDefined();
						if (!sameInputs) {
							expect(hookUsage).toBeDefined();
							expect(promptedResult.startupUsage).toBeDefined();
						}
						expect(promptedResult.startupSystem).toEqual(hookSystem);
						expect(promptedResult.startupUsage).toEqual(hookUsage);
						if (boundary === "get_state") {
							expect(promptedResult.byPhase.get_state).toMatchObject({ rows: 0, bytes: 0, statements: 0 });
							expect(
								withoutCacheControl(
									promptedResult.rpcState!.systemPrompt.map(text => ({ type: "text", text })),
								),
							).toBe(prompted.system);
							if (!sameInputs) {
								expect(promptedResult.rpcState!.dumpTools.map(tool => tool.name)).toContain(
									"reads_variant_status",
								);
							}
						}
						expect(promptedResult.loaded).toBe(false);
						expect(baselineResult.loaded).toBe(false);
						expect(baselineResult.system).toContain(context);
						expect(promptedResult.system).toBe(prompted.system);
						expect(promptedResult.system).toBe(fullSystem);
					}
				} finally {
					console.log(
						`stored-prompt variant (${adapter} | variant | boundary | phase | rows | bytes | statements):\n${report.join("\n")}`,
					);
					await db.close();
				}
			},
			TIMEOUT,
		);
	}
});

let markSeq = 0;

/**
 * A fresh table on `adapter`'s database, where the paired cases below store a session: `seed` writes `text` at
 * `file`, its first two lines whole and the rest in appends of just over 64 KiB; `open` gives a store of the table, and
 * `close` drops its tables.
 */
async function reviewStore(adapter: SqlSessionStorageAdapter, url: string, root: string) {
	const table = `omp_m6_marks_${process.pid}_${markSeq++}`;
	const client = new SQL(adapter === "sqlite" ? `sqlite:${root}/db-${table}.sqlite` : url);
	const wrapped = new Counter().wrap(client);
	const open = () => SqlSessionStorage.create({ client: wrapped, table });
	const holder = await open();
	const file = `${root}/stored/${table}.jsonl`;
	const seed = async (text: string): Promise<void> => {
		const lines = text.split("\n");
		await holder.writeTextAtomic(file, `${lines.splice(0, 2).join("\n")}\n`);
		const writer = holder.openWriter(file);
		let batch = "";
		for (const line of lines) {
			if (!line) continue;
			batch += `${line}\n`;
			if (Buffer.byteLength(batch) > PART_BYTES) {
				await writer.append(batch);
				batch = "";
			}
		}
		if (batch) await writer.append(batch);
		await writer.close();
		await holder.drain();
	};
	const close = async (): Promise<void> => {
		await holder.drain();
		await dropSessionStoreTables(client, table);
		await client.end();
	};
	return { file, open, seed, close };
}

function digest(value: unknown): string {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function snapshotOf(manager: SessionManager): unknown {
	return JSON.parse(
		JSON.stringify({ header: manager.getHeader(), leaf: manager.getLeafId(), entries: manager.getEntries() }),
	);
}

/** The paired cases' model driver, shared by whole-text and streamed opens. */
async function modelAnswers(opened: OpenedSession): Promise<unknown> {
	const errors: unknown[] = [];
	await initializeExtensions(opened.session, {
		reportSendError: (_action, error) => errors.push(error),
		reportRuntimeError: error => errors.push(error),
	});
	expect(errors).toEqual([]);
	const initial = JSON.parse(
		JSON.stringify({
			context: opened.manager.buildSessionContext({ model: opened.session.model }),
			messages: opened.session.messages,
			usage: opened.manager.readReducer(usageReducer),
			totals: opened.manager.getUsageStatistics(),
		}),
	);
	await opened.session.prompt("paired first request");
	await opened.session.prompt("paired later request");
	expect(opened.requests).toHaveLength(2);
	// New replies measure wall-clock latency; those timings differ even between two full opens.
	const later = opened.session.messages.map((message, index) =>
		index >= initial.messages.length && message.role === "assistant" ? { ...message, duration: 0, ttft: 0 } : message,
	);
	return JSON.parse(JSON.stringify({ initial, requests: opened.requests, later }));
}

/**
 * Paired cases of a session under 8 MiB with a record whose line starts with a byte-order mark: at the
 * newest compaction's first kept entry, and at an older label before the cut. A full open parses such a session as
 * whole text, which skips that record as malformed; a resume from the compaction, and its read of the older entries,
 * give that open's context, usage, requests and entries. If this regresses, the resume keeps the marked record: its
 * context holds the 25 messages the compaction keeps where the full open's holds none of them, and its older entries
 * one more than the full open's.
 */
describe("c-resume-reads: a record whose line starts with a byte-order mark", () => {
	let root: TempDir;
	let pristine: string;
	let sourceFile: string;
	let keptId: string;

	beforeAll(async () => {
		root = TempDir.createSync("@omp-m6-marks-");
		registerFoldedCards();
		const undo = deterministic();
		try {
			const generated = await generateEveryKindSession(root.join("generated"));
			sourceFile = generated.file;
			pristine = await Bun.file(generated.file).text();
			const records = await recordsWithOffsets(generated.file);
			const newest = records.find(record => record.entry.id === generated.newest)!.entry;
			if (newest.type !== "compaction") throw new Error("missing compaction");
			keptId = newest.firstKeptEntryId;
		} finally {
			undo();
		}
	}, TIMEOUT);

	afterAll(() => {
		root?.removeSync();
	});

	/** The `bom-at-cut` shape: its newest compaction keeps 25 messages, the line of the first one marked. */
	async function markedAtCut(): Promise<string> {
		const setup = deterministic();
		try {
			const generated = await generateEveryKindSession(root.join("shape-bom-at-cut"), { newest: "keeps" });
			const text = await Bun.file(generated.file).text();
			const records = await recordsWithOffsets(generated.file);
			const compaction = records.find(record => record.entry.id === generated.newest)!.entry;
			if (compaction.type !== "compaction") throw new Error("missing compaction");
			const target = records.find(record => record.entry.id === compaction.firstKeptEntryId)!;
			return text.replace(target.line, `\uFEFF${target.line}`);
		} finally {
			setup();
		}
	}

	for (const { adapter, url } of BACKENDS) {
		it.skipIf(!url)(
			`same model context, usage window, first request and later results: bom-at-cut (${adapter})`,
			async () => {
				const d = await reviewStore(adapter, url ?? "", root.path());
				const text = await markedAtCut();
				const answers: unknown[] = [];
				const paths: string[] = [];
				try {
					for (const full of [false, true]) {
						await d.seed(full ? withoutResumeRecords(text) : text);
						const storage = await d.open();
						if (full) Object.defineProperty(storage, "readChunks", { value: undefined });
						const undo = deterministic(REOPEN_IDS);
						const opened = await openAgentSession(d.file, root.path(), storage);
						try {
							paths.push(opened.path);
							answers.push(await modelAnswers(opened));
						} finally {
							await opened.close();
							undo();
						}
					}
					console.log(`PAIR ${adapter} bom-at-cut ${digest(answers[0])} ${digest(answers[1])}`);
					expect(digest(answers[0])).toBe(digest(answers[1]));
					// The open that may read from the cut reads whole here too: the compaction's record names the marked
					// first entry as its cut, and the full open skips that entry as malformed, so a read from the cut
					// would not give the full open's answers.
					expect(paths).toEqual(["full", "full"]);
				} finally {
					await d.close();
				}
			},
			TIMEOUT,
		);

		for (const mode of ["bom-at-cut", "bom-before-cut"] as const) {
			it.skipIf(!url)(
				`same older entries and identity: ${mode} (${adapter})`,
				async () => {
					const d = await reviewStore(adapter, url ?? "", root.path());
					const records = await recordsWithOffsets(sourceFile);
					const cut = records.find(record => record.entry.id === keptId)!;
					const old = records.find(record => record.entry.type === "label" && record.entry.label === "label 2")!;
					const target = mode === "bom-at-cut" ? cut : old;
					const text = pristine.replace(target.line, `\uFEFF${target.line}`);
					const answers: unknown[] = [];
					const partials: boolean[] = [];
					try {
						for (const full of [false, true]) {
							await d.seed(text);
							const storage = await d.open();
							if (full) Object.defineProperty(storage, "readChunks", { value: undefined });
							const undo = deterministic(REOPEN_IDS);
							const manager = await SessionManager.open(d.file, root.path(), storage, {
								suppressBreadcrumb: true,
							});
							try {
								const partial = !manager.isHistoryLoaded();
								partials.push(partial);
								await manager.loadHistory();
								answers.push(snapshotOf(manager));
								console.log(
									`HISTORY ${adapter} ${mode} ${full ? "full" : "bounded"} partial=${partial} entries=${manager.getEntries().length} hash=${digest(answers.at(-1))}`,
								);
							} finally {
								await manager.close();
								undo();
							}
						}
						expect(digest(answers[0])).toBe(digest(answers[1]));
						// A mark before the cut leaves the bounded read bounded; one at the cut is in its window, read whole.
						expect(partials).toEqual([mode === "bom-before-cut", false]);
					} finally {
						await d.close();
					}
				},
				TIMEOUT,
			);
		}
	}
});

/** The offsets the parts {@link store} writes of `bytes` start at, past the first two lines the session row holds. */
function partStarts(bytes: Uint8Array): Set<number> {
	const starts = new Set<number>();
	let head = 0;
	for (let lines = 0; lines < 2; lines++) head = bytes.indexOf(0x0a, head) + 1;
	for (let at = head; at < bytes.length;) {
		starts.add(at);
		const newline = bytes.indexOf(0x0a, Math.min(at + PART_BYTES, bytes.length) - 1);
		at = newline === -1 ? bytes.length : newline + 1;
	}
	return starts;
}

/** Where a case marks a line of the session: after the cut or before it, inside a stored part or at its first line. */
type MarkPlacement =
	| "in the tail, inside a part"
	| "before the cut, at a part's first line"
	| "before the cut, inside a part";

/**
 * A session of 10 MiB, which a full open streams, with a record whose line starts with a byte-order mark. Bun's JSONL
 * parse of bytes drops a mark only at the start of the bytes it is given, so the stream parse reads such a record where
 * its line starts one of the parse's inputs (the line a chunk of the read ends in) and skips it inside one. A resume
 * gives the full open's context, usage, requests and entries: a window that holds a marked line is read whole, and a
 * prefix before the cut that holds one is read from the chunks the full open reads. The reference is the full open of
 * the same bytes from the same storage: while it opens, the resume's check that it may read the session's tail
 * (`sessionLoader.canReadSessionTail`) answers no, so the open takes the full load, which streams the session. If this
 * regresses, a resume keeps a marked record the full open skips, or skips one it reads, and its answers differ.
 */
describe("c-resume-reads: a record whose line starts with a byte-order mark, in a session a full load streams", () => {
	let root: TempDir;
	let session: GeneratedSession;
	let text: string;
	let lines: Record<MarkPlacement, string>;
	let sourceIds: Set<string>;

	beforeAll(async () => {
		root = TempDir.createSync("@omp-m6-marks-streamed-");
		registerFoldedCards();
		const undo = deterministic();
		try {
			session = await generateSession(root.join("generated"), 10 * MiB, { every: 8 * MiB, lastBefore: 300 * KiB });
		} finally {
			undo();
		}
		const bytes = await Bun.file(session.file).bytes();
		text = new TextDecoder().decode(bytes);
		const records = await recordsWithOffsets(session.file);
		const starts = partStarts(bytes);
		sourceIds = new Set(records.map(record => record.entry.id));
		const cut = records.find(record => record.entry.id === session.cut)!.offset;
		const messages = records.filter(record => record.entry.type === "message");
		const first = messages.find(record => record.offset >= 4 * MiB && starts.has(record.offset))!;
		const tail = messages.findLast(record => record.offset > cut && !starts.has(record.offset))!;
		const inside = messages.find(record => record.offset > first.offset && !starts.has(record.offset))!;
		lines = {
			"in the tail, inside a part": tail.line,
			"before the cut, at a part's first line": first.line,
			"before the cut, inside a part": inside.line,
		};
	}, TIMEOUT);

	afterAll(() => {
		root?.removeSync();
	});

	interface StreamResumeAnswers {
		path: OpenedSession["path"];
		answers: unknown;
		history: unknown;
		malformedRecords: number;
	}

	/**
	 * What a resume opened by `open` gives, as the paired cases read it: the path it took, its context, messages,
	 * usage and totals, the first and later requests and the replies, and every entry once the older ones are read.
	 */
	async function resumeAnswers(open: () => Promise<OpenedSession>, check?: () => void): Promise<StreamResumeAnswers> {
		const realGenerateId = sessionMigrations.generateId;
		let next = REOPEN_IDS;
		setSystemTime(new Date(FIXED_NOW));
		// Only entry ids share this counter; cold-store filenames keep their real entropy.
		const entryIds = vi.spyOn(sessionMigrations, "generateId").mockImplementation(taken => {
			const uuid = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
				next++;
				return `00000000-0000-4000-8000-${next.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
			});
			try {
				return realGenerateId(taken);
			} finally {
				uuid.mockRestore();
			}
		});
		let opened: OpenedSession | undefined;
		try {
			opened = await open();
			const answers = await modelAnswers(opened);
			check?.();
			await opened.manager.loadHistory();
			const history: unknown = JSON.parse(
				JSON.stringify({
					header: opened.manager.getHeader(),
					leaf: opened.manager.getLeafId(),
					entries: opened.manager
						.getEntries()
						.map(entry =>
							!sourceIds.has(entry.id) && entry.type === "message" && entry.message.role === "assistant"
								? { ...entry, message: { ...entry.message, duration: 0, ttft: 0 } }
								: entry,
						),
				}),
			);
			return { path: opened.path, answers, history, malformedRecords: opened.manager.loadedMalformedRecords };
		} finally {
			try {
				await opened?.close();
			} finally {
				entryIds.mockRestore();
				setSystemTime();
			}
		}
	}

	const placements: readonly MarkPlacement[] = [
		"in the tail, inside a part",
		"before the cut, at a part's first line",
		"before the cut, inside a part",
	];
	for (const { adapter, url } of BACKENDS) {
		for (const [index, placement] of placements.entries()) {
			it.skipIf(!url)(
				`gives the full open's context, usage, requests and entries: ${placement} (${adapter})`,
				async () => {
					const db = new Db(adapter, url ?? "");
					try {
						const line = lines[placement];
						const file = root.join(`marked-${index}-${adapter}.jsonl`);
						await Bun.write(file, text.replace(line, `\uFEFF${line}`));
						const target = `/sessions/m6/marked-${index}-${adapter}.jsonl`;
						await store(await db.open(), file, target);
						const resumed = await resumeAnswers(async () =>
							openAgentSession(target, root.path(), await db.open()),
						);
						// The first driver appends replies; restore the identical bytes and part boundaries for the reference.
						await store(await db.open(), file, target);
						let semantic: FullHistoryReadChecks | undefined;
						let reference: StreamResumeAnswers;
						try {
							reference = await resumeAnswers(
								async () => {
									const storage = await db.open();
									const tail = vi.spyOn(sessionLoader, "canReadSessionTail").mockReturnValue(false);
									try {
										const manager = await SessionManager.open(target, root.path(), storage, {
											suppressBreadcrumb: true,
										});
										// Fold exactly what this stream parser kept; never resegment the marked source.
										semantic = watchFullHistoryReads(manager);
										return await openAgentSession(target, root.path(), storage, { sessionManager: manager });
									} finally {
										tail.mockRestore();
									}
								},
								() => semantic!.check(),
							);
						} finally {
							semantic?.restore();
						}
						expect(reference.path).toBe("full");
						// Context, usage, requests and history must agree with the actual full-stream parser.
						expect(digest(resumed.answers)).toBe(digest(reference.answers));
						expect(digest(resumed.history)).toBe(digest(reference.history));
						expect(resumed.malformedRecords).toBe(reference.malformedRecords);
						// A marked line in the window reads the session whole; one before the cut leaves the open bounded.
						expect(resumed.path).toBe(placement === "in the tail, inside a part" ? "full" : "partial");
					} finally {
						await db.close();
					}
				},
				TIMEOUT,
			);
		}
	}
});
