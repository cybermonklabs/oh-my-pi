/**
 * Every write `SessionManager` makes of a journal publishes the session's own spend with it (`session-spend.ts`), and
 * `SessionStorage.readSpend` reads it back only while it matches the journal stored now. Each case compares the
 * spend read against an oracle that folds the stored journal's bytes on its own: every assistant reply's and side
 * call's cost, each origin (`copyOf ?? id`) once, no `task` result's. A summary that does not match (a write by a
 * writer that publishes none, a torn or lost one) reads as unknown, never as another number.
 *
 * Runs on memory, file and SQLite storage always, and on PostgreSQL, MySQL and Redis when
 * `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway servers.
 */
import { RedisClient, SQL } from "bun";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	ARCHIVED_SESSION_SUFFIX,
	claimRestoreLease,
	getArchivedSessionsDir,
	liveSessionPathForArchive,
	type RestoredSession,
	restoreArchivedSession,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { artifactsCopyPending, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { encodeSpendSidecar, spendSidecarPath } from "@oh-my-pi/pi-coding-agent/session/session-spend";
import {
	copyTreeJournals,
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	markUncopiedJournals,
	SESSION_STAGING_RE,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { listTreeJournals } from "@oh-my-pi/pi-coding-agent/modes/subagent-spend-tracker";
import { copyTranscript, type TranscriptPlacement } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { MEMORY_STORES, type MemoryStoreKind, memoryWindowStore } from "../helpers/memory-window-store";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { assistant, toolResult, usage, user } from "./resume-tail-fixture";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { copyArtifactsUnderLease, copyTreeUnderLease } from "./tree-under-lease";

const TIMEOUT = 120_000;
const MiB = 1024 * 1024;
const cleanup: Array<() => unknown> = [];

afterEach(async () => {
	for (const done of cleanup.splice(0).reverse()) await done();
});

/** A reply of `cost` (a binary fraction, so every grouping of a sum is exact). */
function reply(text: string, cost: number) {
	return { ...assistant(text, "anthropic", "claude-sonnet-4-5"), usage: usage(10, cost) };
}

/** A completed `task` result whose child spent `cost`: the child's spend, never the parent's. */
function taskResult(n: number, cost: number) {
	return { ...toolResult("task", { usage: usage(10, cost) }), toolCallId: `call-task-${n}` };
}

function sideCall(cost: number) {
	return {
		purpose: "auto-thinking",
		role: "smol",
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "claude-haiku-4-5",
		stopReason: "stop" as const,
		usage: usage(5, cost),
	};
}

/**
 * The oracle: the direct spend of the journal `text` holds, folded from its lines alone. An assistant reply's and a
 * side call's (`model_usage`) cost count once per origin (`copyOf ?? id`); a tool result's (a `task`'s child) never.
 */
function oracleSpend(text: string): number {
	const origins = new Set<string>();
	let total = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		const cost =
			record.type === "model_usage"
				? (record.usage as { cost?: { total?: number } } | undefined)?.cost?.total
				: record.type === "message" && (record.message as { role?: string } | undefined)?.role === "assistant"
					? (record.message as { usage?: { cost?: { total?: number } } }).usage?.cost?.total
					: undefined;
		if (typeof cost !== "number") continue;
		const origin = String(record.copyOf ?? record.id);
		if (origins.has(origin)) continue;
		origins.add(origin);
		total += cost;
	}
	return total;
}

/** The spend `storage` reads for `file`: its cost, `"unknown"`, or `"absent"` when the store holds no `file`. */
async function spendOf(storage: SessionStorage, file: string): Promise<number | "unknown" | "absent"> {
	await storage.drain?.();
	const read = await storage.readSpend?.([file]);
	if (!read) throw new Error("the storage has no readSpend");
	if (!read.has(file)) return "absent";
	return read.get(file) ?? "unknown";
}

async function storedOracle(storage: SessionStorage, file: string): Promise<number> {
	await storage.drain?.();
	return oracleSpend(await storage.readText(file));
}

/** One assistant reply of `cost`, as a journal's whole bytes. */
function journalLine(id: string, cost: number): string {
	return `${JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-25T00:00:00.000Z",
		message: { role: "assistant", content: [], usage: usage(10, cost) },
	})}\n`;
}

/**
 * An archived root transcript as `gc --archive` writes one: its session header, then `body`. A restore takes the
 * writer claim of the session that header names, and refuses an archive whose head names none.
 */
function archivedRootTranscript(body: string): string {
	const header = {
		type: "session",
		version: 3,
		id: "01a2c000-0000-7000-8000-00000000a7c1",
		timestamp: "2026-12-25T00:00:00.000Z",
		cwd: "/project",
	};
	return `${JSON.stringify(header)}\n${body}`;
}

/** Restore `archive` the way `omp gc --restore` does: under the session's writer lease, taken for the restore. */
async function restore(archive: string, agentDir: string): Promise<RestoredSession> {
	const held = await claimRestoreLease(archive, agentDir);
	try {
		return await restoreArchivedSession(held.lease, archive, agentDir);
	} finally {
		held.release();
	}
}

interface Store {
	kind: string;
	storage: SessionStorage;
	dir: string;
}

const STORES: ReadonlyArray<{ kind: string; url?: string }> = [
	{ kind: "memory", url: "memory" },
	...MEMORY_STORES.map(store => (store.kind === "file" ? { ...store, url: "file" } : store)),
];

async function openStore(kind: string, url: string | undefined): Promise<Store> {
	if (kind === "memory") return { kind, storage: new MemorySessionStorage(), dir: "/sessions/memory" };
	const store = await memoryWindowStore(kind as (typeof MEMORY_STORES)[number]["kind"], url);
	cleanup.push(() => store.close());
	return { kind, storage: store.storage, dir: path.dirname(store.target) };
}

async function openIndexedPair(
	kind: Exclude<MemoryStoreKind, "file">,
	url: string,
): Promise<{ storage: SessionStorage; peer: SessionStorage; dir: string }> {
	const namespace = `omp_copy_${crypto.randomUUID().replaceAll("-", "")}`;
	const dir = `/sessions/${namespace}`;
	if (kind === "redis") {
		const client = new RedisClient(url);
		const options = { client, prefix: `${namespace}:` };
		cleanup.push(() => cleanupRedisPrefix(client, options.prefix));
		const storage = await RedisSessionStorage.create(options);
		const peer = await RedisSessionStorage.create(options);
		return { storage, peer, dir };
	}
	const temp = kind === "sqlite" ? TempDir.createSync("@omp-indexed-copy-race-") : undefined;
	const client = new SQL(temp ? `sqlite:${temp.join("sessions.sqlite")}` : url);
	const options = { client, adapter: kind, table: namespace, leaseTable: `${namespace}_leases` };
	if (temp) cleanup.push(() => temp.remove());
	cleanup.push(
		() => client.end(),
		() => dropSessionStoreTables(client, options.table, options.leaseTable),
	);
	const storage = await SqlSessionStorage.create(options);
	const peer = await SqlSessionStorage.create(options);
	return { storage, peer, dir };
}

/** A journal through `SessionManager`, with copies of its rows, side calls and task results, flushed. */
async function writeJournal(store: Store): Promise<{ manager: SessionManager; file: string }> {
	const manager = SessionManager.create("/project", store.dir, store.storage, { suppressBreadcrumb: true });
	cleanup.push(() => manager.close().catch(() => undefined));
	manager.appendModelChange("anthropic/claude-sonnet-4-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const parent = manager.appendMessage(user("start"));
	manager.appendMessage(reply("planned", 0.25));
	manager.appendMessage(taskResult(1, 1.5));
	manager.appendModelUsage(sideCall(0.125), { sessionId: manager.getSessionId(), parentId: manager.getLeafId() });
	manager.appendMessage(taskResult(2, 0.75));
	manager.appendMessage(reply("nested", 0.0625));
	await manager.flush();
	// Copies of every row onto another branch, twice: their usage counts once.
	const rows = manager.getBranch().slice(1);
	manager.branch(parent);
	manager.appendEntryCopies(rows);
	const copies = manager.getBranch().slice(1);
	manager.branch(parent);
	manager.appendEntryCopies(copies);
	manager.appendMessage(reply("after the copies", 0.5));
	await manager.flush();
	return { manager, file };
}

for (const { kind, url } of STORES) {
	describe.skipIf(!url)(`published spend (${kind} storage)`, () => {
		it(
			"publishes the full-journal total with every write: copies once, side calls in, task results out",
			async () => {
				const store = await openStore(kind, url);
				const { manager, file } = await writeJournal(store);
				const oracle = await storedOracle(store.storage, file);
				expect(oracle).toBe(0.25 + 0.125 + 0.0625 + 0.5);
				expect(await spendOf(store.storage, file)).toBe(oracle);
				const usage = manager.getUsageStatistics();
				expect(usage.cost - usage.subagentCost).toBe(oracle);
			},
			TIMEOUT,
		);

		it(
			"continues the writer's own total when a revived writer appends to the same journal",
			async () => {
				const store = await openStore(kind, url);
				const { manager, file } = await writeJournal(store);
				await manager.close();
				const revived = await SessionManager.open(file, "/project", store.storage, { suppressBreadcrumb: true });
				cleanup.push(() => revived.close().catch(() => undefined));
				revived.appendMessage(user("again"));
				revived.appendMessage(reply("revived", 1));
				await revived.flush();
				const oracle = await storedOracle(store.storage, file);
				expect(oracle).toBe(0.25 + 0.125 + 0.0625 + 0.5 + 1);
				expect(await spendOf(store.storage, file)).toBe(oracle);
			},
			TIMEOUT,
		);

		it(
			"reads a legacy journal, and one a writer that publishes nothing wrote since, as unknown",
			async () => {
				const store = await openStore(kind, url);
				const { manager, file } = await writeJournal(store);
				await manager.close();
				const valid = await spendOf(store.storage, file);
				expect(valid).toBe(await storedOracle(store.storage, file));
				// An append with no summary (an older build's writer).
				await store.storage.load?.({ paths: [file] });
				const raw = store.storage.openWriter(file, { flags: "a" });
				await raw.append(
					`${JSON.stringify({ type: "message", id: "older001", parentId: null, timestamp: "2026-12-25T00:00:00.000Z", message: { role: "assistant", content: [], usage: usage(1, 4) } })}\n`,
				);
				await raw.close();
				expect(await spendOf(store.storage, file)).toBe("unknown");
				// A whole write with no summary, of the same bytes.
				const text = await store.storage.readText(file);
				await store.storage.writeTextAtomic(file, text);
				expect(await spendOf(store.storage, file)).toBe("unknown");
				// A legacy journal: stored with no summary at all.
				const legacy = path.join(store.dir, "legacy.jsonl");
				await store.storage.writeText(legacy, text);
				expect(await spendOf(store.storage, legacy)).toBe("unknown");
				expect(await spendOf(store.storage, path.join(store.dir, "missing.jsonl"))).toBe("absent");
				// The next writer of this build publishes again, over the whole journal.
				const next = await SessionManager.open(file, "/project", store.storage, { suppressBreadcrumb: true });
				cleanup.push(() => next.close().catch(() => undefined));
				next.appendMessage(reply("next", 2));
				await next.flush();
				const oracle = await storedOracle(store.storage, file);
				expect(oracle).toBe(0.25 + 0.125 + 0.0625 + 0.5 + 4 + 2);
				expect(await spendOf(store.storage, file)).toBe(oracle);
			},
			TIMEOUT,
		);

		it(
			"keeps the summary through a title update and a move, copies it with a copy, and drops it with a delete",
			async () => {
				const store = await openStore(kind, url);
				const { manager, file } = await writeJournal(store);
				await manager.close();
				const oracle = await storedOracle(store.storage, file);
				await store.storage.updateSessionTitle(file, {
					title: "renamed",
					source: "user",
					updatedAt: "2026-12-25T01:00:00.000Z",
				});
				expect(await spendOf(store.storage, file)).toBe(oracle);
				const copy = path.join(store.dir, "copy.jsonl");
				expect(await copyTranscript(store.storage, file, copy)).toBe(true);
				expect(await spendOf(store.storage, copy)).toBe(oracle);
				const moved = path.join(store.dir, "moved.jsonl");
				await store.storage.rename(file, moved);
				expect(await spendOf(store.storage, moved)).toBe(oracle);
				expect(await spendOf(store.storage, file)).toBe("absent");
				await store.storage.unlink(moved);
				expect(await spendOf(store.storage, moved)).toBe("absent");
				// A journal later written at the path reads none of the removed summary.
				await store.storage.writeText(moved, await store.storage.readText(copy));
				expect(await spendOf(store.storage, moved)).toBe("unknown");
			},
			TIMEOUT,
		);

		it(
			"publishes a new session's whole first write, and a branched session's",
			async () => {
				const store = await openStore(kind, url);
				const { manager, file } = await writeJournal(store);
				const leaf = manager.getLeafId();
				if (!leaf) throw new Error("Expected a leaf");
				const branched = manager.createBranchedSession(leaf);
				if (!branched) throw new Error("Expected a branched session");
				await manager.flush();
				const branchedFile = manager.getSessionFile()!;
				expect(branchedFile).not.toBe(file);
				const oracle = await storedOracle(store.storage, branchedFile);
				expect(await spendOf(store.storage, branchedFile)).toBe(oracle);
			},
			TIMEOUT,
		);

		it(
			"reads either the stored journal's total or unknown, never another number, when two writers interleave",
			async () => {
				const store = await openStore(kind, url);
				const { manager, file } = await writeJournal(store);
				await manager.flush();
				const second = await SessionManager.open(file, "/project", store.storage, { suppressBreadcrumb: true });
				cleanup.push(() => second.close().catch(() => undefined));
				const seen: Array<number | "unknown" | "absent"> = [];
				const oracles: number[] = [];
				for (let n = 0; n < 3; n++) {
					second.appendMessage(reply(`second ${n}`, 0.25));
					await second.flush().catch(() => undefined);
					manager.appendMessage(reply(`first ${n}`, 0.125));
					await manager.flush().catch(() => undefined);
					seen.push(await spendOf(store.storage, file));
					oracles.push(await storedOracle(store.storage, file));
				}
				for (let n = 0; n < seen.length; n++) expect([oracles[n], "unknown"]).toContain(seen[n]!);
			},
			TIMEOUT,
		);
	});
}

/** File storage whose writers fail every append while `failAll`, and the `failAt`-th append from when it was set. */
class FailingAppendStorage extends FileSessionStorage {
	failAll = false;
	failAt = 0;
	override openWriter(file: string, options?: Parameters<FileSessionStorage["openWriter"]>[1]): SessionStorageWriter {
		const writer = super.openWriter(file, options);
		const appendSync = writer.appendSync?.bind(writer);
		if (!appendSync) return writer;
		writer.appendSync = (line, spend) => {
			if (this.failAll || (this.failAt > 0 && --this.failAt === 0)) {
				throw Object.assign(new Error("ENOSPC: injected append failure"), { code: "ENOSPC" });
			}
			appendSync(line, spend);
		};
		return writer;
	}
}

describe("published spend (file storage)", () => {
	// Both cost schemes, because only one of them can fail for the arithmetic: binary fractions make the sum of a
	// prefix and the sum of the rest the same expression as the fold's single pass, so a fixture built from them
	// cannot see a prefix derived by subtraction at all. Decimal costs do not cancel.
	it.each([
		["binary fractions", (n: number) => (n % 3 === 2 ? 2 ** -(n + 1) : 0), 0.25],
		["decimal costs", (n: number) => (n === 0 ? 0.004 : n === 10 ? 1.23 : n === 20 ? 6.08 : 0), 0.001],
	])(
		"publishes each chunk of a long backlog with the total of the entries it stored (%s)",
		async (_what, costOf, first) => {
			using dir = TempDir.createSync("@omp-spend-chunks-");
			const storage = new FailingAppendStorage();
			const manager = SessionManager.create("/project", dir.path(), storage, { suppressBreadcrumb: true });
			cleanup.push(() => manager.close().catch(() => undefined));
			manager.appendModelChange("anthropic/claude-sonnet-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			manager.appendMessage(reply("before", first));
			await manager.flush();
			// While every append fails, a backlog of about three 4 MiB chunks builds up past the frontier: entries of
			// about half a MiB, every third a reply with a cost.
			storage.failAll = true;
			let backlogCost = 0;
			for (let n = 0; n < 30; n++) {
				const cost = costOf(n);
				backlogCost += cost;
				manager.appendMessage(reply(`big ${n} ${"x".repeat(MiB / 2)}`, cost));
			}
			storage.failAll = false;
			// The flush writes the backlog in chunks: the second one fails.
			storage.failAt = 2;
			await expect(manager.flush()).rejects.toThrow("ENOSPC");
			const stored = oracleSpend(fs.readFileSync(file, "utf8"));
			// The first chunk landed, the rest did not. What it published is the figure those bytes hold, not the
			// lifetime total less the rest: a two-decimal display of that residue reads a cent low.
			expect(stored).toBeGreaterThan(first);
			expect(stored).toBeLessThan(first + backlogCost);
			expect(await spendOf(storage, file)).toBe(stored);
			// The next flush appends the rest, each chunk with its own total.
			await manager.flush();
			const full = oracleSpend(fs.readFileSync(file, "utf8"));
			expect(await spendOf(storage, file)).toBe(full);
		},
		TIMEOUT,
	);

	it(
		"reads a torn or altered sidecar, and a journal changed in place since, as unknown",
		async () => {
			const store = await openStore("file", "file");
			const { manager, file } = await writeJournal(store);
			await manager.close();
			const oracle = await storedOracle(store.storage, file);
			expect(await spendOf(store.storage, file)).toBe(oracle);
			const sidecar = spendSidecarPath(file);
			const good = fs.readFileSync(sidecar, "latin1");
			// One cost digit altered: the checksum fails.
			const altered = `${good.slice(0, 7)}${good[7] === "0" ? "1" : "0"}${good.slice(8)}`;
			fs.writeFileSync(sidecar, altered, "latin1");
			expect(await spendOf(store.storage, file)).toBe("unknown");
			// Cut short, as a crash mid-write leaves it.
			fs.writeFileSync(sidecar, good.slice(0, 40), "latin1");
			expect(await spendOf(store.storage, file)).toBe("unknown");
			fs.writeFileSync(sidecar, good, "latin1");
			expect(await spendOf(store.storage, file)).toBe(oracle);
			// Bytes rewritten in place with the length kept (an older build's title write): the time moved.
			const fd = fs.openSync(file, "r+");
			try {
				const head = Buffer.alloc(16);
				fs.readSync(fd, head, 0, 16, 0);
				fs.writeSync(fd, head, 0, 16, 0);
			} finally {
				fs.closeSync(fd);
			}
			const future = new Date(Date.now() + 5_000);
			fs.utimesSync(file, future, future);
			expect(await spendOf(store.storage, file)).toBe("unknown");
			// A replacement of the same bytes by rename: another file.
			fs.writeFileSync(sidecar, good, "latin1");
			const bytes = fs.readFileSync(file);
			fs.writeFileSync(`${file}.tmp`, bytes);
			fs.renameSync(`${file}.tmp`, file);
			expect(await spendOf(store.storage, file)).toBe("unknown");
			// A sidecar that names the journal's device, inode, length and modification time, but not its change time
			// (an equal-length rewrite in place whose writer set the modification time back): unknown.
			const state = fs.statSync(file, { bigint: true });
			const cost = oracle;
			fs.writeFileSync(sidecar, encodeSpendSidecar(cost, { ...state, ctimeNs: state.ctimeNs - 1n })!, "latin1");
			expect(await spendOf(store.storage, file)).toBe("unknown");
			fs.writeFileSync(sidecar, encodeSpendSidecar(cost, state)!, "latin1");
			expect(await spendOf(store.storage, file)).toBe(oracle);
		},
		TIMEOUT,
	);

	it(
		"publishes nothing more from a writer whose file another writer wrote since",
		async () => {
			const store = await openStore("file", "file");
			const { manager, file } = await writeJournal(store);
			expect(await spendOf(store.storage, file)).toBe(await storedOracle(store.storage, file));
			// Another process appends a reply (an older build: no summary).
			const line = { type: "message", id: "ext00001", parentId: null, timestamp: "2026-12-25T00:00:00.000Z" };
			fs.appendFileSync(
				file,
				`${JSON.stringify({ ...line, message: { role: "assistant", content: [], usage: usage(1, 4) } })}\n`,
			);
			// This writer's next appends publish nothing: what its total counts is not known to be the file's.
			manager.appendMessage(reply("after", 2));
			await manager.flush().catch(() => undefined);
			manager.appendMessage(reply("after again", 1));
			await manager.flush().catch(() => undefined);
			const read = await spendOf(store.storage, file);
			expect([await storedOracle(store.storage, file), "unknown"]).toContain(read);
			expect(read).toBe("unknown");
			// A title this process writes is its own: a writer opened after it publishes again.
			await manager.close();
			const next = await SessionManager.open(file, "/project", store.storage, { suppressBreadcrumb: true });
			cleanup.push(() => next.close().catch(() => undefined));
			await store.storage.updateSessionTitle(file, {
				title: "t",
				source: "user",
				updatedAt: "2026-12-25T01:00:00.000Z",
			});
			next.appendMessage(reply("next", 0.5));
			await next.flush();
			expect(await spendOf(store.storage, file)).toBe(await storedOracle(store.storage, file));
		},
		TIMEOUT,
	);
});

/**
 * A copy of an artifacts tree carries a summary only to the bytes it wrote, from a source that has not changed since
 * the summary was read. Each case reads **each journal's own** summary against **its own** bytes: a tree total can
 * hide one journal billed another's spend behind a second journal carried correctly.
 */
describe("a copy of an artifacts tree carries each summary to its own bytes (file storage)", () => {
	/** A journal of one assistant reply costing `cost`, published whole with its summary. */
	async function publishJournal(storage: SessionStorage, file: string, id: string, cost: number): Promise<string> {
		const text = `${JSON.stringify({
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-12-25T00:00:00.000Z",
			message: { role: "assistant", content: [], usage: usage(10, cost) },
		})}\n`;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		await storage.writeTextAtomic(file, text, { spendCost: cost });
		expect(await spendOf(storage, file)).toBe(cost);
		return text;
	}

	/** Every journal under `dir`, each with the spend read for it and the spend its own stored bytes hold. */
	async function spendByJournal(
		storage: SessionStorage,
		dir: string,
	): Promise<Record<string, { read: number | "unknown" | "absent"; ownBytes: number }>> {
		const out: Record<string, { read: number | "unknown" | "absent"; ownBytes: number }> = {};
		for (const name of fs.readdirSync(dir)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(dir, name);
			out[name] = { read: await spendOf(storage, file), ownBytes: oracleSpend(fs.readFileSync(file, "utf8")) };
		}
		return out;
	}

	it(
		"never publishes a summary read before the copy for bytes the copy took after the source changed",
		async () => {
			using temp = TempDir.createSync("@omp-spend-copy-");
			const storage = new FileSessionStorage();
			const sourceSession = path.join(temp.path(), "src.jsonl");
			const source = path.join(temp.path(), "src", "Worker.jsonl");
			await publishJournal(storage, sourceSession, "rootaaaa", 0.5);
			const two = await publishJournal(storage, source, "aaaaaaaa", 0.25);
			// The control: a copy with nothing written to the source while it runs carries the source's own cost.
			const quiet = path.join(temp.path(), "quiet.jsonl");
			await publishJournal(storage, quiet, "rootqqqq", 0.5);
			await copyArtifactsUnderLease(storage, sourceSession, quiet);
			const quietTarget = path.join(temp.path(), "quiet", "Worker.jsonl");
			expect(oracleSpend(fs.readFileSync(quietTarget, "utf8"))).toBe(0.25);
			expect(await spendOf(storage, quietTarget)).toBe(0.25);
			// The race: the source is rewritten to another cost **of the same byte length** between the reading of its
			// summary and the copy of its bytes, so the bytes the copy takes are not the bytes that summary names.
			const destSession = path.join(temp.path(), "dst.jsonl");
			await publishJournal(storage, destSession, "rootbbbb", 0.5);
			const nine = two.replace('"id":"aaaaaaaa"', '"id":"bbbbbbbb"').replaceAll("0.25", "9.75");
			expect(Buffer.byteLength(nine)).toBe(Buffer.byteLength(two));
			const target = path.join(temp.path(), "dst", "Worker.jsonl");
			// A copier that writes through its own descriptor opens the destination after it has read the source's
			// summary, so the rewrite goes in there; one that uses `copyFileSync` has its window just after that
			// call. One row covers both, and whichever call the build makes is the one that fires.
			const realOpen = fs.openSync;
			const open = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof realOpen>) => {
				if (String(args[0]) === target) fs.writeFileSync(source, nine);
				return realOpen(...args);
			}) as typeof realOpen);
			const realCopy = fs.copyFileSync;
			const copy = spyOn(fs, "copyFileSync").mockImplementation(((...args: Parameters<typeof realCopy>) => {
				if (String(args[0]) === source) fs.writeFileSync(source, nine);
				return realCopy(...args);
			}) as typeof realCopy);
			try {
				await copyArtifactsUnderLease(storage, sourceSession, destSession);
			} finally {
				copy.mockRestore();
				open.mockRestore();
			}
			// Per journal: the copy holds the $9.75 bytes, so it reads that or unknown — never the $0.25 the summary
			// read before the copy named, which describes bytes this file never held.
			expect(oracleSpend(fs.readFileSync(target, "utf8"))).toBe(9.75);
			const read = await spendOf(storage, target);
			expect(read).not.toBe(0.25);
			expect([9.75, "unknown"]).toContain(read);
		},
		TIMEOUT,
	);

	it(
		"reads a journal replaced between the copy's own create and its binding as unknown, never as either spend",
		async () => {
			using temp = TempDir.createSync("@omp-spend-swapped-");
			const storage = new FileSessionStorage();
			const sourceSession = path.join(temp.path(), "src.jsonl");
			const destSession = path.join(temp.path(), "dst.jsonl");
			await publishJournal(storage, sourceSession, "rootaaaa", 0.5);
			await publishJournal(storage, destSession, "rootbbbb", 0.5);
			const from = path.join(temp.path(), "src");
			const to = path.join(temp.path(), "dst");
			const nine = await publishJournal(storage, path.join(from, "Worker.jsonl"), "srcwwwww", 9.75);
			// The replacement: another file of the very same length, holding a different spend.
			const swapIn = path.join(temp.path(), "swap.jsonl");
			const quarter = nine.replace('"id":"srcwwwww"', '"id":"swapwwww"').replaceAll("9.75", "0.25");
			expect(Buffer.byteLength(quarter)).toBe(Buffer.byteLength(nine));
			await publishJournal(storage, swapIn, "swapwwww", 0.25);
			fs.writeFileSync(swapIn, quarter);
			const target = path.join(to, "Worker.jsonl");
			// The window: the copy opens the destination it is creating, and the path is replaced the moment that
			// create returns — before the copy reads the state it binds its summary to.
			const realOpen = fs.openSync;
			const open = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof realOpen>) => {
				const handle = realOpen(...args);
				if (String(args[0]) === target && fs.existsSync(swapIn)) fs.renameSync(swapIn, target);
				return handle;
			}) as typeof realOpen);
			try {
				await copyArtifactsUnderLease(storage, sourceSession, destSession);
			} finally {
				open.mockRestore();
			}
			// The path holds the replacement's bytes. The summary binds the file the copy wrote, which the path no
			// longer names, so the read is unknown: neither the source's $9.75 nor the replacement's own $0.25 is
			// attributed to it. An unknown that was wanted, not one that happened to appear.
			expect(oracleSpend(fs.readFileSync(target, "utf8"))).toBe(0.25);
			const read = await spendOf(storage, target);
			expect(read).not.toBe(9.75);
			expect(read).not.toBe(0.25);
			expect(read).toBe("unknown");
		},
		TIMEOUT,
	);

	it(
		"publishes a stored prefix as the figure its own bytes hold, and a copy of it reads the same figure",
		async () => {
			using dir = TempDir.createSync("@omp-spend-residue-");
			const storage = new FailingAppendStorage();
			const manager = SessionManager.create("/project", dir.path(), storage, { suppressBreadcrumb: true });
			cleanup.push(() => manager.close().catch(() => undefined));
			manager.appendModelChange("anthropic/claude-sonnet-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			// A stored prefix worth half a cent.
			manager.appendMessage(reply("stored", 0.005));
			await manager.flush();
			// A backlog of about three 4 MiB chunks, with $7.31 on an entry of a later chunk: the first chunk's summary
			// is the lifetime total less that entry, which is a subtraction of two floats that do not cancel.
			storage.failAll = true;
			for (let n = 0; n < 30; n++) {
				manager.appendMessage(reply(`big ${n} ${"x".repeat(MiB / 2)}`, n === 25 ? 7.31 : 0));
			}
			storage.failAll = false;
			// The first chunk lands and publishes; the second fails, so what it published is what the file holds.
			storage.failAt = 2;
			await expect(manager.flush()).rejects.toThrow("ENOSPC");
			const stored = oracleSpend(fs.readFileSync(file, "utf8"));
			expect(stored).toBe(0.005);
			const published = await spendOf(storage, file);
			// The figure its own bytes hold, not the residue of backing $7.31 out of $7.315: a two-decimal display of
			// the residue reads $0.00 for half a cent.
			expect(published).toBe(stored);
			expect((published as number).toFixed(2)).toBe("0.01");
			// And the figure a copy of that journal takes is the same figure.
			const plain = new FileSessionStorage();
			const copy = path.join(dir.path(), "copy.jsonl");
			await copyTranscript(plain, file, copy);
			expect(await spendOf(plain, copy)).toBe(stored);
		},
		TIMEOUT,
	);

	it(
		"keeps a journal the copy skipped on its own summary, and never carries the source's to it",
		async () => {
			using temp = TempDir.createSync("@omp-spend-fork-");
			const storage = new FileSessionStorage();
			const sourceSession = path.join(temp.path(), "src.jsonl");
			const destSession = path.join(temp.path(), "dst.jsonl");
			await publishJournal(storage, sourceSession, "rootaaaa", 0.5);
			await publishJournal(storage, destSession, "rootbbbb", 0.5);
			const from = path.join(temp.path(), "src");
			const to = path.join(temp.path(), "dst");
			// The source tree: a worker the destination already has under the same name, and one it does not.
			const nine = await publishJournal(storage, path.join(from, "Worker.jsonl"), "srcwwwww", 9.75);
			await publishJournal(storage, path.join(from, "Other.jsonl"), "srcoooo1", 3);
			// The destination's own `Worker.jsonl`: other bytes, its own valid summary, the **same byte length**.
			const own = await publishJournal(storage, path.join(to, "Worker.jsonl"), "dstwwwww", 0.25);
			expect(Buffer.byteLength(own)).toBe(Buffer.byteLength(nine));
			// And one whose length differs: a name collision alone must not drop a destination's own summary.
			await publishJournal(storage, path.join(from, "Third.jsonl"), "srcttttt", 1.5);
			await publishJournal(storage, path.join(to, "Third.jsonl"), "dstttttttttt", 0.125);

			await copyArtifactsUnderLease(storage, sourceSession, destSession);

			const byJournal = await spendByJournal(storage, to);
			// Each journal's summary is its own bytes' total: the skipped ones keep theirs, the copied one takes the
			// source's. A total alone would pass with one journal billed another's spend and a second too low.
			expect(byJournal).toEqual({
				"Worker.jsonl": { read: 0.25, ownBytes: 0.25 },
				"Third.jsonl": { read: 0.125, ownBytes: 0.125 },
				"Other.jsonl": { read: 3, ownBytes: 3 },
			});
			const total = Object.values(byJournal).reduce((sum, row) => sum + (row.read as number), 0);
			expect(total).toBe(0.25 + 0.125 + 3);
		},
		TIMEOUT,
	);
	it(
		"leaves a journal that appeared or changed while the copy ran on its own summary",
		async () => {
			using temp = TempDir.createSync("@omp-spend-appeared-");
			const storage = new FileSessionStorage();
			const sourceSession = path.join(temp.path(), "src.jsonl");
			const destSession = path.join(temp.path(), "dst.jsonl");
			await publishJournal(storage, sourceSession, "rootaaaa", 0.5);
			await publishJournal(storage, destSession, "rootbbbb", 0.5);
			const from = path.join(temp.path(), "src");
			const to = path.join(temp.path(), "dst");
			const nine = await publishJournal(storage, path.join(from, "Appeared.jsonl"), "srcaaaaa", 9.75);
			await publishJournal(storage, path.join(from, "Changed.jsonl"), "srcccccc", 9.75);
			await publishJournal(storage, path.join(from, "Other.jsonl"), "srcoooo1", 3);
			// `Changed.jsonl` is in the destination before anything is read; `Appeared.jsonl` is not, and both are
			// written by another writer while the copy runs. The first is the shape a state reading cannot see at
			// all: a journal absent when the tree was read is in no reading of it.
			const early = await publishJournal(storage, path.join(to, "Changed.jsonl"), "dstcccc", 0.0625);
			const realCp = fs.promises.cp;
			const cp = spyOn(fs.promises, "cp").mockImplementation((async (...args: Parameters<typeof realCp>) => {
				await realCp(...args);
				// Same byte length as the source's, different bytes and a different cost.
				const appeared = nine.replace('"id":"srcaaaaa"', '"id":"dstaaaaa"').replaceAll("9.75", "0.25");
				expect(Buffer.byteLength(appeared)).toBe(Buffer.byteLength(nine));
				await storage.writeTextAtomic(path.join(to, "Appeared.jsonl"), appeared, { spendCost: 0.25 });
				// And a different byte length for the one that was already there: a name collision, nothing more.
				const changed = `${early.replace('"id":"dstcccc"', '"id":"dstcccc2"')}`;
				expect(Buffer.byteLength(changed)).not.toBe(Buffer.byteLength(early));
				await storage.writeTextAtomic(path.join(to, "Changed.jsonl"), changed, { spendCost: 0.0625 });
			}) as typeof realCp);
			try {
				await copyArtifactsUnderLease(storage, sourceSession, destSession);
			} finally {
				cp.mockRestore();
			}

			// Per journal: each destination journal reads the total of its own bytes, and no journal another's.
			expect(await spendByJournal(storage, to)).toEqual({
				"Appeared.jsonl": { read: 0.25, ownBytes: 0.25 },
				"Changed.jsonl": { read: 0.0625, ownBytes: 0.0625 },
				"Other.jsonl": { read: 3, ownBytes: 3 },
			});
		},
		TIMEOUT,
	);

	it(
		"publishes for a destination an earlier attempt copied and left unknown, and the number is its own bytes'",
		async () => {
			using temp = TempDir.createSync("@omp-spend-repair-");
			const storage = new FileSessionStorage();
			const sourceSession = path.join(temp.path(), "src.jsonl");
			const destSession = path.join(temp.path(), "dst.jsonl");
			await publishJournal(storage, sourceSession, "rootaaaa", 0.5);
			await publishJournal(storage, destSession, "rootbbbb", 0.5);
			const from = path.join(temp.path(), "src");
			const to = path.join(temp.path(), "dst");
			const source = path.join(from, "Worker.jsonl");
			await publishJournal(storage, source, "srcwwwww", 4.25);
			// What a copy that was interrupted before it could publish leaves: the source's bytes, no summary.
			fs.mkdirSync(to, { recursive: true });
			const target = path.join(to, "Worker.jsonl");
			fs.copyFileSync(source, target);
			expect(await spendOf(storage, target)).toBe("unknown");

			await copyArtifactsUnderLease(storage, sourceSession, destSession);

			// Repaired, and the number is the fold of the destination's own bytes, not a number carried in.
			const read = await spendOf(storage, target);
			expect(read).toBe(oracleSpend(fs.readFileSync(target, "utf8")));
			expect(read).toBe(4.25);
			// The load-bearing assumption, checked rather than asserted: a journal's published spend is a function of
			// its bytes alone. The two files hold the same bytes and fold to the same cost.
			expect(fs.readFileSync(target).equals(fs.readFileSync(source))).toBe(true);
			expect(oracleSpend(fs.readFileSync(target, "utf8"))).toBe(oracleSpend(fs.readFileSync(source, "utf8")));
			// A destination whose bytes are NOT the source's is still left alone by the same path.
			const foreign = path.join(to, "Foreign.jsonl");
			await publishJournal(storage, path.join(from, "Foreign.jsonl"), "srcfffff", 9.75);
			await publishJournal(storage, foreign, "dstfffff", 0.125);
			await copyArtifactsUnderLease(storage, sourceSession, destSession);
			expect(await spendOf(storage, foreign)).toBe(0.125);
		},
		TIMEOUT,
	);

	it.each(MEMORY_STORES.filter(store => store.kind === "file" || store.kind === "sqlite").map(s => [s.kind, s.url]))(
		"holds the label when it could not mark what the copy lost, on %s storage",
		async (kind, url) => {
			const store = await openStore(kind, url);
			const sourceSession = path.join(store.dir, "src.jsonl");
			const destSession = path.join(store.dir, "dst.jsonl");
			await store.storage.writeTextAtomic(sourceSession, "");
			await store.storage.writeTextAtomic(destSession, "");
			const from = path.join(store.dir, "src");
			await store.storage.writeTextAtomic(path.join(from, "Kept.jsonl"), journalLine("keptkept", 3), {
				spendCost: 3,
			});
			await store.storage.writeTextAtomic(path.join(from, "Lost.jsonl"), journalLine("lostlost", 1.5), {
				spendCost: 1.5,
			});
			// The copy of one journal fails, and so does the mark's own write: one full disk, one unreachable
			// store, and every stage fails together. The condition that makes the mark necessary is the condition
			// that stops it being made, so the mark alone cannot be what holds the label here.
			const target = path.join(store.dir, "dst", "Lost.jsonl");
			const full = () => Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
			// File storage's journal copier writes with `fs` rather than through the storage, so the source is made
			// unreadable as well: one full disk or one unreachable store fails every writer of this journal, which
			// is the whole point — the mark cannot be the only thing holding the label when it fails with them.
			const sourceLost = path.join(from, "Lost.jsonl");
			const mode = kind === "file" ? fs.statSync(sourceLost).mode : undefined;
			if (mode !== undefined) fs.chmodSync(sourceLost, 0);
			const write = store.storage.writeTextAtomic.bind(store.storage);
			const writeLines = store.storage.writeLinesAtomic!.bind(store.storage);
			const spyWrite = spyOn(store.storage, "writeTextAtomic").mockImplementation((async (
				file: string,
				text: string,
				options?: unknown,
			) => {
				if (file === target) throw full();
				return write(file, text, options as never);
			}) as typeof store.storage.writeTextAtomic);
			const spyLines = spyOn(store.storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				if (file === target) throw full();
				await writeLines(file, lines, options);
			});
			try {
				await copyArtifactsUnderLease(store.storage, sourceSession, destSession);
			} finally {
				spyWrite.mockRestore();
				spyLines.mockRestore();
				if (mode !== undefined) fs.chmodSync(sourceLost, mode);
			}
			// Nothing in the tree records the loss, so the destination must not read as a settled, complete one.
			const listed = await listTreeJournals(store.storage, destSession);
			expect(listed.map(file => path.basename(file))).toEqual(["Kept.jsonl"]);
			expect(artifactsCopyPending(destSession)).toBe(true);
		},
		TIMEOUT,
	);

	it.each(MEMORY_STORES.filter(store => store.kind === "file" || store.url).map(s => [s.kind, s.url] as const))(
		"never replaces a journal that landed while the mark was being made, on %s storage",
		async (kind, url) => {
			const store = await openStore(kind, url);
			const from = path.join(store.dir, "src");
			const to = path.join(store.dir, "dst");
			await store.storage.writeTextAtomic(path.join(store.dir, "src.jsonl"), "");
			await store.storage.writeTextAtomic(path.join(store.dir, "dst.jsonl"), "");
			await store.storage.writeTextAtomic(path.join(from, "Worker.jsonl"), journalLine("srcwwwww", 1.5), {
				spendCost: 1.5,
			});
			// A real journal at the very path the mark would take, published after the mark decided to make one.
			// The window is between deciding and writing: a check of absence is not a guard over an unconditional
			// write, so the mark must carry its precondition into the write itself.
			const target = path.join(to, "Worker.jsonl");
			await store.storage.writeTextAtomic(target, journalLine("dstwwwww", 3), { spendCost: 3 });
			const exists = store.storage.exists.bind(store.storage);
			const spy = spyOn(store.storage, "exists").mockImplementation(async (file: string) =>
				file === target ? false : exists(file),
			);
			try {
				await markUncopiedJournals(store.storage, from, to);
			} finally {
				spy.mockRestore();
			}
			// The journal is whole and its spend is its own: the mark lost the race and changed nothing.
			expect(await store.storage.readText(target)).toBe(journalLine("dstwwwww", 3));
			expect((await store.storage.readSpend!([target])).get(target)).toBe(3);
		},
		TIMEOUT,
	);

	it.each(MEMORY_STORES.filter(store => store.kind === "file" || store.kind === "sqlite").map(s => [s.kind, s.url]))(
		"recovers an unreadable journal on retry after marking it missing, on %s storage",
		async (kind, url) => {
			const { storage, dir } = await openStore(kind, url);
			const sourceSession = path.join(dir, "src.jsonl");
			const destSession = path.join(dir, "dst.jsonl");
			const kept = path.join(dir, "dst", "Kept.jsonl");
			const sourceLost = path.join(dir, "src", "Lost.jsonl");
			const target = path.join(dir, "dst", "Lost.jsonl");
			const lostBody = journalLine("lostlost", 1.5);
			await storage.writeTextAtomic(sourceSession, "");
			await storage.writeTextAtomic(destSession, "");
			await storage.writeTextAtomic(path.join(dir, "src", "Kept.jsonl"), journalLine("keptkept", 3), {
				spendCost: 3,
			});
			await storage.writeTextAtomic(sourceLost, lostBody, { spendCost: 1.5 });
			const fault = Object.assign(new Error("Unreadable source"), { code: "EACCES" });
			const originalOpen = fs.openSync;
			const unreadableFile =
				kind === "file"
					? spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
							if (file === sourceLost && flags === "r") throw fault;
							return originalOpen(file, flags, mode);
						})
					: undefined;
			const readChunks = storage.readChunks!.bind(storage);
			const unreadable = spyOn(storage, "readChunks").mockImplementation((file, offset) => {
				if (file === sourceLost) throw fault;
				return readChunks(file, offset);
			});
			try {
				await copyArtifactsUnderLease(storage, sourceSession, destSession);
			} finally {
				unreadable.mockRestore();
				unreadableFile?.mockRestore();
			}
			const marked = await listTreeJournals(storage, destSession);
			expect(marked.sort()).toEqual([kept, target]);
			expect(await storage.readText(target)).toBe("");
			expect(await spendOf(storage, target)).toBe("unknown");
			expect(await spendOf(storage, sourceLost)).toBe(1.5);

			await copyArtifactsUnderLease(storage, sourceSession, destSession);

			expect(await storage.readText(target)).toBe(lostBody);
			const recovered = await listTreeJournals(storage, destSession);
			expect(recovered.sort()).toEqual([kept, target]);
			expect(await storage.readSpend!(recovered)).toEqual(
				new Map([
					[kept, 3],
					[target, 1.5],
				]),
			);
			expect(artifactsCopyPending(destSession)).toBe(false);
		},
		TIMEOUT,
	);

	it.each(
		MEMORY_STORES.filter(store => store.kind === "file" || store.url).map(s => [s.kind, s.url ?? "file"] as const),
	)(
		"keeps a real journal published after retry found an empty marker, on %s storage",
		async (kind, url) => {
			const { storage, dir, peer } =
				kind === "file" ? { ...(await openStore(kind, url)), peer: undefined } : await openIndexedPair(kind, url);
			const sourceSession = path.join(dir, "src.jsonl");
			const destSession = path.join(dir, "dst.jsonl");
			const target = path.join(dir, "dst", "Lost.jsonl");
			const winner = journalLine("dstwwwww", 3);
			await storage.writeTextAtomic(sourceSession, "");
			await storage.writeTextAtomic(destSession, "");
			await storage.writeTextAtomic(path.join(dir, "src", "Lost.jsonl"), journalLine("lostlost", 1.5), {
				spendCost: 1.5,
			});
			await storage.writeTextAtomic(target, "");
			let raced = false;
			if (!peer) {
				const open = fs.openSync;
				const openStage = spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
					const candidate = String(file);
					if (
						!raced &&
						candidate.startsWith(path.join(path.dirname(target), ".Lost.jsonl.")) &&
						candidate.endsWith(".tmp")
					) {
						raced = true;
						new FileSessionStorage().writeTextSync(target, winner, { spendCost: 3 });
					}
					return open(file, flags, mode);
				});
				try {
					await copyArtifactsUnderLease(storage, sourceSession, destSession);
				} finally {
					openStage.mockRestore();
				}
			} else {
				const write = storage.writeLinesAtomic!.bind(storage);
				const publish = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
					if (file === target) {
						raced = true;
						await peer.writeTextAtomic(target, winner, { spendCost: 3 });
						expect(await peer.readText(target)).toBe(winner);
						expect(storage.statSync(target).size).toBe(0);
					}
					await write(file, lines, options);
				});
				try {
					await copyArtifactsUnderLease(storage, sourceSession, destSession);
				} finally {
					publish.mockRestore();
				}
			}
			expect(raced).toBe(true);
			await storage.refresh?.({ paths: [target] });
			expect(await storage.readText(target)).toBe(winner);
			expect(await spendOf(storage, target)).toBe(3);
		},
		TIMEOUT,
	);

	it.each(["rename", "tree replacement", "raw write"])(
		"preserves a real journal published by another process after the file guard (%s)",
		async operation => {
			const { storage, dir } = await openStore("file", "file");
			const sourceSession = path.join(dir, "src.jsonl");
			const destSession = path.join(dir, "dst.jsonl");
			const target = path.join(dir, "dst", "Lost.jsonl");
			const real = path.join(dir, "competing", "Lost.jsonl");
			const winner = journalLine("dstwwwww", 3);
			await storage.writeTextAtomic(sourceSession, "");
			await storage.writeTextAtomic(destSession, "");
			await storage.writeTextAtomic(path.join(dir, "src", "Lost.jsonl"), journalLine("lostlost", 1.5));
			await storage.writeTextAtomic(target, "");
			await storage.writeTextAtomic(real, winner, { spendCost: 3 });
			const rename = FileSessionStorage.prototype.renameSync;
			const module = new URL("../../src/session/session-storage.ts", import.meta.url).href;
			const script = `
				import * as path from "node:path";
				import { copyTreeJournals, FileSessionStorage, SessionLockError } from ${JSON.stringify(module)};
				const [operation, source, destination] = process.argv.slice(-3);
				try {
					const storage = new FileSessionStorage();
					if (operation === "rename") {
						await storage.rename(source, destination);
					} else if (operation === "raw write") {
						await storage.writeText(destination, await storage.readText(source));
					} else {
						const { failed } = await copyTreeJournals(path.dirname(source), path.dirname(destination), { replace: true });
						if (failed.length > 0) {
							if (!failed[0].includes("holds the publish lock")) throw new Error(failed.join("\\n"));
							console.log("blocked");
							process.exit(0);
						}
					}
					console.log("published");
				} catch (error) {
					if (!(error instanceof SessionLockError)) throw error;
					console.log("blocked");
				}
			`;
			const publish = (): string => {
				const child = Bun.spawnSync({
					cmd: [process.execPath, "-e", script, operation, real, target],
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10_000,
				});
				if (child.exitCode !== 0) throw new Error(child.stderr.toString());
				return child.stdout.toString().trim();
			};
			let first: string | undefined;
			const observer = spyOn(FileSessionStorage.prototype, "renameSync").mockImplementation(
				function (this: FileSessionStorage, from, to) {
					if (to === target && first === undefined) {
						first = publish();
						if (first === "published") expect(fs.readFileSync(target, "utf8")).toBe(winner);
					}
					rename.call(this, from, to);
				},
			);
			try {
				await copyArtifactsUnderLease(storage, sourceSession, destSession);
			} finally {
				observer.mockRestore();
			}
			if (first === "blocked") expect(publish()).toBe("published");
			expect(await storage.readText(target)).toBe(winner);
			expect(first).toBe("blocked");
			expect(await spendOf(storage, target)).toBe(operation === "raw write" ? "unknown" : 3);
		},
		TIMEOUT,
	);

	it(
		"keeps a journal and its spend when the exclusive tree copier publishes during marker creation",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const from = path.join(dir, "src");
			const competing = path.join(dir, "competing");
			const to = path.join(dir, "dst");
			const name = "Worker.jsonl";
			const target = path.join(to, name);
			const winner = journalLine("dstwwwww", 3);
			await storage.writeTextAtomic(path.join(from, name), journalLine("lostlost", 1.5), { spendCost: 1.5 });
			await storage.writeTextAtomic(path.join(competing, name), winner, { spendCost: 3 });
			const rename = FileSessionStorage.prototype.renameSync;
			const link = fs.linkSync;
			const module = new URL("../../src/session/session-storage.ts", import.meta.url).href;
			const script = `
				import { copyTreeJournals, FileSessionStorage } from ${JSON.stringify(module)};
				const [source, destination, target] = process.argv.slice(-3);
				const copied = await copyTreeJournals(source, destination, { replace: false });
				const storage = new FileSessionStorage();
				const body = await storage.exists(target) ? await storage.readText(target) : undefined;
				const spend = (await storage.readSpend([target])).get(target);
				console.log(JSON.stringify({ failed: copied.failed, body, spend }));
			`;
			const publish = (): { failed: string[]; body?: string; spend?: number } => {
				const child = Bun.spawnSync({
					cmd: [process.execPath, "-e", script, competing, to, target],
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10_000,
				});
				if (child.exitCode !== 0) throw new Error(child.stderr.toString());
				return JSON.parse(child.stdout.toString());
			};
			let first: { failed: string[]; body?: string; spend?: number } | undefined;
			const race = (destination: fs.PathLike): void => {
				if (destination === target && first === undefined) {
					expect(fs.existsSync(target)).toBe(false);
					first = publish();
					if (first.failed.length === 0) expect(first).toEqual({ failed: [], body: winner, spend: 3 });
				}
			};
			const renameObserver = spyOn(FileSessionStorage.prototype, "renameSync").mockImplementation(
				function (this: FileSessionStorage, source, destination) {
					race(destination);
					rename.call(this, source, destination);
				},
			);
			const linkObserver = spyOn(fs, "linkSync").mockImplementation((source, destination) => {
				race(destination);
				link(source, destination);
			});
			try {
				await markUncopiedJournals(storage, from, to);
			} finally {
				linkObserver.mockRestore();
				renameObserver.mockRestore();
			}
			expect(first).toBeDefined();
			if (first?.failed.length) {
				expect(first.failed[0]).toContain("holds the publish lock");
				expect(publish()).toEqual({ failed: [], body: winner, spend: 3 });
			}
			expect(await storage.readText(target)).toBe(winner);
			expect(await spendOf(storage, target)).toBe(3);
		},
		TIMEOUT,
	);

	it(
		"refuses to publish a marker over a journal created without the file lock",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const from = path.join(dir, "src");
			const to = path.join(dir, "dst");
			const name = "Worker.jsonl";
			const target = path.join(to, name);
			const winner = journalLine("dstwwwww", 3);
			await storage.writeTextAtomic(path.join(from, name), journalLine("lostlost", 1.5));
			const rename = FileSessionStorage.prototype.renameSync;
			const link = fs.linkSync;
			let injected = false;
			const race = (destination: fs.PathLike): void => {
				if (destination !== target || injected) return;
				fs.writeFileSync(target, winner, { flag: "wx" });
				injected = true;
			};
			const renameObserver = spyOn(FileSessionStorage.prototype, "renameSync").mockImplementation(
				function (this: FileSessionStorage, source, destination) {
					race(destination);
					rename.call(this, source, destination);
				},
			);
			const linkObserver = spyOn(fs, "linkSync").mockImplementation((source, destination) => {
				race(destination);
				link(source, destination);
			});
			try {
				expect(await markUncopiedJournals(storage, from, to)).toEqual({ unmarked: [] });
			} finally {
				linkObserver.mockRestore();
				renameObserver.mockRestore();
			}
			expect(injected).toBe(true);
			expect(await storage.readText(target)).toBe(winner);
		},
		TIMEOUT,
	);

	it(
		"keeps a journal published after the filesystem transcript copier checked absence",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const from = path.join(dir, "src");
			const to = path.join(dir, "dst");
			const target = path.join(to, "Worker.jsonl");
			const winner = journalLine("dstwwwww", 3);
			await storage.writeTextAtomic(path.join(from, "Worker.jsonl"), journalLine("lostlost", 1.5));
			const exists = storage.exists.bind(storage);
			let injected = false;
			const observer = spyOn(storage, "exists").mockImplementation(async file => {
				const present = await exists(file);
				if (file === target && !present && !injected) {
					injected = true;
					await new FileSessionStorage().writeTextAtomic(target, winner, { spendCost: 3 });
				}
				return present;
			});
			let copied: TranscriptPlacement[];
			try {
				copied = await copyTreeUnderLease(storage, from, to);
			} finally {
				observer.mockRestore();
			}
			expect(injected).toBe(true);
			expect(await storage.readText(target)).toBe(winner);
			expect(await spendOf(storage, target)).toBe(3);
			expect(copied).toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"copies a journal while its source has a live publication lock",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const sourceSession = path.join(dir, "src.jsonl");
			const destSession = path.join(dir, "dst.jsonl");
			const body = journalLine("srcwwwww", 1.5);
			await storage.writeTextAtomic(sourceSession, "");
			await storage.writeTextAtomic(destSession, "");
			await storage.writeTextAtomic(path.join(dir, "src", "Worker.jsonl"), body, { spendCost: 1.5 });
			fs.writeFileSync(path.join(dir, "src", ".Worker.jsonl.lock"), `${process.pid}:${Date.now()}\n`, {
				flag: "wx",
			});

			await copyArtifactsUnderLease(storage, sourceSession, destSession);

			const target = path.join(dir, "dst", "Worker.jsonl");
			expect(await storage.readText(target)).toBe(body);
			expect(await spendOf(storage, target)).toBe(1.5);
			expect(artifactsCopyPending(destSession)).toBe(false);
		},
		TIMEOUT,
	);

	it.each(["truncate", "retitle", "unlink"])(
		"does not %s a journal while another process publishes its replacement",
		async operation => {
			const store = await openStore("file", "file");
			const { manager, file } = await writeJournal(store);
			await manager.close();
			const original = await store.storage.readText(file);
			const replacement = original.replace("planned", "completed");
			expect(replacement).not.toBe(original);
			const module = new URL("../../src/session/session-storage.ts", import.meta.url).href;
			const script = `
				import { FileSessionStorage, SessionLockError } from ${JSON.stringify(module)};
				const [operation, file] = process.argv.slice(-2);
				const storage = new FileSessionStorage();
				try {
					if (operation === "truncate") await storage.openWriter(file, { flags: "w" }).close();
					else if (operation === "retitle") {
						await storage.updateSessionTitle(file, { title: "other", source: "user", updatedAt: new Date().toISOString() });
					} else await storage.unlink(file);
					console.log("published");
				} catch (error) {
					if (!(error instanceof SessionLockError)) throw error;
					console.log("blocked");
				}
			`;
			const rename = FileSessionStorage.prototype.renameSync;
			let status: string | undefined;
			let duringPublish: string | undefined;
			const observer = spyOn(FileSessionStorage.prototype, "renameSync").mockImplementation(
				function (this: FileSessionStorage, source, destination) {
					if (destination === file) {
						const child = Bun.spawnSync({
							cmd: [process.execPath, "-e", script, operation, file],
							stdout: "pipe",
							stderr: "pipe",
							timeout: 10_000,
						});
						if (child.exitCode !== 0) throw new Error(child.stderr.toString());
						status = child.stdout.toString().trim();
						duringPublish = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
					}
					rename.call(this, source, destination);
				},
			);
			try {
				await store.storage.writeTextAtomic(file, replacement, { expectedSize: Buffer.byteLength(original) });
			} finally {
				observer.mockRestore();
			}
			expect(duringPublish).toBe(original);
			expect(status).toBe("blocked");
			expect(await store.storage.readText(file)).toBe(replacement);
		},
		TIMEOUT,
	);

	it(
		"reports a directory occupying the destination journal leaf as a failed copy",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const from = path.join(dir, "src");
			const to = path.join(dir, "dst");
			const source = path.join(from, "Worker.jsonl");
			const occupied = path.join(to, "Worker.jsonl");
			const original = journalLine("srcwwwww", 1.5);
			await storage.writeTextAtomic(source, original, { spendCost: 1.5 });
			await fs.promises.mkdir(occupied, { recursive: true });

			const { failed } = await copyTreeJournals(from, to, { replace: false });

			expect(failed).toEqual([expect.stringContaining(source)]);
			expect(fs.statSync(occupied).isDirectory()).toBe(true);
			expect(await storage.readText(source)).toBe(original);
		},
		TIMEOUT,
	);

	it(
		"keeps both copies, and the bytes and spend of a child journal published at its name during archive restore",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const archive = path.join(getArchivedSessionsDir(dir), "--project--", `root${ARCHIVED_SESSION_SUFFIX}`);
			const live = liveSessionPathForArchive(archive, dir)!;
			const archivedChild = path.join(archive.slice(0, -ARCHIVED_SESSION_SUFFIX.length), "Worker.jsonl");
			const target = path.join(live.slice(0, -".jsonl".length), "Worker.jsonl");
			const winner = journalLine("dstwwwww", 3);
			const archived = archivedRootTranscript(journalLine("rootaaaa", 0.5));
			await Bun.write(archive, Bun.gzipSync(Buffer.from(archived)), { createPath: true });
			await storage.writeTextAtomic(archivedChild, journalLine("srcwwwww", 2), { spendCost: 2 });
			const copy = fsp.copyFile;
			let published = false;
			const observer = spyOn(fsp, "copyFile").mockImplementation(async (source, destination, mode) => {
				await copy(source, destination, mode);
				if (source === archivedChild) {
					await storage.writeTextAtomic(target, winner, { spendCost: 3 });
					expect(await storage.readText(target)).toBe(winner);
					published = true;
				}
			});
			let restored: RestoredSession;
			try {
				restored = await restore(archive, dir);
			} finally {
				observer.mockRestore();
			}
			expect(published).toBe(true);
			// The name is taken: the restore refuses it (needs-recovery, naming both paths) and keeps both.
			expect(restored.artifactsRestored).toBe(false);
			expect(restored.notRestored).toEqual([expect.stringContaining("needs-recovery")]);
			expect(restored.notRestored[0]).toContain(target);
			expect(restored.notRestored[0]).toContain(archivedChild);
			expect(await storage.readText(target)).toBe(winner);
			expect(await spendOf(storage, target)).toBe(3);
			expect(await storage.readText(archivedChild)).toBe(journalLine("srcwwwww", 2));
			expect(await Bun.file(archive).exists()).toBe(true);
		},
		TIMEOUT,
	);

	it(
		"preserves a live journal with newer entries published while its archive inflates",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const archive = path.join(getArchivedSessionsDir(dir), "--project--", `root${ARCHIVED_SESSION_SUFFIX}`);
			const live = liveSessionPathForArchive(archive, dir)!;
			const original = archivedRootTranscript(journalLine("rootaaaa", 0.5));
			const winner = original + journalLine("dstwwwww", 3);
			await Bun.write(archive, Bun.gzipSync(Buffer.from(original)), { createPath: true });
			const stat = fsp.stat;
			let published = false;
			const observer = spyOn(fsp, "stat").mockImplementation((async (...args: Parameters<typeof stat>) => {
				const found = await stat(...args);
				const candidate = String(args[0]);
				if (
					!published &&
					path.dirname(candidate) === path.dirname(live) &&
					SESSION_STAGING_RE.exec(path.basename(candidate))?.[1] === path.basename(live)
				) {
					await storage.writeTextAtomic(live, winner, { spendCost: 3.5 });
					expect(await storage.readText(live)).toBe(winner);
					published = true;
				}
				return found;
			}) as typeof stat);
			let bytes: number;
			try {
				({ bytes } = await restore(archive, dir));
			} finally {
				observer.mockRestore();
			}
			expect(published).toBe(true);
			expect(await storage.readText(live)).toBe(winner);
			expect(await spendOf(storage, live)).toBe(3.5);
			expect(bytes).toBe(Buffer.byteLength(winner));
			expect(await Bun.file(archive).exists()).toBe(false);
		},
		TIMEOUT,
	);

	it(
		"keeps the spend of a same-length journal that replaced an archive copy",
		async () => {
			const { storage, dir } = await openStore("file", "file");
			const archive = path.join(getArchivedSessionsDir(dir), "--project--", `root${ARCHIVED_SESSION_SUFFIX}`);
			const live = liveSessionPathForArchive(archive, dir)!;
			const archivedChild = path.join(archive.slice(0, -ARCHIVED_SESSION_SUFFIX.length), "Worker.jsonl");
			const target = path.join(live.slice(0, -".jsonl".length), "Worker.jsonl");
			const original = journalLine("srcwwwww", 2);
			const winner = journalLine("dstwwwww", 3);
			expect(Buffer.byteLength(winner)).toBe(Buffer.byteLength(original));
			const archived = archivedRootTranscript(journalLine("rootaaaa", 0.5));
			await Bun.write(archive, Bun.gzipSync(Buffer.from(archived)), { createPath: true });
			await storage.writeTextAtomic(archivedChild, original, { spendCost: 2 });

			let published = false;
			const replace = async (destination: fs.PathLike): Promise<void> => {
				if (destination !== target || published) return;
				expect(await storage.readText(target)).toBe(original);
				await storage.writeTextAtomic(target, winner, { spendCost: 3 });
				published = true;
			};
			const rename = fsp.rename;
			const renameObserver = spyOn(fsp, "rename").mockImplementation(async (source, destination) => {
				await rename(source, destination);
				await replace(destination);
			});
			const link = fsp.link;
			const linkObserver = spyOn(fsp, "link").mockImplementation(async (source, destination) => {
				await link(source, destination);
				await replace(destination);
			});
			try {
				await restore(archive, dir);
			} finally {
				linkObserver.mockRestore();
				renameObserver.mockRestore();
			}
			expect(published).toBe(true);
			expect(await storage.readText(target)).toBe(winner);
			expect(await spendOf(storage, target)).toBe(3);
		},
		TIMEOUT,
	);

	it.each(MEMORY_STORES.filter(store => store.kind === "file" || store.kind === "sqlite").map(s => [s.kind, s.url]))(
		"persists one copy identity across journal and directory markers on %s storage",
		async (kind, url) => {
			const { storage, dir } = await openStore(kind, url);
			const from = path.join(dir, "src");
			const to = path.join(dir, "dst");
			const unreadable = path.join(from, "Nested");
			const source = path.join(from, "Lost.jsonl");
			const target = path.join(to, "Lost.jsonl");
			await storage.writeTextAtomic(source, journalLine("lostlost", 1.5), { spendCost: 1.5 });
			await storage.writeTextAtomic(path.join(unreadable, "Child.jsonl"), journalLine("lostchld", 3), {
				spendCost: 3,
			});
			const list = storage.listFilesSync.bind(storage);
			const spy = spyOn(storage, "listFilesSync").mockImplementation((directory, pattern) => {
				if (directory === unreadable) throw Object.assign(new Error("Unreadable directory"), { code: "EACCES" });
				return list(directory, pattern);
			});
			try {
				expect(await markUncopiedJournals(storage, from, to)).toEqual({ unmarked: [] });
				expect(await markUncopiedJournals(storage, from, to)).toEqual({ unmarked: [] });
			} finally {
				spy.mockRestore();
			}
			const journals = await listTreeJournals(storage, `${to}.jsonl`);
			expect(journals).toHaveLength(2);
			expect(journals).toContain(target);
			const derived = journals.find(file => file !== target)!;
			const identity = JSON.parse(await storage.readText(`${target}.uncopied`));
			expect(identity).toEqual({
				type: "uncopied-journal",
				copyId: expect.stringMatching(/^[0-9a-f-]{36}$/),
				cause: "missing-journal",
				source,
			});
			expect(JSON.parse(await storage.readText(derived))).toEqual({
				type: "uncopied-journal",
				copyId: identity.copyId,
				cause: "unreadable-directory",
				source: unreadable,
			});
			expect(await storage.readSpend!(journals)).toEqual(
				new Map([
					[target, undefined],
					[derived, undefined],
				]),
			);
		},
		TIMEOUT,
	);

	it.each(MEMORY_STORES.flatMap(({ kind, url }) => (kind !== "file" && url ? [[kind, url] as const] : [])))(
		"preserves a real journal published just after the absent-destination check on %s storage",
		async (kind, url) => {
			const { storage, peer, dir } = await openIndexedPair(kind, url);
			const sourceSession = path.join(dir, "src.jsonl");
			const destSession = path.join(dir, "dst.jsonl");
			const target = path.join(dir, "dst", "Lost.jsonl");
			const winner = journalLine("dstwwwww", 3);
			await storage.writeTextAtomic(sourceSession, "");
			await storage.writeTextAtomic(destSession, "");
			await storage.writeTextAtomic(path.join(dir, "src", "Lost.jsonl"), journalLine("lostlost", 1.5));
			const exists = storage.exists.bind(storage);
			let injected = false;
			const observer = spyOn(storage, "exists").mockImplementation(async file => {
				const answer = await exists(file);
				if (file === target && !answer && !injected) {
					injected = true;
					await peer.writeTextAtomic(target, winner, { expectedSize: null, spendCost: 3 });
					expect(await peer.readText(target)).toBe(winner);
					expect(storage.existsSync(target)).toBe(false);
				}
				return answer;
			});
			try {
				await copyArtifactsUnderLease(storage, sourceSession, destSession);
			} finally {
				observer.mockRestore();
			}
			expect(injected).toBe(true);
			await storage.refresh?.({ paths: [target] });
			expect(await storage.readText(target)).toBe(winner);
			expect(await spendOf(storage, target)).toBe(3);
			expect(artifactsCopyPending(destSession)).toBe(false);
		},
		TIMEOUT,
	);

	it.each(MEMORY_STORES.filter(store => store.kind !== "file" && store.url).map(store => [store.kind, store.url!]))(
		"marks a journal a copy lost on %s storage, where the listing reads keys and not files",
		async (kind, url) => {
			const store = await openStore(kind, url);
			const sourceSession = path.join(store.dir, "src.jsonl");
			const destSession = path.join(store.dir, "dst.jsonl");
			await store.storage.writeTextAtomic(sourceSession, "");
			await store.storage.writeTextAtomic(destSession, "");
			const kept = path.join(store.dir, "src", "Kept.jsonl");
			const lost = path.join(store.dir, "src", "Lost.jsonl");
			await store.storage.writeTextAtomic(kept, journalLine("keptkept", 3), { spendCost: 3 });
			await store.storage.writeTextAtomic(lost, journalLine("lostlost", 1.5), { spendCost: 1.5 });
			// The copy of this journal fails. A mark written to disk would be invisible here: this store's listing
			// reads its own keys, so only a mark written through it is something the status line can see.
			const target = path.join(store.dir, "dst", "Lost.jsonl");
			const write = store.storage.writeLinesAtomic!.bind(store.storage);
			const spy = spyOn(store.storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				if (file === target) throw Object.assign(new Error("EIO: injected write failure"), { code: "EIO" });
				await write(file, lines, options);
			});
			try {
				await copyArtifactsUnderLease(store.storage, sourceSession, destSession);
			} finally {
				spy.mockRestore();
			}

			// The tracker's own listing names both journals of the destination tree, and the one the copy lost
			// reads as unknown, so nothing holds that tree exactly.
			const listed = await listTreeJournals(store.storage, destSession);
			expect(listed.map(file => path.basename(file)).sort()).toEqual(["Kept.jsonl", "Lost.jsonl"]);
			const read = await store.storage.readSpend!(listed);
			expect(read.get(path.join(store.dir, "dst", "Kept.jsonl"))).toBe(3);
			expect(read.get(target)).toBeUndefined();
			// And nothing was written to disk for it. A store that keeps its journals as rows has no artifacts
			// directory there, so a mark made with `fs` would be a file no reader of this store ever lists and
			// nothing ever removes — invisible where it is needed and accumulating where it is not.
			expect(fs.existsSync(path.join(store.dir, "dst"))).toBe(false);
		},
		TIMEOUT,
	);

	it(
		"leaves an empty journal for one a fork's copy lost, so the tree reads incomplete at any path and later",
		async () => {
			using temp = TempDir.createSync("@omp-spend-lost-");
			const storage = new FileSessionStorage();
			const sourceSession = path.join(temp.path(), "src.jsonl");
			const destSession = path.join(temp.path(), "dst.jsonl");
			await publishJournal(storage, sourceSession, "rootaaaa", 0.5);
			await publishJournal(storage, destSession, "rootbbbb", 0.5);
			const from = path.join(temp.path(), "src");
			await publishJournal(storage, path.join(from, "Kept.jsonl"), "srckeptt", 3);
			await publishJournal(storage, path.join(from, "Lost.jsonl"), "srclostt", 1.5);
			const lost = path.join(temp.path(), "dst", "Lost.jsonl");
			// No copier can read the source, so none can write the destination: on file storage the transcript copy
			// runs after the journal copy and recovers what that one could not write, so a loss needs both to fail,
			// and they read through different APIs. Taking the mode away stops every reader of it. The mark's own
			// walk lists the directory rather than the file, which is why it can still name what is missing.
			const source = path.join(from, "Lost.jsonl");
			const mode = fs.statSync(source).mode;
			fs.chmodSync(source, 0);
			try {
				await copyArtifactsUnderLease(storage, sourceSession, destSession);
			} finally {
				fs.chmodSync(source, mode);
			}

			// The journal that copied is published for; the one that did not is there and empty, with no sidecar.
			expect(fs.existsSync(lost)).toBe(true);
			expect(fs.statSync(lost).size).toBe(0);
			expect(fs.existsSync(spendSidecarPath(lost))).toBe(false);
			expect(await spendByJournal(storage, path.join(temp.path(), "dst"))).toEqual({
				"Kept.jsonl": { read: 3, ownBytes: 3 },
				"Lost.jsonl": { read: "unknown", ownBytes: 0 },
			});
			// The mark is in the tree, so a listing of it names the empty journal and a reader holds it exactly
			// never: nothing of this depends on the process that made it or on the path the session had.
			const listed = await listTreeJournals(storage, destSession);
			expect(listed.map(file => path.basename(file)).sort()).toEqual(["Kept.jsonl", "Lost.jsonl"]);
			expect(await storage.readSpend!(listed)).toEqual(
				new Map([
					[path.join(temp.path(), "dst", "Kept.jsonl"), 3],
					[lost, undefined],
				]),
			);
			// And it travels: the next copy of this tree carries the empty journal, where a mark kept in this
			// process would be keyed to the path the session has just left.
			const movedSession = path.join(temp.path(), "moved.jsonl");
			await publishJournal(storage, movedSession, "rootmmmm", 0.5);
			await copyArtifactsUnderLease(storage, destSession, movedSession);
			const moved = path.join(temp.path(), "moved", "Lost.jsonl");
			expect(fs.existsSync(moved)).toBe(true);
			expect(await spendOf(storage, moved)).toBe("unknown");
		},
		TIMEOUT,
	);

	it(
		"marks a journal no copier could write, and leaves one the second copier recovered as its own copy",
		async () => {
			// The tree copy throws before it reaches any journal. On file storage the transcript copy runs after it
			// and copies the journals itself, so a mark made at the throw would put a placeholder where that copy
			// was about to put the journal, and it never replaces a file already there: the mark would cause the
			// very loss it reports. Here it cannot write one journal and copies the other. Each journal is the lost
			// one once: the transcript copy takes them in the order the directory lists them, which is the
			// filesystem's (ext4 lists by name hash), and a copy that stopped at the lost journal kept the other
			// only where the directory listed the lost one last.
			for (const [lost, kept, keptCost] of [
				["Two.jsonl", "One.jsonl", 3],
				["One.jsonl", "Two.jsonl", 1.5],
			] as Array<[lost: string, kept: string, keptCost: number]>) {
				using temp = TempDir.createSync("@omp-spend-cpthrew-");
				const storage = new FileSessionStorage();
				const sourceSession = path.join(temp.path(), "src.jsonl");
				const destSession = path.join(temp.path(), "dst.jsonl");
				await publishJournal(storage, sourceSession, "rootaaaa", 0.5);
				await publishJournal(storage, destSession, "rootbbbb", 0.5);
				const from = path.join(temp.path(), "src");
				await publishJournal(storage, path.join(from, "One.jsonl"), "srconeee", 3);
				await publishJournal(storage, path.join(from, "Two.jsonl"), "srctwooo", 1.5);
				const lostTarget = path.join(temp.path(), "dst", lost);
				const realCp = fs.promises.cp;
				const cp = spyOn(fs.promises, "cp").mockImplementation((async () => {
					throw Object.assign(new Error("EIO: injected copy failure"), { code: "EIO" });
				}) as typeof realCp);
				const write = storage.writeLinesAtomic.bind(storage);
				const writeSpy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
					if (file === lostTarget) {
						throw Object.assign(new Error("ENOSPC: injected create failure"), { code: "ENOSPC" });
					}
					await write(file, lines, options);
				});
				try {
					await copyArtifactsUnderLease(storage, sourceSession, destSession);
				} finally {
					cp.mockRestore();
					writeSpy.mockRestore();
				}
				// Per journal: the one the second copier recovered is a real copy with its own bytes; the one no
				// copier wrote is an empty journal that reads unknown, named by walking the source itself.
				const byJournal = await spendByJournal(storage, path.join(temp.path(), "dst"));
				expect({ lost, keptOwnBytes: byJournal[kept]?.ownBytes }).toEqual({ lost, keptOwnBytes: keptCost });
				expect(["unknown", keptCost]).toContain(byJournal[kept]?.read);
				expect(byJournal[lost]).toEqual({ read: "unknown", ownBytes: 0 });
			}
		},
		TIMEOUT,
	);

	it(
		"publishes the spend of a prefix a compaction resume holds, from what the record recorded",
		async () => {
			using dir = TempDir.createSync("@omp-spend-precut-");
			const storage = new FileSessionStorage();
			const manager = SessionManager.create("/project", dir.path(), storage, { suppressBreadcrumb: true });
			cleanup.push(() => manager.close().catch(() => undefined));
			manager.appendModelChange("anthropic/claude-sonnet-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			// Half a cent of this session's own spend, and a completed child result of $7.31 whose usage the direct
			// total never counts: deriving the prefix by backing the rest out of the total leaves the residue.
			manager.appendMessage(reply("stored", 0.005));
			manager.appendMessage(taskResult(1, 7.31));
			await manager.flush();
			const stored = oracleSpend(fs.readFileSync(file, "utf8"));
			expect(stored).toBe(0.005);
			expect(await spendOf(storage, file)).toBe(stored);
			// And a child result large enough to swallow the prefix whole leaves it intact.
			manager.appendMessage(taskResult(2, 2 ** 53));
			await manager.flush();
			expect(oracleSpend(fs.readFileSync(file, "utf8"))).toBe(0.005);
			expect(await spendOf(storage, file)).toBe(0.005);
		},
		TIMEOUT,
	);

	it(
		"keeps a cross-device move's source when a journal of it could not be copied, and publishes for the rest",
		async () => {
			using temp = TempDir.createSync("@omp-spend-move-");
			const storage = new FileSessionStorage();
			const from = path.join(temp.path(), "from");
			const to = path.join(temp.path(), "to");
			await publishJournal(storage, path.join(from, "Good.jsonl"), "movgoood", 3);
			await publishJournal(storage, path.join(from, "Bad.jsonl"), "movbaddd", 1.5);
			// A move owns its destination, so `replace` overwrites: the destination's own earlier copy is replaced
			// by the source's bytes and takes the source's summary. No other row drives this leg.
			await publishJournal(storage, path.join(to, "Good.jsonl"), "oldgoood", 0.125);
			const bad = path.join(from, "Bad.jsonl");
			const realOpen = fs.openSync;
			const open = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof realOpen>) => {
				if (String(args[0]) === path.join(to, "Bad.jsonl")) {
					throw Object.assign(new Error("ENOSPC: injected create failure"), { code: "ENOSPC" });
				}
				return realOpen(...args);
			}) as typeof realOpen);
			let failed: string[];
			try {
				({ failed } = await copyTreeJournals(from, to, { replace: true }));
			} finally {
				open.mockRestore();
			}
			// The failure is reported rather than swallowed: a caller that deletes its source needs to know.
			expect(failed.map(entry => entry.slice(0, entry.indexOf(": ")))).toEqual([bad]);
			// And what did copy is published for, each from its own bytes.
			expect(await spendByJournal(storage, to)).toEqual({ "Good.jsonl": { read: 3, ownBytes: 3 } });
			expect(fs.existsSync(bad)).toBe(true);
		},
		TIMEOUT,
	);

	it(
		"keeps each journal's summary when a legacy session directory is merged into its canonical one",
		async () => {
			using temp = TempDir.createSync("@omp-spend-migrate-");
			const storage = new FileSessionStorage();
			// A cwd under $HOME, whose canonical directory name is the relative form and whose legacy name is the
			// absolute one: the two differ, so the migration merges the legacy directory into the canonical one.
			const cwd = path.join(os.homedir(), `omp-spend-migrate-${Bun.randomUUIDv7()}`);
			fs.mkdirSync(cwd, { recursive: true });
			cleanup.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
			const root = path.join(temp.path(), "sessions");
			const legacy = path.join(
				root,
				`--${path
					.resolve(cwd)
					.replace(/^[/\\]/, "")
					.replace(/[/\\:]/g, "-")}--`,
			);
			const canonical = computeDefaultSessionDir(cwd, storage, root);
			expect(canonical).not.toBe(legacy);
			await publishJournal(storage, path.join(legacy, "moved.jsonl"), "movedaaa", 0.25);
			await publishJournal(storage, path.join(legacy, "moved", "Worker.jsonl"), "nestedaa", 3);
			await publishJournal(storage, path.join(canonical, "staying.jsonl"), "stayaaaa", 0.5);

			// The legacy-name migration runs on every call (only the $HOME sweep is once per root), so this one merges.
			const again = computeDefaultSessionDir(cwd, storage, root);
			expect(again).toBe(canonical);

			// Every journal reads its own total at its new path: a rename moves the change time the summary binds, so
			// the directly renamed one is rebound. Per journal, because one kept summary cannot stand for another's.
			expect({
				moved: await spendOf(storage, path.join(canonical, "moved.jsonl")),
				nested: await spendOf(storage, path.join(canonical, "moved", "Worker.jsonl")),
				staying: await spendOf(storage, path.join(canonical, "staying.jsonl")),
			}).toEqual({ moved: 0.25, nested: 3, staying: 0.5 });
			expect(fs.existsSync(legacy)).toBe(false);
		},
		TIMEOUT,
	);
});
