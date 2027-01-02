/**
 * The listings that used to read every session read by key: `--continue` and RPC `open_session` load
 * the directory once and read sessions newest first until the first that is not empty; a continuation
 * search reads the heads of the later files together and only the continuing file in full; the ACP
 * lists read the store's paths and times once and the
 * modification-time groups needed for a page (`_omp/projects/list`: in each project directory one header, plus one for
 * each newer non-empty file that is no session); and the archive's lists of every project read every path once in a
 * process, then only what changed. Each gives the answer a full listing gives, except the
 * directory-level count, activity, and title rules a test below names. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	findMostRecentSessionWithContinuation,
	findSessionContinuation,
	isEmptySession,
	listAllSessions,
	listProjectsByCwd,
	listRecentProjects,
	listRecentSessions,
	listSessionPage,
	listSessions,
	sessionFilesForIdPrefix,
	type SessionInfo,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { mapWithConcurrencyLimit } from "@oh-my-pi/pi-coding-agent/task/parallel";
import { SQL } from "bun";
import { Longest, recordClient } from "../helpers/longest-value";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";
import { recordingClient, type SentStatement } from "./sql-statement-recorder";

const ROOT = "/sessions";
const DIR = `${ROOT}/--role--`;
const BASE_MS = Date.parse("2026-12-05T00:00:00.000Z");

/** The `n`th test session id, canonical. */
function sessionId(n: number, family = "a"): string {
	return `01a1f600-0000-7000-8000-${family}${n.toString().padStart(11, "0")}`;
}

/** The generated name of the session `id` created `seconds` after the fixture's base time, in `dir`. */
function sessionPath(dir: string, seconds: number, id: string): string {
	return `${dir}/${new Date(BASE_MS + seconds * 1000).toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`;
}

/** A transcript: its header, then `turns` (entry id, text, seconds after the base time). */
function sessionText(
	id: string,
	seconds: number,
	options: { cwd?: string; title?: string; continuationOf?: string; turns?: Array<[string, string, number]> } = {},
): string {
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp: new Date(BASE_MS + seconds * 1000).toISOString(),
		cwd: options.cwd ?? "/work/role",
		...(options.title ? { title: options.title } : {}),
		...(options.continuationOf ? { continuationOf: options.continuationOf } : {}),
	};
	const lines = [JSON.stringify(header)];
	let parentId: string | null = null;
	for (const [entryId, text, at] of options.turns ?? []) {
		const timestamp = new Date(BASE_MS + at * 1000).toISOString();
		lines.push(
			JSON.stringify({
				type: "message",
				id: entryId,
				parentId,
				timestamp,
				message: { role: "user", content: text },
			}),
		);
		parentId = entryId;
	}
	return `${lines.join("\n")}\n`;
}

/** What a test counts of the statements a store sent. */
interface Reads {
	/** Loads of one directory with everything under it. */
	dirLoads: number;
	/** Loads of every path the store holds. */
	wholeLoads: number;
	/** Reads of the id table. */
	idReads: number;
	/** Statements that read the heads of many files at once. */
	headReads: number;
	/** Statements that read a session's bytes (a listing's windows, a chunked read's start, a whole read, a window). */
	sessionReads: number;
	/** The sessions those statements read, each once. */
	sessionPaths: Set<string>;
	/** Those statements by the directory of the session each read. */
	sessionReadsByDir: Map<string, number>;
}

function reads(sent: readonly SentStatement[]): Reads {
	const counted: Reads = {
		dirLoads: 0,
		wholeLoads: 0,
		idReads: 0,
		headReads: 0,
		sessionReads: 0,
		sessionPaths: new Set(),
		sessionReadsByDir: new Map(),
	};
	for (const { sql, values } of sent) {
		if (/^SELECT path, mtime_ms, byte_len FROM \S+$/.test(sql)) counted.wholeLoads++;
		else if (/^SELECT path, mtime_ms, byte_len FROM \S+ WHERE /.test(sql) && !sql.includes(" WHERE path IN ("))
			counted.dirLoads++;
		else if (sql.startsWith("SELECT f.path AS path, ")) counted.idReads++;
		else if (sql.startsWith("SELECT 0 AS kind, path, 0 AS start_offset, ")) counted.headReads++;
		else if (
			/^SELECT 0 AS kind, 0 AS start_offset, (CASE|content|byte_len)[ ,]/.test(sql) ||
			sql.startsWith("SELECT byte_len, ")
		) {
			counted.sessionReads++;
			const file = values.find((value): value is string => typeof value === "string" && value.startsWith("/"));
			if (file) {
				counted.sessionPaths.add(file);
				const dir = path.dirname(file);
				counted.sessionReadsByDir.set(dir, (counted.sessionReadsByDir.get(dir) ?? 0) + 1);
			}
		}
	}
	return counted;
}

