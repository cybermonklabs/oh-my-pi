/**
 * A store that keeps a session's title beside its bytes lays the title's 256-byte slot over their head for display.
 * A stored head that holds no slot of that size keeps its session header in those bytes, so a lookup, the newest
 * non-empty pick, a continuation search and an open all read the stored bytes, judge the stored header by the rule
 * the id rows use, and show the title as the session's title. Opening the file a lookup found opens the session its
 * stored header names, whatever header the display bytes show, and the stored bytes stay as they were. File storage
 * keeps the title in its bytes and reads the same. SQLite always; PostgreSQL (with an en_US.UTF-8 and a C database),
 * MySQL and Redis when `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_POSTGRES_C_URL`, `OMP_TEST_SQL_MYSQL_URL` and
 * `OMP_TEST_REDIS_URL` name throwaway ones.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SESSION_TITLE_SLOT_BYTES, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	findMostRecentNonEmptySession,
	findRecentSessionContinuation,
	findSessionContinuation,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	loadEntriesFromFileStream,
	loadSessionFile,
	readSessionHeaderId,
	sessionContentDigest,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	FileSessionStorage,
	type SessionStorage,
	storedSessionId,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, STILL } from "./sql-session-lease-fixture";

const X = "06a6fb00-6666-7000-8000-000000000006";
const Y = "07b7fc00-7777-7000-8000-000000000007";
const P = "08c8fd00-8888-7000-8000-000000000008";

const STORES = [
	["file", "file"],
	["sqlite", "sqlite"],
	["postgres", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["postgres C", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
	["mysql", process.env.OMP_TEST_SQL_MYSQL_URL],
	["redis", process.env.OMP_TEST_REDIS_URL],
] as const;

/** A title line of `pad` padding: 787 bytes with 700, no title slot of the store's 256 bytes either way. */
function titleLine(pad: number): string {
	const line = { type: "title", v: 1, title: "shown", updatedAt: "2026-12-06T00:00:01.000Z", pad: "x".repeat(pad) };
	return `${JSON.stringify(line)}\n`;
}

function header(id: string, cwd: string, extra: object = {}): string {
	const line = { type: "session", version: 3, id, cwd, timestamp: "2026-12-06T00:00:00.000Z", ...extra };
	return `${JSON.stringify(line)}\n`;
}

function turn(n: number): string {
	const entry = {
		type: "message",
		id: `u${n}`,
		parentId: n === 1 ? null : `u${n - 1}`,
		timestamp: `2026-12-06T00:00:0${n}.000Z`,
		message: { role: "user", content: `turn${n}`, timestamp: n },
	};
	return `${JSON.stringify(entry)}\n`;
}

/** The texts of the user turns among `entries`. */
function prompts(entries: readonly SessionEntry[]): unknown[] {
	const texts: unknown[] = [];
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "user") texts.push(entry.message.content);
	}
	return texts;
}

/**
 * A store of `kind`, the stored bytes of a path as its backend holds them, and a session directory of its own.
 * `seed` stores a session for a case to open: on a store that claims sessions, which writes no id-less session it
 * holds no claim on, a writer that claims nothing (another process, an older build) stores it first.
 */
async function openStore(
	scope: AsyncDisposableStack,
	kind: (typeof STORES)[number][0],
	url: string,
	claims = false,
): Promise<{
	storage: SessionStorage;
	stored(file: string): Promise<string | undefined>;
	seed(file: string, content: string): Promise<void>;
	cwd: string;
	dir: string;
}> {
	const tmp = scope.adopt(TempDir.createSync("@omp-stored-header-open-"), dir => dir.remove());
	useAgentDir(scope, tmp.join("agent"));
	let storage: SessionStorage;
	let stored: (file: string) => Promise<string | undefined>;
	let seed = async (file: string, content: string): Promise<void> => {
		await storage.writeText(file, content);
	};
	if (kind === "file") {
		storage = new FileSessionStorage();
		stored = async file => Bun.file(file).text();
	} else if (kind === "redis") {
		const client = new RedisClient(url);
		const prefix = `omp-test:stored-header-open:${crypto.randomUUID()}:`;
		scope.defer(async () => {
			try {
				const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await client.send("DEL", keys);
			} finally {
				client.close();
			}
		});
		await RedisSessionStorage.enablePathIndex({ client, prefix });
		storage = await RedisSessionStorage.create({ client, prefix });
		stored = async file => (await client.get(`${prefix}file:${file}`)) ?? undefined;
	} else {
		const db = scope.use(await openLeaseDb(kind === "postgres C" ? "postgres" : kind, url));
		const sql = await db.open(claims ? { claims: true, lease: STILL } : { claims: false });
		storage = sql;
		stored = async file => (await db.row(file))?.content;
		if (claims) {
			const seeder = await db.open({ claims: false });
			seed = async (file, content) => {
				await seeder.writeText(file, content);
				await seeder.drain();
				await sql.refresh({ paths: [file] });
			};
		}
	}
	const cwd = tmp.join("role");
	fs.mkdirSync(cwd, { recursive: true });
	const dir = computeDefaultSessionDir(cwd, storage);
	storage.ensureDirSync(dir);
	return { storage, stored, seed, cwd, dir };
}

