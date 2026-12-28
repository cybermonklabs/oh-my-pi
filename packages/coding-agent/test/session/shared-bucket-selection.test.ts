/**
 * `~/foo/bar` and `~/foo-bar` share the bucket `-foo-bar`: every selection of a session for one of them (a listing,
 * the picker, `--continue`, `--resume` with no argument, RPC `open_session`) shows or picks only that directory's
 * sessions, and a listing resolves no path per session.
 */
import { afterEach, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveSessionFileArg } from "@oh-my-pi/pi-coding-agent/cli/session-arg";
import { openRpcSession, type RpcOpenSessionSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as paths from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const roots: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	paths.resetSessionMigrationStateForTests();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

interface Shared {
	home: string;
	/** `~/foo/bar`. */
	hierarchy: string;
	/** `~/foo-bar`. */
	flat: string;
	/** Their shared bucket, `-foo-bar`. */
	dir: string;
}

function mkdir(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function shared(): Shared {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-shared-bucket-")));
	roots.push(root);
	const home = mkdir(path.join(root, "u"));
	spyOn(os, "homedir").mockReturnValue(home);
	spyOn(os, "tmpdir").mockReturnValue(mkdir(path.join(root, "temp")));
	const hierarchy = mkdir(path.join(home, "foo", "bar"));
	const flat = mkdir(path.join(home, "foo-bar"));
	paths.resetSessionMigrationStateForTests();
	const dir = paths.computeDefaultSessionDir(hierarchy, new FileSessionStorage(), mkdir(path.join(root, "sessions")));
	return { home, hierarchy, flat, dir };
}

/** A session with one answered turn of `cwd`, last written at `at`. */
function answered(dir: string, id: string, cwd: string, at: string): string {
	const header = { type: "session", version: 3, id, timestamp: at, cwd };
	const user = { type: "message", id: `${id}-1`, parentId: null, timestamp: at };
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const reply = {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		api: "x",
		provider: "x",
		model: "x",
		usage: { ...usage, cost },
		stopReason: "stop",
		timestamp: 2,
	};
	const file = path.join(dir, `${id}.jsonl`);
	fs.writeFileSync(
		file,
		[
			header,
			{ ...user, message: { role: "user", content: "hi", timestamp: 1 } },
			{ type: "message", id: `${id}-2`, parentId: `${id}-1`, timestamp: at, message: reply },
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join(""),
	);
	fs.utimesSync(file, new Date(at), new Date(at));
	return file;
}

/** `~/foo/bar`'s older session and `~/foo-bar`'s newer one, both in the shared bucket. */
function twoSessions(s: Shared): { actual: string; different: string } {
	return {
		actual: answered(s.dir, "actual", s.hierarchy, "2025-01-01T00:00:00.000Z"),
		different: answered(s.dir, "different", s.flat, "2025-06-01T00:00:00.000Z"),
	};
}

test("the bucket is the one both directories share", () => {
	const s = shared();
	expect(path.basename(s.dir)).toBe("-foo-bar");
});

test("--continue in ~/foo/bar does not pick ~/foo-bar's newer session", async () => {
	const s = shared();
	twoSessions(s);
	spyOn(paths, "readTerminalBreadcrumbEntry").mockResolvedValue(null);
	const storage = new FileSessionStorage();
	const pick = async (cwd: string) => {
		const manager = await SessionManager.continueRecent(cwd, s.dir, storage);
		try {
			return manager.getHeader()?.id ?? null;
		} finally {
			await manager.close();
		}
	};
	expect({ hierarchy: await pick(s.hierarchy), flat: await pick(s.flat) }).toEqual({
		hierarchy: "actual",
		flat: "different",
	});
});

test("--resume with no session argument in ~/foo/bar does not pick ~/foo-bar's newer session", async () => {
	const s = shared();
	const { actual, different } = twoSessions(s);
	spyOn(SessionManager, "getDefaultSessionDir").mockReturnValue(s.dir);
	expect({
		hierarchy: await resolveSessionFileArg(undefined, s.hierarchy),
		flat: await resolveSessionFileArg(undefined, s.flat),
	}).toEqual({ hierarchy: actual, flat: different });
});

test("RPC open_session for ~/foo/bar's session does not resume ~/foo-bar's newer session", async () => {
	const s = shared();
	const { actual, different } = twoSessions(s);
	const open = async (cwd: string) => {
		let switched: string | undefined;
		const session = {
			sessionFile: path.join(s.dir, "current.jsonl"),
			sessionId: "current",
			messages: [],
			model: undefined,
			sessionManager: { getCwd: () => cwd },
			async setModel() {
				return { switched: true };
			},
			async newSession() {
				return true;
			},
			async switchSession(file: string) {
				switched = file;
				return true;
			},
		} as unknown as RpcOpenSessionSession;
		await openRpcSession(session, s.dir);
		return switched;
	};
	expect({ hierarchy: await open(s.hierarchy), flat: await open(s.flat) }).toEqual({
		hierarchy: actual,
		flat: different,
	});
});

test("the resume picker of each directory shows only its own sessions", async () => {
	const s = shared();
	twoSessions(s);
	const storage = new FileSessionStorage();
	const [first, second] = await Promise.all([
		SessionManager.listForPicker(s.hierarchy, s.dir, storage, "directory"),
		SessionManager.listForPicker(s.flat, s.dir, storage, "directory"),
	]);
	const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map(row => row.id).sort();
	expect({
		hierarchy: ids(first.sessions),
		hierarchyComplete: ids(await first.complete),
		flat: ids(second.sessions),
		flatComplete: ids(await second.complete),
	}).toEqual({
		hierarchy: ["actual"],
		hierarchyComplete: ["actual"],
		flat: ["different"],
		flatComplete: ["different"],
	});
});

test("listing a bucket resolves no path per session", async () => {
	const s = shared();
	const sessions = 200;
	for (let i = 0; i < sessions; i++) answered(s.dir, `s${i}`, s.hierarchy, "2025-01-01T00:00:00.000Z");
	const storage = new FileSessionStorage();
	await SessionManager.list(s.hierarchy, s.dir, storage);
	const realpath = fs.realpathSync;
	let calls = 0;
	const spy = spyOn(fs, "realpathSync").mockImplementation(((name: fs.PathLike, options?: unknown) => {
		calls++;
		return realpath(name, options as never);
	}) as typeof fs.realpathSync);
	let listed: number;
	try {
		listed = (await SessionManager.list(s.hierarchy, s.dir, storage)).length;
	} finally {
		spy.mockRestore();
	}
	expect({ listed, perSessionRealpath: calls >= sessions }).toEqual({ listed: sessions, perSessionRealpath: false });
});

for (const via of ["the newest session", "the terminal's breadcrumb"] as const) {
	for (const kind of [
		"same-directory continuation",
		"other-directory unrelated",
		"other-directory continuation",
	] as const) {
		test(`--continue from ${via} follows a link in the shared bucket only to this directory's copy (${kind})`, async () => {
			const s = shared();
			const originalTime = "2025-01-01T00:00:00.000Z";
			const copiedTime = "2025-02-01T00:00:00.000Z";
			const first = answered(s.dir, "actual", s.hierarchy, originalTime);
			const [headerLine, ...turns] = fs.readFileSync(first, "utf8").trimEnd().split("\n");
			const cwd = kind === "same-directory continuation" ? s.hierarchy : s.flat;
			const continuationOf = kind === "other-directory unrelated" ? undefined : "actual";
			const second = path.join(s.dir, "2025-02-01T00-00-00-000Z_copy.jsonl");
			const followup = {
				type: "message",
				id: "copy-1",
				parentId: "actual-2",
				timestamp: copiedTime,
				message: { role: "user", content: "continued here", timestamp: 3 },
			};
			fs.writeFileSync(
				second,
				[
					JSON.stringify({ ...JSON.parse(headerLine!), id: "copy", cwd, timestamp: copiedTime, continuationOf }),
					...turns,
					JSON.stringify(followup),
					"",
				].join("\n"),
			);
			fs.utimesSync(second, new Date(copiedTime), new Date(copiedTime));
			// The original is the newest file, so it is picked first: only its link can lead to the copy.
			const lastFileWrite = new Date("2025-03-01T00:00:00.000Z");
			fs.utimesSync(first, lastFileWrite, lastFileWrite);
			spyOn(paths, "readTerminalBreadcrumbEntry").mockResolvedValue(
				via === "the newest session" ? null : { cwd: s.hierarchy, sessionFile: first, exists: true, fresh: false },
			);
			const own = paths.ownSessionFilter(s.hierarchy, s.dir);
			expect({ original: own(s.hierarchy), candidate: own(cwd) }).toEqual({
				original: true,
				candidate: cwd === s.hierarchy,
			});
			let followed: string | undefined;
			const manager = await SessionManager.continueRecent(s.hierarchy, s.dir, new FileSessionStorage(), {
				onSessionContinuation: value => {
					followed = value.session.path;
				},
			});
			try {
				expect({ id: manager.getHeader()?.id, followed }).toEqual(
					cwd === s.hierarchy ? { id: "copy", followed: second } : { id: "actual", followed: undefined },
				);
			} finally {
				await manager.close();
			}
		});
	}
}