/** A store of `db` whose statements go into a fresh list once it opened, with that list. */
async function counted(db: LeaseDb): Promise<{ store: SqlSessionStorage; sent: SentStatement[] }> {
	const sent: SentStatement[] = [];
	let recording = false;
	const store = await db.open({
		claims: false,
		load: false,
		wrap: client => recordingClient(client, sent, { recording: () => recording }),
	});
	recording = true;
	return { store, sent };
}

/** The fields of a session the ACP lists report, as `#toSessionInfo` takes them. */
function listed(session: SessionInfo) {
	return {
		id: session.id,
		path: session.path,
		cwd: session.cwd,
		title: session.title,
		modified: session.modified.getTime(),
		messageCount: session.messageCount,
		size: session.size,
	};
}

/** `_omp/projects/list` as the base computes it from a full listing (`acp-agent.ts` before this change). */
function baseProjects(sessions: SessionInfo[]) {
	const buckets = new Map<string, { cwd: string; sessionCount: number; lastActivityAt: number; lastTitle: string }>();
	for (const s of sessions) {
		if (!s.cwd) continue;
		const ts = s.modified.getTime();
		const existing = buckets.get(s.cwd);
		if (existing) {
			existing.sessionCount += 1;
			if (ts > existing.lastActivityAt) {
				existing.lastActivityAt = ts;
				existing.lastTitle = s.title ?? "";
			}
		} else {
			buckets.set(s.cwd, { cwd: s.cwd, sessionCount: 1, lastActivityAt: ts, lastTitle: s.title ?? "" });
		}
	}
	return {
		projects: Array.from(buckets.values()).sort((a, b) => b.lastActivityAt - a.lastActivityAt),
		totalSessions: sessions.length,
	};
}

/** 500 sessions in 20 project directories, with distinct stored modification times; some titled. */
async function seedProjects(db: LeaseDb): Promise<SqlSessionStorage> {
	const writer = await db.open({ claims: false });
	await mapWithConcurrencyLimit(
		Array.from({ length: 500 }, (_, n) => n),
		8,
		async n => {
			const project = n % 20;
			const id = sessionId(n, "b");
			await writer.writeText(
				sessionPath(`${ROOT}/--p${project.toString().padStart(2, "0")}--`, n, id),
				sessionText(id, n, {
					cwd: `/work/p${project}`,
					title: n % 7 === 0 ? `title ${n}` : undefined,
					turns: [["m1", `prompt ${n}`, n]],
				}),
			);
		},
	);
	await writer.drain();
	return writer;
}