for (const [kind, url] of STORES) {
	for (const [shape, pad] of [
		["a 787-byte", 700],
		["a short", 0],
	] as const) {
		// If this regresses, `--resume <id>` misses a session whose stored header and id row name the id behind a
		// title line of another size than the slot, or opens it as no session, or as another one.
		it.skipIf(!url)(
			`opens the session the stored header names behind ${shape} title line, as that session, on ${kind}`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const { storage, stored, cwd, dir } = await openStore(scope, kind, url ?? "");
				const file = path.join(dir, `2026-12-06T00-00-00-000Z_${X}.jsonl`);
				const text = titleLine(pad) + header(X, cwd) + turn(1) + turn(2);
				await storage.writeText(file, text);
				await storage.drain();
				const found = await resolveResumableSession(X, cwd, undefined, storage, { exactId: true });
				const manager = await SessionManager.open(found?.session.path ?? file, dir, storage, {
					suppressBreadcrumb: true,
				});
				let opened: Record<string, unknown>;
				try {
					opened = {
						found: found?.session.path,
						title: found?.session.title,
						id: manager.getSessionId(),
						header: manager.getHeader()?.id,
						name: manager.getSessionName(),
						prompts: prompts(manager.getEntries()),
						claimedAs: await readSessionHeaderId(file, storage),
						rowId: storedSessionId(text),
						unchanged: (await stored(file)) === text,
					};
				} finally {
					await manager.close();
				}
				expect(opened).toEqual({
					found: file,
					title: "shown",
					id: X,
					header: X,
					name: "shown",
					prompts: ["turn1", "turn2"],
					claimedAs: X,
					rowId: X,
					unchanged: true,
				});
			},
			60_000,
		);
	}

	for (const key of kind === "file" ? ["absolute"] : ["absolute", "relative"]) {
		// The display slot can cover the whole stored transcript. Opening must retain both its real byte size
		// and its exact indexed key, so the first user turn appends there instead of conflicting or moving away.
		it.skipIf(!url)(
			`appends the first turn to a stored header shorter than the display slot without changing its ${key} key, on ${kind}`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const { storage, stored, dir } = await openStore(scope, kind, url ?? "");
				const absoluteFile = path.join(dir, "current.jsonl");
				const file = key === "relative" ? path.relative(process.cwd(), absoluteFile) : absoluteFile;
				const text = titleLine(0) + header(X, "/");
				const bytes = Buffer.byteLength(text);
				expect(bytes).toBeLessThan(SESSION_TITLE_SLOT_BYTES);
				await storage.writeText(file, text);
				await storage.drain();

				const loaded = await loadSessionFile(file, storage, { digest: true });
				expect(loaded.sourceSize).toBe(bytes);
				expect(loaded.sourceDigest).toBe(await sessionContentDigest(file, storage));
				expect((await loadEntriesFromFileStream(file, { storage })).sourceSize).toBe(bytes);
				expect((await storage.readStoredSize?.(file)) ?? storage.statSync(file).size).toBe(bytes);
				const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
				try {
					expect(manager.getSessionId()).toBe(X);
					expect(manager.getSessionName()).toBe("shown");
					manager.appendMessage({ role: "user", content: "first appended turn", timestamp: 1 });
					await manager.flush();
					expect(manager.getSessionFile()).toBe(file);
				} finally {
					await manager.close();
				}
				expect((await stored(file))?.startsWith(text)).toBe(true);
				const reopened = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
				try {
					expect(reopened.getSessionId()).toBe(X);
					expect(reopened.getSessionFile()).toBe(file);
					expect(prompts(reopened.getEntries())).toEqual(["first appended turn"]);
				} finally {
					await reopened.close();
				}
			},
			60_000,
		);
	}

	// If this regresses, the title slot laid over a stored header Y that ends at byte 255 shows a later header X:
	// `--resume X` opens the file named for X as X, or `--resume Y` finds Y by its id row and opens X, though the
	// stored bytes and the id row name Y. File storage keeps no title beside its bytes and no id table.
	it.skipIf(!url || kind === "file")(
		`opens stored header Y as Y and never as the header X its display bytes show, on ${kind}`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { storage, stored, cwd, dir } = await openStore(scope, kind, url ?? "");
			const title = `${JSON.stringify({ type: "title", v: 1, title: "t", updatedAt: "now", pad: "" })}\n`;
			const first = `${JSON.stringify({ type: "session", version: 3, id: Y, pad: "" })}\n`;
			const pad = "p".repeat(256 - Buffer.byteLength(title + first));
			const padded = `${JSON.stringify({ type: "session", version: 3, id: Y, pad })}\n`;
			const text = title + padded + header(X, cwd) + turn(1);
			expect(Buffer.byteLength(title + padded)).toBe(256);
			const file = path.join(dir, `2026-12-06T00-00-00-000Z_${X}.jsonl`);
			await storage.writeText(file, text);
			await storage.drain();
			const byX = await resolveResumableSession(X, cwd, undefined, storage, { exactId: true });
			const byY = await resolveResumableSession(Y, cwd, undefined, storage, { exactId: true });
			const manager = await SessionManager.open(byY?.session.path ?? file, dir, storage, {
				suppressBreadcrumb: true,
				initialCwd: cwd,
			});
			let opened: Record<string, unknown>;
			try {
				opened = {
					byX: byX?.session.id,
					byY: byY && { path: byY.session.path, id: byY.session.id },
					id: manager.getSessionId(),
					header: manager.getHeader()?.id,
					prompts: prompts(manager.getEntries()),
					claimedAs: await readSessionHeaderId(file, storage),
					rowId: storedSessionId(text),
					unchanged: (await stored(file)) === text,
				};
			} finally {
				await manager.close();
			}
			expect(opened).toEqual({
				byX: undefined,
				byY: { path: file, id: Y },
				id: Y,
				header: Y,
				prompts: ["turn1"],
				claimedAs: Y,
				rowId: Y,
				unchanged: true,
			});
		},
		60_000,
	);

	// If this regresses, `--continue` and RPC `open_session` pass over the newest session, or `--resume` stays on a
	// session whose conversation went on in a later copy, when that file's title line is not the slot's size.
	it.skipIf(!url)(
		`picks the newest session and follows a continuation by the stored header behind a 787-byte title line, on ${kind}`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { storage, stored, cwd, dir } = await openStore(scope, kind, url ?? "");
			const parent = path.join(dir, `2026-12-06T00-00-00-000Z_${P}.jsonl`);
			const copy = path.join(dir, `2026-12-06T00-00-01-000Z_${X}.jsonl`);
			const parentText = header(P, cwd) + turn(1);
			const copyText =
				titleLine(700) +
				header(X, cwd, { timestamp: "2026-12-06T00:00:01.000Z", continuationOf: P }) +
				turn(1) +
				turn(2);
			await storage.writeText(parent, parentText);
			await storage.writeText(copy, copyText);
			await storage.drain();
			const picked = {
				newest: await findMostRecentNonEmptySession(dir, storage),
				continuation: (await findSessionContinuation(parent, storage))?.session.path,
				recent: (await findRecentSessionContinuation(parent, storage))?.session.path,
				unchanged: (await stored(parent)) === parentText && (await stored(copy)) === copyText,
			};
			expect(picked).toEqual({ newest: copy, continuation: copy, recent: copy, unchanged: true });
		},
		60_000,
	);

	// If this regresses, a stopped work pool's discard append (`appendCustomEntriesToFile`, passed the relative key
	// from `getLeftSessions`) resolves that key against cwd, misses the indexed entry with ENOENT, and drops the record.
	it.skipIf(!url || kind === "file")(
		`appends custom entries to a session opened by a relative key and reads them back, on ${kind}`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { storage, stored, seed, cwd, dir } = await openStore(scope, kind, url ?? "", true);
			const file = path.relative(process.cwd(), path.join(dir, "left.jsonl"));
			expect(file).not.toBe(path.resolve(file));
			const other = path.join(dir, "next.jsonl");
			await seed(file, header(X, cwd) + turn(1));
			await seed(other, header(Y, cwd) + turn(1));
			await storage.drain();

			const records = [
				{ customType: "task-launch-discarded", data: { agentId: "worker-1" } },
				{ customType: "task-launch-discarded", data: { agentId: "worker-2" } },
			];
			const live = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
			try {
				expect(live.getSessionFile()).toBe(file);
				const mark = live.getLeftSessionsMark();
				await live.setSessionFile(other);
				const [left] = live.getLeftSessions(mark);
				expect(left).toEqual({ id: X, file });
				if (!left) throw new Error("Expected left session");
				const pending = live.appendCustomEntriesToSession(left.id, left.file, records, { holding: ["u1"] });
				const outcome = await pending.then(
					result => result,
					(err: unknown) => `rejected: ${String(err)}`,
				);
				expect(outcome).toBe("appended");
			} finally {
				await live.close();
			}
			await storage.drain();

			expect(await stored(path.resolve(file))).toBeUndefined();
			const reopened = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
			try {
				expect(reopened.getSessionId()).toBe(X);
				expect(reopened.getSessionFile()).toBe(file);
				const custom = reopened.getEntries().slice(-2);
				expect(
					custom.map(entry =>
						entry.type === "custom"
							? { customType: entry.customType, data: entry.data, parentId: entry.parentId }
							: entry.type,
					),
				).toEqual([
					{ customType: "task-launch-discarded", data: { agentId: "worker-1" }, parentId: "u1" },
					{ customType: "task-launch-discarded", data: { agentId: "worker-2" }, parentId: custom[0]?.id },
				]);
			} finally {
				await reopened.close();
			}
		},
		60_000,
	);
}