describe("keyed reads of the session listings", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`a recent selection never follows the cached header of an equal-size same-time rewrite, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const first = await db.open({ claims: false });
				const second = await db.open({ claims: false });
				const reader = await db.open({ claims: false });
				const root = sessionPath(DIR, 0, sessionId(0));
				const child = sessionPath(DIR, 1, sessionId(1));
				await first.writeText(
					child,
					sessionText(sessionId(1), 1, {
						continuationOf: sessionId(0),
						turns: [
							["m1", "question", 0],
							["m2", "answer", 10],
						],
					}),
				);
				const original = sessionText(sessionId(0), 0, { turns: [["m1", "question", 0]] });
				const replacement = sessionText(sessionId(2), 0, { turns: [["m1", "question", 0]] });
				const now = Date.now;
				try {
					Date.now = () => now() + 10_000;
					await first.writeText(root, original);
				} finally {
					Date.now = now;
				}
				await listSessions(DIR, reader);
				const before = reader.statSync(root);
				try {
					Date.now = () => before.mtimeMs;
					await second.writeText(root, replacement);
				} finally {
					Date.now = now;
				}
				const selected = await findMostRecentSessionWithContinuation(DIR, reader);
				expect(reader.statSync(root).size).toBe(before.size);
				expect(reader.statSync(root).mtimeMs).toBe(before.mtimeMs);
				expect(selected?.path).toBe(root);
				expect(selected?.continuation).toBeUndefined();
				expect(await findSessionContinuation(root, reader)).toBeUndefined();
			},
		);

		it.skipIf(!url)(
			`--continue and open_session read the directory once and sessions only until the first that is not empty, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				// 28 sessions with a turn, then the 2 newest with none.
				for (let n = 0; n < 30; n++) {
					const id = sessionId(n);
					await writer.writeText(
						sessionPath(DIR, n, id),
						sessionText(id, n, { turns: n < 28 ? [["m1", `prompt ${n}`, n]] : [] }),
					);
				}
				await writer.drain();
				const base = (await listSessions(DIR, writer)).find(session => !isEmptySession(session))?.path;

				const { store, sent } = await counted(db);
				const selected = await findMostRecentSessionWithContinuation(DIR, store);
				const recent = selected?.path ?? null;
				const continuation = selected?.continuation;

				expect(recent).toBe(sessionPath(DIR, 27, sessionId(27)));
				expect(recent).toBe(base ?? null);
				expect(continuation).toBeUndefined();
				const counts = reads(sent);
				expect({
					...counts,
					sessionPaths: [...counts.sessionPaths].sort(),
					sessionReadsByDir: Object.fromEntries(counts.sessionReadsByDir),
				}).toEqual({
					dirLoads: 1,
					wholeLoads: 0,
					// One id-table read, for the selected session's copies elsewhere (`newestSessionCopy`).
					idReads: 1,
					headReads: 0,
					sessionReads: 3,
					sessionPaths: [27, 28, 29].map(n => sessionPath(DIR, n, sessionId(n))).sort(),
					sessionReadsByDir: { [DIR]: 3 },
				});
			},
		);

		it.skipIf(!url)(
			`a continuation search reads the heads of 40 later files in one statement and only the continuing file in full, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const rootId = sessionId(0);
				const root = sessionPath(DIR, 0, rootId);
				await writer.writeText(root, sessionText(rootId, 0, { turns: [["m1", "the question", 0]] }));
				const continuing = sessionPath(DIR, 20, sessionId(20));
				for (let n = 1; n <= 40; n++) {
					const id = sessionId(n);
					await writer.writeText(
						sessionPath(DIR, n, id),
						n === 20
							? sessionText(id, n, {
									continuationOf: rootId,
									turns: [
										["m1", "the question", 0],
										["m2", "the follow-up", 500],
									],
								})
							: sessionText(id, n, { turns: [["x1", `prompt ${n}`, n]] }),
					);
				}
				await writer.drain();

				const { store, sent } = await counted(db);
				const continuation = await findSessionContinuation(root, store);

				expect(continuation?.session.path).toBe(continuing);
				expect(continuation?.copies).toBe(2);
				const counts = reads(sent);
				expect(counts.headReads).toBe(1);
				expect([...counts.sessionPaths].sort()).toEqual([root, continuing].sort());
				expect(counts.wholeLoads).toBe(0);
			},
		);

		it.skipIf(!url)(
			`the ACP lists read the paths and times once and only the page's modification-time groups, with the base's answers, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await seedProjects(db);
				const all = await listAllSessions(writer, ROOT);
				expect(all.length).toBe(500);
				const pins = new Set<string>();

				// `_omp/sessions/listAll` of 10.
				const listAll = await counted(db);
				const page = await listSessionPage(listAll.store, { sessionsRoot: ROOT, limit: 10, pinnedIds: pins });
				const baseNewest = [...all].sort((l, r) => r.modified.getTime() - l.modified.getTime());
				expect(page.sessions.map(listed)).toEqual(baseNewest.slice(0, 10).map(listed));
				expect(page.files).toBe(all.length);
				expect(reads(listAll.sent)).toMatchObject({ wholeLoads: 1, dirLoads: 0, headReads: 0, sessionReads: 10 });

				// `_omp/projects/list`.
				const projects = await counted(db);
				const byCwd = await listProjectsByCwd(projects.store, pins, ROOT);
				const base = baseProjects(all);
				expect({ projects: byCwd.projects, totalSessions: byCwd.sessions }).toEqual(base);
				const projectReads = reads(projects.sent);
				expect(projectReads.wholeLoads).toBe(1);
				// One header read in each of the 20 project directories, whose newest file is a session.
				expect(projectReads.sessionReads).toBe(20);
				expect(new Set(projectReads.sessionReadsByDir.values())).toEqual(new Set([1]));
				expect(projectReads.sessionReadsByDir.size).toBe(20);

				// `session/list` of one working directory, two pages, then a page from an earlier build's cursor.
				const dir = `${ROOT}/--p03--`;
				const baseDir = (await listSessions(dir, writer)).sort(
					(l, r) => r.modified.getTime() - l.modified.getTime(),
				);
				const first = await counted(db);
				const one = await listSessionPage(first.store, { sessionDir: dir, limit: 10, pinnedIds: pins });
				expect(one.sessions.map(listed)).toEqual(baseDir.slice(0, 10).map(listed));
				expect(reads(first.sent)).toMatchObject({ dirLoads: 1, wholeLoads: 0, sessionReads: 10 });
				const second = await counted(db);
				const two = await listSessionPage(second.store, {
					sessionDir: dir,
					cursor: one.next,
					limit: 10,
					pinnedIds: pins,
				});
				expect(two.sessions.map(listed)).toEqual(baseDir.slice(10, 20).map(listed));
				expect(reads(second.sent)).toMatchObject({ dirLoads: 1, wholeLoads: 0, sessionReads: 10 });
				const earlier = await listSessionPage(second.store, {
					sessionDir: dir,
					cursor: { file: 0, skip: 10 },
					limit: 10,
					pinnedIds: pins,
				});
				expect(earlier.sessions.map(listed)).toEqual(baseDir.slice(10, 20).map(listed));
			},
		);

		it.skipIf(!url)(
			`projects/list reads past a newer non-empty file that is no session and counts it, skipping empty files, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await seedProjects(db);
				// The newest file of --p00-- is not empty and holds no session; the newest of --p02-- is empty.
				await writer.writeText(`${ROOT}/--p00--/notes.jsonl`, "not a session\n");
				await writer.writeText(`${ROOT}/--p02--/empty.jsonl`, "");
				await writer.drain();
				const all = await listAllSessions(writer, ROOT);
				const base = baseProjects(all);
				const { store, sent } = await counted(db);
				const head = await listProjectsByCwd(store, new Set(), ROOT);
				const headReads = reads(sent);

				// --p00--'s project, time and title come from its newest session, after 2 header reads; notes.jsonl
				// counts toward it, and the empty file is neither read nor counted.
				expect(base.totalSessions).toBe(500);
				expect(head.sessions).toBe(501);
				expect(head.projects).toEqual(
					base.projects.map(project =>
						project.cwd === "/work/p0" ? { ...project, sessionCount: project.sessionCount + 1 } : project,
					),
				);
				expect(headReads.wholeLoads).toBe(1);
				expect(headReads.sessionPaths.has(`${ROOT}/--p02--/empty.jsonl`)).toBe(false);
				expect(headReads.sessionReadsByDir.get(`${ROOT}/--p00--`)).toBe(2);
				expect(
					[...headReads.sessionReadsByDir].filter(([dir, count]) => dir !== `${ROOT}/--p00--` && count === 1)
						.length,
				).toBe(19);
				expect(headReads.sessionReads).toBe(21);
				// `_omp/sessions/listAll`'s total counts files.
				const page = await listSessionPage(store, { sessionsRoot: ROOT, limit: 10, pinnedIds: new Set() });
				expect([page.files, all.length]).toEqual([502, 500]);
			},
		);

		it.skipIf(!url)(
			`projects/list gives each directory to the project of its newest session, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				// D1: its newest session A at time 30, and an older session whose header names cwd B at time 20;
				// D2: a session of cwd B at time 10.
				const fixture = [
					{ dir: `${ROOT}/--d1--`, n: 1, seconds: 30, cwd: "/work/a", title: "A at 30" },
					{ dir: `${ROOT}/--d1--`, n: 2, seconds: 20, cwd: "/work/b", title: "B at 20" },
					{ dir: `${ROOT}/--d2--`, n: 3, seconds: 10, cwd: "/work/b", title: "B at 10" },
				];
				for (const { dir, n, seconds, cwd, title } of fixture) {
					const id = sessionId(n, "c");
					await writer.writeText(
						sessionPath(dir, seconds, id),
						sessionText(id, seconds, { cwd, title, turns: [["m1", title, seconds]] }),
					);
				}
				await writer.drain();
				for (const { dir, n, seconds } of fixture) {
					await db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [
						BASE_MS + seconds * 1000,
						sessionPath(dir, seconds, sessionId(n, "c")),
					]);
				}
				const base = baseProjects(await listAllSessions(writer, ROOT));
				const { store, sent } = await counted(db);
				const head = await listProjectsByCwd(store, new Set(), ROOT);

				// The base groups each session by its own header's cwd.
				expect(base).toEqual({
					projects: [
						{ cwd: "/work/a", sessionCount: 1, lastActivityAt: BASE_MS + 30_000, lastTitle: "A at 30" },
						{ cwd: "/work/b", sessionCount: 2, lastActivityAt: BASE_MS + 20_000, lastTitle: "B at 20" },
					],
					totalSessions: 3,
				});
				// D1 counts 2 toward A, and project B shows D2's time and title, in the order those times give.
				expect({ projects: head.projects, totalSessions: head.sessions }).toEqual({
					projects: [
						{ cwd: "/work/a", sessionCount: 2, lastActivityAt: BASE_MS + 30_000, lastTitle: "A at 30" },
						{ cwd: "/work/b", sessionCount: 1, lastActivityAt: BASE_MS + 10_000, lastTitle: "B at 10" },
					],
					totalSessions: 3,
				});
				const headReads = reads(sent);
				expect(headReads.wholeLoads).toBe(1);
				expect(Object.fromEntries(headReads.sessionReadsByDir)).toEqual({
					[`${ROOT}/--d1--`]: 1,
					[`${ROOT}/--d2--`]: 1,
				});
			},
		);

		it.skipIf(!url)(
			`sessionFilesForIdPrefix filters to *.jsonl and keeps an unrowed local candidate beside a stale rowed alias, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const id = sessionId(42, "d");
				const otherId = "02b2e900-0000-7000-8000-d00000000043";
				const canonical = sessionPath(DIR, 42, id);
				const staleAlias = `${DIR}/./2026-12-05T00-00-42-000Z_${id}.jsonl`;
				const nonJsonl = `${DIR}/2026-12-05T00-00-42-000Z_${id}.bak`;
				const foreignBak = `${ROOT}/--elsewhere--/2026-12-05T00-00-42-000Z_${id}.bak`;
				await writer.writeText(canonical, sessionText(id, 42, { turns: [["m1", "real", 42]] }));
				await writer.writeText(staleAlias, sessionText(otherId, 42, { turns: [["m1", "stale", 42]] }));
				await writer.writeText(nonJsonl, sessionText(id, 42, { turns: [["m1", "bak", 42]] }));
				await writer.writeText(foreignBak, sessionText(id, 42, { turns: [["m1", "foreign bak", 42]] }));
				await writer.drain();
				// Drop the canonical file's id row and point the stale alias's id row at `id`.
				await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [canonical]);
				await db.sql(`UPDATE ${db.table}_ids SET session_id = @1 WHERE path = @2`, [id, staleAlias]);

				const reader = await db.open({ claims: false, load: false });
				const candidates = await sessionFilesForIdPrefix(id.slice(0, 8), DIR, reader, ROOT);
				expect(candidates?.local).toContain(staleAlias);
				expect(candidates?.local).toContain(canonical);
				expect(candidates?.local).not.toContain(nonJsonl);
				expect(candidates?.others).not.toContain(foreignBak);
			},
		);

		it.skipIf(!url)(
			`continuation search falls back per file on a failed batched readTextHeads, and readTextHeads distinguishes empty from absent, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const rootId = sessionId(1, "e");
				const root = sessionPath(DIR, 0, rootId);
				const contId = sessionId(2, "e");
				const continuing = sessionPath(DIR, 10, contId);
				const empty = `${DIR}/empty.jsonl`;
				const absent = `${DIR}/absent.jsonl`;
				const unreadable = sessionPath(DIR, 20, sessionId(3, "e"));
				await writer.writeText(root, sessionText(rootId, 0, { turns: [["m1", "start", 0]] }));
				await writer.writeText(
					continuing,
					sessionText(contId, 10, {
						continuationOf: rootId,
						turns: [
							["m1", "start", 0],
							["m2", "continued", 500],
						],
					}),
				);
				await writer.writeText(empty, "");
				await writer.writeText(unreadable, sessionText(sessionId(3, "e"), 20));
				await writer.drain();

				const failedReads = { batch: 0, single: 0 };
				const reader = await db.open({
					claims: false,
					load: false,
					wrap: client =>
						recordingClient(client, [], {
							before: (sql, values) => {
								if (!values.includes(unreadable)) return undefined;
								if (sql.startsWith("SELECT 0 AS kind, path, ")) failedReads.batch++;
								else if (sql.startsWith("SELECT 0 AS kind, 0 AS start_offset, ")) failedReads.single++;
								else return undefined;
								throw new Error("unreadable candidate");
							},
						}),
				});
				const heads = await reader.readTextHeads([empty, absent, root], 256);
				expect(heads.get(empty)).toBe("");
				expect(heads.has(absent)).toBe(false);
				expect(heads.get(root)).toContain(rootId);

				await expect(reader.readTextHeads([continuing, unreadable], 64)).rejects.toThrow("unreadable candidate");
				const continuation = await findSessionContinuation(root, reader);
				expect(continuation?.session.path).toBe(continuing);
				expect(failedReads.batch).toBeGreaterThan(0);
				expect(failedReads.single).toBeGreaterThan(0);
			},
		);

		// If this regresses, each `archive.projects()` and `archive.sessions(project="*")` reads every path of the store
		// again, or keeps showing what another process has since changed, moved or deleted.
		it.skipIf(!url)(
			`the archive's lists of every project read every path once, then only what other processes changed, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const PROJECTS = 6;
				const EACH = 15;
				const file = (project: number, n: number) =>
					sessionPath(`${ROOT}/--p${project}--`, n, sessionId(project * EACH + n));
				const text = (project: number, n: number) =>
					sessionText(sessionId(project * EACH + n), n, { cwd: `/work/p${project}`, turns: [["m1", "hi", n]] });
				/** Write `path` with the time `hours` after the base time, as a process with any clock does. */
				const write = async (path: string, body: string, hours: number) => {
					await writer.writeText(path, body);
					await writer.drain();
					const mtimeMs = BASE_MS + hours * 3_600_000;
					await db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [mtimeMs, path]);
				};
				for (let project = 0; project < PROJECTS; project++) {
					for (let n = 0; n < EACH; n++) await write(file(project, n), text(project, n), project * EACH + n);
				}

				let indexRows = 0;
				const open = () =>
					db.open({
						claims: false,
						load: false,
						wrap: client =>
							recordClient(client, new Longest(), undefined, (_query, rows) => {
								for (const row of rows.flat() as object[]) if ("path" in row && "mtime_ms" in row) indexRows++;
							}),
					});
				const store = await open();
				const previous = defaultSessionStorage();
				/** What both lists of `storage` show, and the paths they read for it. */
				const lists = async (storage: SqlSessionStorage) => {
					setDefaultSessionStorage(storage);
					try {
						indexRows = 0;
						const sessions = await listRecentSessions({ limit: 5, sessionsRoot: ROOT });
						const projects = await listRecentProjects(10, { sessionsRoot: ROOT });
						return {
							sessions: sessions.map(session => session.path),
							projects: Object.fromEntries(projects.map(each => [each.cwd, each.sessionCount])),
							read: indexRows,
						};
					} finally {
						setDefaultSessionStorage(previous);
					}
				};

				const first = await lists(store);
				expect(first.sessions).toEqual([14, 13, 12, 11, 10].map(n => file(5, n)));
				expect(first.read).toBe(PROJECTS * EACH);
				expect(await lists(store)).toEqual({ ...first, read: 0 });
				// An ordinary read that finds nothing new leaves the next call nothing to read.
				await store.refresh();
				expect(await lists(store)).toEqual({ ...first, read: 0 });

				// A new turn, a delete, a new session, a session written by a clock that is days behind, and a move, which
				// keeps the file's size and time.
				const now = 200;
				await write(
					file(0, 3),
					`${text(0, 3)}${JSON.stringify({ type: "custom", id: "c1", parentId: "m1" })}\n`,
					now,
				);
				await writer.unlink(file(5, 14));
				await write(file(7, 1), text(7, 1), now + 1);
				await write(file(2, 30), text(2, 30), 3);
				const last = await lists(store);
				// A move stores the time its own index holds, which `write` has since changed.
				await writer.refresh({ paths: [file(4, 14)] });
				await writer.rename(file(4, 14), file(3, 20));
				await writer.drain();

				const after = await lists(store);
				expect({ sessions: after.sessions, projects: after.projects }).toEqual({
					sessions: [file(7, 1), file(0, 3), file(5, 13), file(5, 12), file(5, 11)],
					projects: {
						"/work/p0": EACH,
						"/work/p1": EACH,
						"/work/p2": EACH + 1,
						"/work/p4": EACH + 1,
						"/work/p5": EACH - 1,
						"/work/p7": 1,
					},
				});
				const whole = await lists(await open());
				expect({ ...after, read: whole.read }).toEqual(whole);
				// SQLite, in this process, tells only that another connection committed.
				if (adapter === "sqlite") expect([last.read, after.read]).toEqual([whole.read, whole.read]);
				else expect(Math.max(last.read, after.read)).toBeLessThan(10);
			},
			60_000,
		);

		// If this regresses, the list keeps a session at a path it had only between the two statements of one call. On
		// SQLite every hour counts as changed after another connection's commit, and the move below would wait for the
		// queue that the statement it lands before holds.
		it.skipIf(!url || adapter === "sqlite")(
			`an update of the whole list that a move lands in shows the session where it is once it moved back, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const files = [1, 2, 3].map(n => sessionPath(DIR, n, sessionId(n)));
				const [moved = "", changed = ""] = files;
				const away = sessionPath(`${ROOT}/--away--`, 1, sessionId(1));
				for (const [n, file] of files.entries()) await writer.writeText(file, sessionText(sessionId(n + 1), n + 1));
				await writer.drain();
				await db.sql(`UPDATE ${db.table} SET mtime_ms = @1`, [BASE_MS]);
				await writer.refresh();

				let moveNext = false;
				const store = await db.open({
					claims: false,
					load: false,
					wrap: client =>
						recordingClient(client, [], {
							recording: () => false,
							// The sums are read by then, and the rows of the hour are not.
							before: sql => {
								if (!moveNext || !sql.startsWith("SELECT path, mtime_ms, byte_len")) return undefined;
								moveNext = false;
								return writer.rename(moved, away).then(() => writer.drain());
							},
						}),
				});
				await store.refreshChanged();
				await db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [BASE_MS + 1, changed]);
				moveNext = true;
				await store.refreshChanged();
				expect({ moveNext, listed: store.listAllSync().sort() }).toEqual({
					moveNext: false,
					listed: [away, ...files.slice(1)].sort(),
				});

				await writer.rename(away, moved);
				await writer.drain();
				await store.refreshChanged();
				expect(store.listAllSync().sort()).toEqual([...files].sort());
			},
			60_000,
		);

		// If this regresses, the list keeps a session at a path that it got from an ordinary read, or from this store's
		// own rename, after another process moved the session back or deleted it.
		it.skipIf(!url)(
			`an update of the whole list takes back a path that came from elsewhere, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const store = await db.open({ claims: false, load: false });
				const [home = "", beside = "", lone = ""] = [1, 2, 3].map(n => sessionPath(DIR, n, sessionId(n)));
				const [away = "", loneAway = ""] = [1, 3].map(n => sessionPath(`${ROOT}/--away--`, n, sessionId(n)));
				for (const file of [home, beside, lone]) await writer.writeText(file, sessionText(sessionId(1), 1));
				await writer.drain();
				const at = (file: string, mtimeMs: number) =>
					db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [mtimeMs, file]);
				const move = (from: string, to: string) =>
					db.sql(`UPDATE ${db.table} SET path = @1 WHERE path = @2`, [to, from]);
				await at(home, BASE_MS);
				await at(beside, BASE_MS);
				await at(lone, BASE_MS + 5 * 3_600_000);
				const list = async () => {
					await store.refreshChanged();
					return store.listAllSync().sort();
				};
				const all = [home, beside, lone].sort();
				expect(await list()).toEqual(all);

				await move(home, away);
				await store.refresh();
				await move(away, home);
				const afterRead = await list();
				await store.refresh();
				await store.rename(home, away);
				await store.drain();
				await move(away, home);
				const afterRename = await list();
				await store.refresh();
				// The only session of its hour: once it is deleted, no row names that hour.
				await move(lone, loneAway);
				await store.refresh();
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [loneAway]);
				expect({ afterRead, afterRename, afterDelete: await list() }).toEqual({
					afterRead: all,
					afterRename: all,
					afterDelete: [home, beside].sort(),
				});
			},
			60_000,
		);

		// If this regresses, of two calls at once the older answer can land last, and the list keeps what it says.
		it.skipIf(!url || adapter !== "postgres")(
			`two updates of the whole list at once leave no session at a path it has left, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const writer = await db.open({ claims: false });
				const [home = "", other = ""] = [1, 2].map(n => sessionPath(DIR, n, sessionId(n)));
				const away = sessionPath(`${ROOT}/--away--`, 1, sessionId(1));
				for (const file of [home, other]) await writer.writeText(file, sessionText(sessionId(1), 1));
				await writer.drain();
				const at = (file: string, mtimeMs: number) =>
					db.sql(`UPDATE ${db.table} SET mtime_ms = @1 WHERE path = @2`, [mtimeMs, file]);
				const move = (from: string, to: string) =>
					db.sql(`UPDATE ${db.table} SET path = @1 WHERE path = @2`, [to, from]);
				await at(home, BASE_MS);
				await at(other, BASE_MS + 5 * 3_600_000);

				let step: "off" | "first's rows" | "first's answer" | "second's rows" = "off";
				let second: Promise<void> | undefined;
				const secondReads = Promise.withResolvers<void>();
				const firstDone = Promise.withResolvers<void>();
				const store = await db.open({
					claims: false,
					load: false,
					wrap: client =>
						recordingClient(client, [], {
							recording: () => false,
							before: sql => {
								const rows = sql.startsWith("SELECT path, mtime_ms, byte_len");
								if (step === "first's rows" && rows) step = "first's answer";
								else if (step === "first's answer" && sql === "COMMIT") {
									step = "second's rows";
									return (async () => {
										await move(away, home);
										await at(other, BASE_MS + 5 * 3_600_000 + 1);
										second = store.refreshChanged();
										// Calls that take turns send nothing here, so this wait has an end of its own.
										await Promise.race([secondReads.promise, Bun.sleep(300)]);
									})();
								} else if (step === "second's rows" && rows) {
									step = "off";
									secondReads.resolve();
									return firstDone.promise;
								}
								return undefined;
							},
						}),
				});
				await store.refreshChanged();
				await move(home, away);
				step = "first's rows";
				await store.refreshChanged();
				firstDone.resolve();
				await second;
				await store.refreshChanged();
				expect({ second: second !== undefined, listed: store.listAllSync().sort() }).toEqual({
					second: true,
					listed: [home, other].sort(),
				});
			},
			60_000,
		);

		// If this regresses, a search of titles fails, or misses a title, in a store that holds it.
		it.skipIf(!url)(
			`findTitles takes a query of many words, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ claims: false });
				const words = Array.from({ length: 1_100 }, (_unused, n) => `w${n}x`);
				const [held = "", other = ""] = [1, 2].map(n => sessionPath(DIR, n, sessionId(n)));
				for (const [file, title] of [
					[held, words.join(" ")],
					[other, "another title"],
				]) {
					await store.writeText(file ?? "", sessionText(sessionId(1), 1));
					await db.sql(`UPDATE ${db.table} SET title = @1 WHERE path = @2`, [title, file]);
				}
				expect((await store.findTitles(words))?.map(row => row.path)).toEqual([held]);
			},
			60_000,
		);
	}

	const postgres = LEASE_BACKENDS.find(({ adapter }) => adapter === "postgres")?.url;
	// Turkish lower-cases I to a dotless i, which no word a search asks for holds.
	it.skipIf(!postgres)("findTitles finds a title in capitals in a database with Turkish collation", async () => {
		await using db = await openLeaseDb("postgres", postgres ?? "");
		const store = await db.open({ claims: false });
		const file = sessionPath(DIR, 1, sessionId(1));
		await store.writeText(file, sessionText(sessionId(1), 1));
		await db.sql(`ALTER TABLE ${db.table} ALTER COLUMN title TYPE text COLLATE "tr-x-icu"`);
		await db.sql(`UPDATE ${db.table} SET title = @1`, ["REINDEX THE TABLE"]);
		expect(await store.findTitles(["reindex"])).toEqual([{ path: file, title: "REINDEX THE TABLE" }]);
	});

	const mysql = LEASE_BACKENDS.find(({ adapter }) => adapter === "mysql")?.url;
	// On MySQL and MariaDB a title column in a Turkish collation lower-cases I to a dotless i, and one in latin1 holds
	// É in one byte, where the store counts bytes to keep every title that is not ASCII for the caller's own match.
	// Start-up checks neither: each such title must still come back.
	for (const [column, title] of [
		["CHARACTER SET utf8mb4 COLLATE utf8mb4_turkish_ci", "REINDEX THE TABLE"],
		["CHARACTER SET latin1 COLLATE latin1_bin", "RÉINDEX THE TABLE"],
	] as const) {
		it.skipIf(!mysql)(`findTitles finds ${JSON.stringify(title)} in a MySQL title column of ${column}`, async () => {
			await using db = await openLeaseDb("mysql", mysql ?? "");
			const store = await db.open({ claims: false });
			const file = sessionPath(DIR, 1, sessionId(1));
			await store.writeText(file, sessionText(sessionId(1), 1));
			await db.sql(`ALTER TABLE ${db.table} MODIFY title TEXT ${column}`);
			await db.sql(`UPDATE ${db.table} SET title = @1`, [title]);
			expect(await store.findTitles(["reindex"])).toEqual([{ path: file, title }]);
		});
	}

	// PRAGMA data_version moves only for another connection's commits.
	it("an update of the whole list shows a rename by another store on the same SQLite connection", async () => {
		const client = new SQL("sqlite::memory:");
		try {
			const store = await SqlSessionStorage.create({ client });
			const other = await SqlSessionStorage.create({ client });
			const [before = "", after = ""] = [1, 2].map(n => sessionPath(DIR, n, sessionId(1)));
			await other.writeText(before, sessionText(sessionId(1), 1));
			await store.refreshChanged();
			expect(store.listAllSync()).toEqual([before]);
			await other.rename(before, after);
			await store.refreshChanged();
			expect(store.listAllSync()).toEqual([after]);
		} finally {
			await client.end();
		}
	});
});
