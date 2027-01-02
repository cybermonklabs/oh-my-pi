/**
 * One shared session store can hold two copies of a session id: the copy in the launch directory, and one at another
 * path, under another machine's sessions root (a worker's `/home/worker/...` beside a box's `/home/user/...`, both in one
 * PostgreSQL store) or in another project's directory; `gc --archive` keeps compressed copies on disk too. A resume
 * that opens the older copy loses the turns that only the other copy holds.
 *
 * Every lookup that turns a session id (or a pick of a session) into a file opens the copy whose last conversation
 * entry is the newest. The tests below are one row each of that list of lookups, numbered as it numbers them; each
 * row stores an older copy in the launch directory and a newer copy elsewhere, so the row fails wherever the lookup
 * opens the copy it found first. The older local copy is also the one written last, ending in an exit record after
 * the other copy's newest turn, as a box process that exits late leaves it: neither file time nor a record that does
 * not move the conversation makes a copy newer. A path names one copy, and opens it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { runRenderCommand } from "@oh-my-pi/pi-coding-agent/cli/render-cli";
import { resolveSessionFileArg } from "@oh-my-pi/pi-coding-agent/cli/session-arg";
import Share from "@oh-my-pi/pi-coding-agent/commands/share";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { createSessionManager, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { formatResumedInLaunchDirectoryNotice } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getArchivedSessionsDir } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import {
	findMostRecentSessionWithContinuation,
	resolveResumableSession,
	resolveResumeTarget,
	type SessionContinuation,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { computeDefaultSessionDirAsync } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getProjectDir, getSessionsDir, logger, setInteractiveHost, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { requireSqliteLocksForDsn } from "@oh-my-pi/pi-utils/sqlite-database";
import { SQL } from "bun";
import { tuiSlash } from "../helpers/codingagen-29";
import { useAgentDir } from "../helpers/settings-test-state";

const ID = "01a2a57c-0188-7000-8000-000000000188";
const FILE_NAME = `2026-12-24T00-38-45-664Z_${ID}.jsonl`;
/** The turns of the copy that stopped first. */
const OLDER_TURNS = ["2026-12-24T19:00:00.000Z", "2026-12-24T19:46:01.000Z"] as const;
/** The same conversation, gone on one turn further in the other copy. */
const NEWER_TURNS = [...OLDER_TURNS, "2026-12-24T23:21:14.000Z"] as const;
/** When the process that held the older local copy exited, after the other copy's newest turn. */
const LOCAL_EXIT = "2026-12-25T00:30:00.000Z";

/** Where the second copy of the session is stored. */
type Placement = "another machine's sessions root" | "another project's directory";
const PLACEMENTS: readonly Placement[] = ["another machine's sessions root", "another project's directory"];

/**
 * A transcript of a session started in `cwd`, with one user turn at each of `turns`; `header` replaces fields of its
 * header (its id is {@link ID} unless it names another), and `exitAt` ends it with the exit record a process writes
 * when it stops, which does not move the conversation.
 */
function transcript(
	cwd: string,
	turns: readonly string[],
	header: Record<string, unknown> = {},
	exitAt?: string,
): string {
	const entries: object[] = [
		{ type: "session", version: 3, id: ID, cwd, timestamp: "2026-12-24T00:38:45.664Z", ...header },
		...turns.map((at, index) => ({
			type: "message",
			id: `u${index + 1}`,
			parentId: index === 0 ? null : `u${index}`,
			timestamp: at,
			message: { role: "user", content: `turn ${index + 1}`, timestamp: Date.parse(at) },
		})),
	];
	if (exitAt) {
		entries.push({
			type: "custom",
			customType: "session_exit",
			id: "x1",
			parentId: turns.length ? `u${turns.length}` : null,
			timestamp: exitAt,
			data: { reason: "dispose", kind: "normal", recordedAt: exitAt },
		});
	}
	// omp begins each file it writes with a title slot.
	const slot = serializeTitleSlot({ title: "", updatedAt: "2026-12-24T00:38:45.664Z" });
	return `${slot}${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

let cleanup: AsyncDisposableStack;
let tempDir: TempDir;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	tempDir = cleanup.adopt(TempDir.createSync("@omp-session-newer-copy-"), dir => dir.removeSync());
	useAgentDir(cleanup, tempDir.join("agent"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanup.disposeAsync();
});

/** Where a pod stored its copy of the session file `name`: under another machine's sessions root. */
function podPath(name: string): string {
	return path.join(tempDir.join("pod-home"), ".omp", "profiles", "worker", "agent", "sessions", "--work--", name);
}

/** A directory under the test's temporary directory, made. */
function madeDir(name: string): string {
	const dir = tempDir.join(name);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** Writes each `[file, content]` into `storage`, in order, each after the one before it. */
async function store(storage: SessionStorage, files: ReadonlyArray<readonly [string, string]>): Promise<void> {
	for (const [file, content] of files) {
		storage.ensureDirSync(path.dirname(file));
		await storage.writeText(file, content);
		await storage.drain();
		// The store stamps each file with the clock time of its write: the next write lands a millisecond later at
		// least, so the file written last is also the most recently modified, as on a real store.
		await Bun.sleep(5);
	}
}

interface TwoCopies {
	storage: SessionStorage;
	/** The launch directory. */
	cwd: string;
	/** The copy in the launch directory's session directory. */
	local: string;
	/** The copy at the placement. */
	other: string;
}

/**
 * A SQL store (SQLite through `client`, an id table included) holding session {@link ID} twice: `other` at
 * `placement`, then `local` in the launch directory's session directory, ending in an exit record at
 * {@link LOCAL_EXIT}. Both copies' directories exist, so opening either moves nothing.
 */
async function storeTwoCopies(
	placement: Placement,
	localTurns: readonly string[],
	otherTurns: readonly string[],
	client: SQL = new SQL("sqlite::memory:"),
): Promise<TwoCopies> {
	const storage = await SqlSessionStorage.create({ client });
	const machine = placement === "another machine's sessions root";
	const cwd = madeDir(machine ? "role-machine" : "role-project");
	const otherCwd = madeDir(machine ? "pod-work" : "other-project");
	const local = path.join(await computeDefaultSessionDirAsync(cwd, storage), FILE_NAME);
	const other = machine ? podPath(FILE_NAME) : path.join(getSessionsDir(), "--other-project--", FILE_NAME);
	await store(storage, [
		[other, transcript(otherCwd, otherTurns)],
		[local, transcript(cwd, localTurns, {}, LOCAL_EXIT)],
	]);
	return { storage, cwd, local, other };
}

/** Runs `fn` with `storage` as the default session storage. */
async function withDefaultStorage<T>(storage: SessionStorage, fn: () => Promise<T>): Promise<T> {
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(storage);
	try {
		return await fn();
	} finally {
		setDefaultSessionStorage(previous);
	}
}

/**
 * What `omp <argv>` started in `cwd` on `storage` opens: the session file, the user turns it holds, the copies it
 * reported opening in place of the one found, its other startup notices, and the directory the session runs in. No
 * terminal can answer a question, as in a launch by a launcher.
 */
async function launch(
	argv: string[],
	cwd: string,
	storage: SessionStorage,
): Promise<{
	file: string | undefined;
	turns: number;
	reported: SessionContinuation[];
	notices: string[];
	cwd: string;
}> {
	return await withDefaultStorage(storage, async () => {
		const reported: SessionContinuation[] = [];
		const notices: string[] = [];
		const manager = await createSessionManager(
			parseArgs(argv),
			cwd,
			Settings.isolated({ "marketplace.autoUpdate": "off" }),
			async () => "unavailable",
			{
				onSessionContinuation: continuation => reported.push(continuation),
				onStartupNotice: message => notices.push(message),
			},
		);
		if (!manager) throw new Error(`omp ${argv.join(" ")} opened no session`);
		try {
			const turns = manager.getEntries().filter(entry => entry.type === "message").length;
			return { file: manager.getSessionFile(), turns, reported, notices, cwd: manager.getCwd() };
		} finally {
			await manager.close();
		}
	});
}

describe("1. omp --resume <whole id>", () => {
	for (const placement of PLACEMENTS) {
		it(`opens the newer copy in ${placement}, and says which copy it opened`, async () => {
			const { storage, cwd, local, other } = await storeTwoCopies(placement, OLDER_TURNS, NEWER_TURNS);
			// The store's id table names both copies of the id, so the lookup can see the second one.
			expect(((await storage.findPathsById?.(ID)) ?? []).map(row => row.path).sort()).toEqual([local, other].sort());
			const opened = await launch(["--resume", ID], cwd, storage);
			expect({ file: opened.file, turns: opened.turns }).toEqual({ file: other, turns: NEWER_TURNS.length });
			expect(opened.reported.map(({ from, session, relation }) => ({ from, to: session.path, relation }))).toEqual([
				{ from: local, to: other, relation: "other" },
			]);
		}, 30_000);
	}

	it("opens the copy in the launch directory when it holds the newest turn, or both end at the same turn", async () => {
		for (const placement of PLACEMENTS) {
			for (const otherTurns of [OLDER_TURNS, NEWER_TURNS]) {
				const { storage, cwd, local } = await storeTwoCopies(placement, NEWER_TURNS, otherTurns);
				const opened = await launch(["--resume", ID], cwd, storage);
				expect({ file: opened.file, reported: opened.reported }, placement).toEqual({ file: local, reported: [] });
			}
		}
	}, 60_000);
});

/** An entry written to the other copy after the last turn both copies hold, and whether the conversation moved by it. */
const LATER_ENTRIES: Record<string, { moves: boolean; entry: object }> = {
	"a branch summary": {
		moves: true,
		entry: { type: "branch_summary", fromId: "u1", summary: "what the branch tried" },
	},
	"an extension's message": {
		moves: true,
		entry: { type: "custom_message", customType: "reminder", content: "the build is done", display: true },
	},
	"a change of the model": { moves: false, entry: { type: "model_change", model: "anthropic/claude-sonnet-4-5" } },
	"a change of the thinking level": { moves: false, entry: { type: "thinking_level_change", thinkingLevel: "high" } },
	"an extension's stored state": { moves: false, entry: { type: "custom", customType: "reminder", data: { due: 1 } } },
};

describe("the entry that makes a copy the newest", () => {
	// If this regresses, a resume opens a copy without the last thing said, or moves to a copy on another machine only
	// because a setting was changed there.
	for (const [name, { moves, entry }] of Object.entries(LATER_ENTRIES)) {
		it(`${moves ? "is" : "is never"} ${name}`, async () => {
			const { storage, cwd, local, other } = await storeTwoCopies(
				"another machine's sessions root",
				OLDER_TURNS,
				OLDER_TURNS,
			);
			const later = { ...entry, id: "e1", parentId: `u${OLDER_TURNS.length}`, timestamp: NEWER_TURNS.at(-1) };
			await store(storage, [[other, `${await storage.readText(other)}${JSON.stringify(later)}\n`]]);
			expect((await launch(["--resume", ID], cwd, storage)).file).toBe(moves ? other : local);
		}, 30_000);
	}
});

describe("2. omp --resume <prefix or legacy id>", () => {
	it("opens the newer copy for a prefix of the id", async () => {
		const { storage, cwd, other } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS);
		expect((await launch(["--resume", ID.slice(0, 13)], cwd, storage)).file).toBe(other);
	}, 30_000);

	it("opens the newer copy for a legacy (not canonical) id", async () => {
		const legacy = "legacy-resume-t188";
		const name = `2026-12-24T00-38-45-664Z_${legacy}.jsonl`;
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const cwd = madeDir("role-legacy");
		const local = path.join(await computeDefaultSessionDirAsync(cwd, storage), name);
		const other = podPath(name);
		await store(storage, [
			[other, transcript(madeDir("pod-work"), NEWER_TURNS, { id: legacy })],
			[local, transcript(cwd, OLDER_TURNS, { id: legacy }, LOCAL_EXIT)],
		]);
		expect((await launch(["--resume", legacy], cwd, storage)).file).toBe(other);
	}, 30_000);
});

/** The id of the session that continues session {@link ID} after it moved off its file. */
const CONTINUED_ID = "01a2a57c-0189-7000-8000-000000000189";
const CONTINUED_NAME = `2026-12-25T00-00-00-000Z_${CONTINUED_ID}.jsonl`;
/** The continuation of session {@link ID}, started in `cwd`, with one user turn at each of `turns`. */
const continued = (cwd: string, turns: readonly string[], exitAt?: string) =>
	transcript(
		cwd,
		turns,
		{ id: CONTINUED_ID, timestamp: "2026-12-24T19:00:30.000Z", parentSession: ID, continuationOf: ID },
		exitAt,
	);
/** The local continuation's turns, and the turns of its copy a pod went on with. */
const LOCAL_CONTINUED = [OLDER_TURNS[0], "2026-12-24T23:59:00.000Z"] as const;
const POD_CONTINUED = [...LOCAL_CONTINUED, "2026-12-25T01:00:00.000Z"] as const;

describe("3. omp --session-id <id> (and a launcher's recorded id)", () => {
	it("opens the newer copy", async () => {
		const { storage, cwd, other } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS);
		expect((await launch(["--session-id", ID], cwd, storage)).file).toBe(other);
	}, 30_000);

	it("refuses an id whose only copy lies under another machine's sessions root, and stores no second copy", async () => {
		// The lookup searches this machine's root only, so it finds no copy to open; a new session under the id would
		// leave the stored conversation behind. A store that claims sessions refuses it as one that does not.
		for (const claims of [false, true]) {
			const client = new SQL(`sqlite://${tempDir.join(`sessions-claims-${claims}.db`)}`);
			const storage = await SqlSessionStorage.create({ client, claims });
			const cwd = madeDir(`role-foreign-only-${claims}`);
			const other = podPath(FILE_NAME);
			await store(storage, [[other, transcript(madeDir("pod-work"), NEWER_TURNS)]]);
			const writes = [
				vi.spyOn(storage, "writeText"),
				vi.spyOn(storage, "writeTextAtomic"),
				vi.spyOn(storage, "writeLinesAtomic"),
			];
			const deletes = vi.spyOn(storage, "deleteSessionWithArtifacts");
			const outcome = await launch(["--session-id", ID], cwd, storage).then(
				opened => `opened ${opened.file} with ${opened.turns} turns`,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(outcome, `claims: ${claims}`).toBe(`Session id ${ID} is already in use.`);
			// Refused before anything is published: no second copy is written, so a failed check cannot leave one, and
			// none is deleted, so the deletion's purge of the id's prompt history never runs.
			const written = writes.reduce((count, spy) => count + spy.mock.calls.length, 0);
			expect({ written, deleted: deletes.mock.calls.length }, `claims: ${claims}`).toEqual({
				written: 0,
				deleted: 0,
			});
			await storage.refresh?.();
			const stored = ((await storage.findPathsById?.(ID)) ?? []).map(row => row.path);
			expect(stored, `claims: ${claims}`).toEqual([other]);
		}
	}, 60_000);

	it("opens the newer copy of the continuation that a file replaced under the id leads to", async () => {
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const cwd = madeDir("role-unlisted");
		const dir = await computeDefaultSessionDirAsync(cwd, storage);
		const podContinued = podPath(CONTINUED_NAME);
		await store(storage, [
			[podContinued, continued(madeDir("pod-work"), POD_CONTINUED)],
			// The file named for the id now holds another session, so the lookup follows the id's continuation.
			[
				path.join(dir, FILE_NAME),
				transcript(cwd, OLDER_TURNS.slice(0, 1), { id: "01a2a57c-0190-7000-8000-000000000190" }),
			],
			[path.join(dir, CONTINUED_NAME), continued(cwd, LOCAL_CONTINUED, LOCAL_EXIT)],
		]);
		expect((await launch(["--session-id", ID], cwd, storage)).file).toBe(podContinued);
	}, 30_000);
});

describe("1 and 3. a newer copy whose directory does not exist on this machine", () => {
	it("opens in the launch directory and says so, with no terminal to ask, and moves no copy", async () => {
		for (const argv of [
			["--resume", ID],
			["--session-id", ID],
		]) {
			const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
			const cwd = madeDir(`role${argv[0]}`);
			const local = path.join(await computeDefaultSessionDirAsync(cwd, storage), FILE_NAME);
			const other = podPath(FILE_NAME);
			// The pod ran the session in a directory this machine does not have.
			const podCwd = tempDir.join("pod-only-work");
			await store(storage, [
				[other, transcript(podCwd, NEWER_TURNS)],
				[local, transcript(cwd, OLDER_TURNS, {}, LOCAL_EXIT)],
			]);
			expect(fs.existsSync(podCwd)).toBe(false);
			const opened = await launch(argv, cwd, storage);
			expect({ file: opened.file, turns: opened.turns, cwd: opened.cwd }, argv[0]).toEqual({
				file: other,
				turns: NEWER_TURNS.length,
				cwd,
			});
			expect(opened.notices, argv[0]).toEqual([formatResumedInLaunchDirectoryNotice(other, podCwd, cwd)]);
			const stored = ((await storage.findPathsById?.(ID)) ?? []).map(row => row.path).sort();
			expect(stored, argv[0]).toEqual([local, other].sort());
		}
	}, 60_000);

	it("still asks to move it when the copy found records a missing directory too, and a decline opens nothing", async () => {
		for (const argv of [
			["--resume", ID],
			["--session-id", ID],
		]) {
			const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
			// The launch directory holds no copy; the copy found is another project's, whose directory is gone too.
			const cwd = madeDir(`role-both-gone${argv[0]}`);
			const goneProject = tempDir.join("gone-project");
			const found = path.join(getSessionsDir(), "--gone-project--", FILE_NAME);
			const other = podPath(FILE_NAME);
			const podCwd = tempDir.join("pod-only-work");
			await store(storage, [
				[other, transcript(podCwd, NEWER_TURNS)],
				[found, transcript(goneProject, OLDER_TURNS, {}, LOCAL_EXIT)],
			]);
			expect([fs.existsSync(goneProject), fs.existsSync(podCwd)]).toEqual([false, false]);
			const asked: string[] = [];
			const notices: string[] = [];
			const manager = await withDefaultStorage(storage, () =>
				createSessionManager(
					parseArgs(argv),
					cwd,
					Settings.isolated({ "marketplace.autoUpdate": "off" }),
					async session => {
						asked.push(session.path);
						return "declined";
					},
					{ onStartupNotice: message => notices.push(message) },
				),
			);
			await manager?.close();
			expect({ opened: manager?.getSessionFile(), asked, notices }, argv[0]).toEqual({
				opened: undefined,
				asked: [other],
				notices: [],
			});
		}
	}, 60_000);

	it("decides by the copy a resume opened before, not by a file named for the id that holds another session", async () => {
		const cases = ["the file named for the id", "the local continuation"] as const;
		for (const [index, gone] of cases.entries()) {
			const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
			const cwd = madeDir(`role-replaced-${index}`);
			// A `--session-dir` is shared across projects: a copy filed there is not filed under the launch directory.
			const sessionDir = madeDir(`shared-sessions-${index}`);
			const missing = tempDir.join(`gone-${index}`);
			const podContinued = podPath(CONTINUED_NAME);
			await store(storage, [
				[podContinued, continued(tempDir.join("pod-only-work"), POD_CONTINUED)],
				// The file named for the id now holds another session, so the lookup follows the id's continuation.
				[
					path.join(sessionDir, FILE_NAME),
					transcript(gone === cases[0] ? missing : cwd, OLDER_TURNS.slice(0, 1), {
						id: "01a2a57c-0190-7000-8000-000000000190",
					}),
				],
				[
					path.join(sessionDir, CONTINUED_NAME),
					continued(gone === cases[1] ? missing : cwd, LOCAL_CONTINUED, LOCAL_EXIT),
				],
			]);
			const asked: string[] = [];
			const notices: string[] = [];
			const manager = await withDefaultStorage(storage, () =>
				createSessionManager(
					parseArgs(["--session-id", ID, "--session-dir", sessionDir]),
					cwd,
					Settings.isolated({ "marketplace.autoUpdate": "off" }),
					async session => {
						asked.push(session.path);
						return "declined";
					},
					{ onStartupNotice: message => notices.push(message) },
				),
			);
			const opened = { file: manager?.getSessionFile(), cwd: manager?.getCwd() };
			await manager?.close();
			// The local continuation opened with no question before copies elsewhere counted, so the newer copy does too.
			// When it would have asked, the newer copy asks.
			expect({ ...opened, asked, notices: notices.length }, `missing directory: ${gone}`).toEqual(
				gone === cases[0]
					? { file: podContinued, cwd, asked: [], notices: 1 }
					: { file: undefined, cwd: undefined, asked: [podContinued], notices: 0 },
			);
		}
	}, 60_000);
});

describe("4. omp --fork <id>", () => {
	it("forks the newer copy", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another project's directory",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		const forked = await launch(["--fork", ID], cwd, storage);
		// The fork is a new file holding every turn of the copy it forked.
		expect([local, other]).not.toContain(forked.file);
		expect(forked.turns).toBe(NEWER_TURNS.length);
	}, 30_000);
});

describe("5. omp --resume <path>", () => {
	it("opens the copy the path names, older or not", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		expect((await launch(["--resume", local], cwd, storage)).file).toBe(local);
		expect((await launch(["--resume", other], cwd, storage)).file).toBe(other);
	}, 30_000);

	it("opens the newer copy of the continuation the path's conversation went on in, never another copy of the path", async () => {
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const cwd = madeDir("role-path-continued");
		const dir = await computeDefaultSessionDirAsync(cwd, storage);
		const named = path.join(dir, FILE_NAME);
		const podContinued = podPath(CONTINUED_NAME);
		await store(storage, [
			[podContinued, continued(madeDir("pod-work"), POD_CONTINUED)],
			// A newer copy of the path's own session: a path opens its own copy, so this one is not weighed.
			[podPath(FILE_NAME), transcript(madeDir("pod-work"), [...NEWER_TURNS, "2026-12-25T02:00:00.000Z"])],
			[named, transcript(cwd, OLDER_TURNS.slice(0, 1))],
			[path.join(dir, CONTINUED_NAME), continued(cwd, LOCAL_CONTINUED, LOCAL_EXIT)],
		]);
		expect((await launch(["--resume", named], cwd, storage)).file).toBe(podContinued);
	}, 30_000);
});

describe("6. the startup picker (omp --resume with no argument)", () => {
	it("opens the newer copy of the session picked", async () => {
		// The launch installs the configured store itself: a SQLite file named by the connection-string file.
		const database = `sqlite:${tempDir.join("sessions.db")}`;
		// The store the launch installs refuses a SQLite database this process opened before lock protection, so the
		// test turns protection on before its own connection, as a host must (examples/sdk/README.md).
		requireSqliteLocksForDsn(database);
		const client = new SQL(database);
		cleanup.defer(() => client.end());
		const { cwd, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			OLDER_TURNS,
			NEWER_TURNS,
			client,
		);
		const dsnFile = tempDir.join("dsn");
		await Bun.write(dsnFile, `${database}\n`);
		const previous = {
			storage: defaultSessionStorage(),
			cwd: process.cwd(),
			projectDir: getProjectDir(),
			isTTY: process.stdin.isTTY,
			OMP_SESSION_STORAGE: process.env.OMP_SESSION_STORAGE,
			OMP_SESSION_SQL_DSN_FILE: process.env.OMP_SESSION_SQL_DSN_FILE,
		};
		process.env.OMP_SESSION_STORAGE = "sql";
		process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
		process.chdir(cwd);
		setProjectDir(cwd);
		const previousHost = setInteractiveHost(false);
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`process.exit(${code})`);
		}) as typeof process.exit);
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const authStorage = await AuthStorage.create(":memory:");
		const stop = new Error("the test stops the launch before the agent session");
		const seen: { outcome?: string; offered?: string[]; opened?: string } = {};
		const rawArgs = ["--resume"];
		try {
			const parsed = { ...parseArgs(rawArgs), noExtensions: true, noSkills: true, noRules: true, noLsp: true };
			const launched = runRootCommand(parsed, rawArgs, {
				settings: Settings.isolated({ "marketplace.autoUpdate": "off", autoResume: false }),
				discoverAuthStorage: async () => authStorage,
				selectSession: async sessions => {
					seen.offered = sessions.map(session => session.path);
					return sessions.find(session => session.path === local) ?? null;
				},
				createAgentSession: async options => {
					seen.opened = options?.sessionManager?.getSessionFile();
					await options?.sessionManager?.close();
					throw stop;
				},
			});
			seen.outcome = await launched.then(
				() => "returned",
				(error: unknown) => (error === stop ? "stopped" : String(error)),
			);
		} finally {
			authStorage.close();
			clearOmpExtensionCliRoots();
			Object.defineProperty(process.stdin, "isTTY", { value: previous.isTTY, configurable: true });
			setInteractiveHost(previousHost);
			process.chdir(previous.cwd);
			setProjectDir(previous.projectDir);
			for (const name of ["OMP_SESSION_STORAGE", "OMP_SESSION_SQL_DSN_FILE"] as const) {
				if (previous[name] === undefined) delete process.env[name];
				else process.env[name] = previous[name];
			}
			setDefaultSessionStorage(previous.storage);
		}
		// The picker lists the launch directory's copy, and the pick opens the newer copy elsewhere.
		expect(seen).toEqual({ outcome: "stopped", offered: [local], opened: other });
	}, 60_000);
});

describe("7. the session picker in a running session", () => {
	it("switches to the newer copy of the session picked", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		const settings = Settings.isolated();
		vi.spyOn(settings, "flush").mockImplementation(async () => {});
		// The switch is refused, so the test sees where it went without opening a session.
		const switchSession = vi.fn(async (_sessionPath: string) => false);
		const ctx = {
			session: { switchSession },
			sessionManager: {
				getCwd: () => cwd,
				getSessionDir: () => path.dirname(local),
				getSessionFile: () => undefined,
			},
			settings,
			prepareSessionSwitch: vi.fn(async () => {}),
			showWarning: vi.fn(),
		} as unknown as InteractiveModeContext;
		await withDefaultStorage(storage, () =>
			new SelectorController(ctx).handleResumeSession(local, { followContinuation: true }),
		);
		expect(switchSession.mock.calls.map(([sessionPath]) => sessionPath)).toEqual([other]);
	}, 30_000);
});

describe("8. omp --continue (and auto-resume)", () => {
	it("continues the newer copy of the most recent session of the launch directory", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		const opened = await launch(["--continue"], cwd, storage);
		expect(opened.file).toBe(other);
		expect(opened.reported.map(({ from, session }) => [from, session.path])).toEqual([[local, other]]);
	}, 30_000);
});

describe("9. RPC open_session and switch_session", () => {
	it("by id: resolve the newer copy (the lookup rpc-mode's findSessionFileById makes)", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		const target = await withDefaultStorage(storage, () => resolveResumeTarget(ID, cwd, path.dirname(local)));
		expect(target?.session.path).toBe(other);
	});

	it("by session directory: open_session takes the newer copy of the most recent session", async () => {
		const { storage, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		const recent = await findMostRecentSessionWithContinuation(path.dirname(local), storage);
		expect({ picked: recent?.path, opens: recent?.continuation?.session.path }).toEqual({
			picked: local,
			opens: other,
		});
	});
});

describe("10. /resume <id or prefix> in a running session", () => {
	for (const key of [ID, ID.slice(0, 13)]) {
		it(`switches to the newer copy (${key === ID ? "whole id" : "prefix"})`, async () => {
			const { storage, cwd, local, other } = await storeTwoCopies(
				"another machine's sessions root",
				OLDER_TURNS,
				NEWER_TURNS,
			);
			await withDefaultStorage(storage, async () => {
				const h = tuiSlash({
					showSessionSelector: vi.fn(),
					handleResumeSession: vi.fn(async () => {}),
					sessionManager: { getCwd: () => cwd, getSessionDir: () => path.dirname(local) },
				});
				expect(await h.run(`/resume ${key}`)).toBe(true);
				expect(h.showError).not.toHaveBeenCalled();
				expect(h.handleResumeSession.mock.calls.map(call => (call as unknown[])[0])).toEqual([other]);
			});
		}, 30_000);
	}
});

describe("11. /pin <id> and /unpin <id>", () => {
	it("look the id up as a resume does; every copy has the id they pin", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		// The lookup /pin makes (builtin-lifecycle's resolvePinTarget).
		const match = await withDefaultStorage(storage, () =>
			resolveResumableSession(ID, cwd, path.dirname(local), { allowGlobalFallback: true }),
		);
		expect({ id: match?.session.id, path: match?.session.path }).toEqual({ id: ID, path: other });
	});
});

describe("12 and 13. omp render, omp anonymize and omp session, by id or by the launch directory", () => {
	it("resolve an id, and the launch directory's most recent session, to the newer copy", async () => {
		const { storage, cwd, other } = await storeTwoCopies("another project's directory", OLDER_TURNS, NEWER_TURNS);
		await withDefaultStorage(storage, async () => {
			expect(await resolveSessionFileArg(ID, cwd), "by id").toBe(other);
			expect(await resolveSessionFileArg(ID.slice(0, 13), cwd), "by prefix").toBe(other);
			expect(await resolveSessionFileArg(undefined, cwd), "the launch directory's most recent").toBe(other);
		});
	});

	it("omp render <id> renders the newer copy's turns", async () => {
		const { storage, cwd } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS);
		const previousProjectDir = getProjectDir();
		setProjectDir(cwd);
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			const code = await withDefaultStorage(storage, () =>
				runRenderCommand({ session: ID, plain: true, width: 100, height: 30 }),
			);
			const printed = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
			expect({ code, newestTurn: printed.includes("turn 3") }).toEqual({ code: 0, newestTurn: true });
		} finally {
			stdout.mockRestore();
			setProjectDir(previousProjectDir);
		}
	}, 30_000);
});

describe("14. omp share <id>", () => {
	it("shares the newer copy, and nothing reaches the network", async () => {
		// `omp share` installs the configured store itself: a SQLite file named by the connection-string file.
		const database = `sqlite:${tempDir.join("sessions.db")}`;
		// The store the launch installs refuses a SQLite database this process opened before lock protection, so the
		// test turns protection on before its own connection, as a host must (examples/sdk/README.md).
		requireSqliteLocksForDsn(database);
		const client = new SQL(database);
		cleanup.defer(() => client.end());
		const { cwd, other } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS, client);
		const dsnFile = tempDir.join("dsn");
		await Bun.write(dsnFile, `${database}\n`);
		const previous = {
			storage: defaultSessionStorage(),
			cwd: process.cwd(),
			OMP_SESSION_STORAGE: process.env.OMP_SESSION_STORAGE,
			OMP_SESSION_SQL_DSN_FILE: process.env.OMP_SESSION_SQL_DSN_FILE,
		};
		process.env.OMP_SESSION_STORAGE = "sql";
		process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
		process.chdir(cwd);
		// The share stops where it opens the copy it found, before it reads or uploads anything; any request fails.
		const stop = new Error("the test stops the share where it opens the session");
		const opened = vi.spyOn(SessionManager, "open").mockImplementation(async () => {
			throw stop;
		});
		const uploads = vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
			throw new Error("network is off in this test");
		}) as unknown as typeof fetch);
		try {
			const shared = new Share([ID], { bin: "omp", version: "0.0.0-test", commands: new Map() }).run();
			await expect(shared).rejects.toBe(stop);
			expect(opened.mock.calls.map(([file]) => file)).toEqual([other]);
			expect(uploads).not.toHaveBeenCalled();
		} finally {
			process.chdir(previous.cwd);
			for (const name of ["OMP_SESSION_STORAGE", "OMP_SESSION_SQL_DSN_FILE"] as const) {
				if (previous[name] === undefined) delete process.env[name];
				else process.env[name] = previous[name];
			}
			setDefaultSessionStorage(previous.storage);
		}
	}, 30_000);
});

describe("15 and 16. ACP session/load, session/resume and session/fork", () => {
	it("each open the newer copy", async () => {
		const { storage, cwd, other } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS);
		const switched: string[] = [];
		// Each session the agent makes refuses the switch, so the test sees the file without opening a session.
		const acp = new AcpAgent(
			{} as AgentSideConnection,
			async () =>
				({
					switchSession: async (sessionPath: string) => {
						switched.push(sessionPath);
						return false;
					},
					dispose: async () => {},
				}) as never,
		);
		const request = { sessionId: ID, cwd, mcpServers: [] };
		await withDefaultStorage(storage, async () => {
			for (const call of [
				() => acp.loadSession(request),
				() => acp.resumeSession(request),
				() => acp.unstable_forkSession(request),
			]) {
				await expect(call()).rejects.toThrow(/cancelled/);
			}
		});
		expect(switched).toEqual([other, other, other]);
	}, 30_000);
});

describe("17. archived copies (`gc --archive`)", () => {
	/** `content` stored as a `gc --archive` copy named `name` under the archive's `project` directory. */
	function archive(project: string, name: string, content: string): string {
		const file = path.join(getArchivedSessionsDir(), project, `${name}.gz`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, Bun.gzipSync(Buffer.from(content)));
		return file;
	}

	it("a resume opens an archive newer than the live copy it found", async () => {
		const storage = new FileSessionStorage();
		const cwd = madeDir("role-archive");
		const local = path.join(await computeDefaultSessionDirAsync(cwd, storage), FILE_NAME);
		const archived = archive("--archived-project--", FILE_NAME, transcript(madeDir("archived-project"), NEWER_TURNS));
		fs.mkdirSync(path.dirname(local), { recursive: true });
		fs.writeFileSync(local, transcript(cwd, OLDER_TURNS, {}, LOCAL_EXIT));
		const match = await resolveResumableSession(ID, cwd, undefined, storage);
		expect({ path: match?.session.path, scope: match?.scope }).toEqual({ path: archived, scope: "archive" });
	});

	it("of two archives, a resume opens the one with the newer turn, whatever their names", async () => {
		const storage = new FileSessionStorage();
		const cwd = madeDir("role-archives");
		const newer = archive("--project-a--", FILE_NAME, transcript(madeDir("project-a"), NEWER_TURNS));
		// The later name: the archive a lookup by name takes first.
		archive(
			"--project-b--",
			`2026-12-25T00-38-45-664Z_${ID}.jsonl`,
			transcript(madeDir("project-b"), OLDER_TURNS, {}, LOCAL_EXIT),
		);
		expect((await resolveResumableSession(ID, cwd, undefined, storage))?.session.path).toBe(newer);
	});

	it("a resume opens a stored copy newer than the archive it found", async () => {
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const cwd = madeDir("role-archive-sql");
		archive("--archived-project--", FILE_NAME, transcript(cwd, OLDER_TURNS, {}, LOCAL_EXIT));
		// The only copy in the store is a pod's: outside this machine's sessions root, so the lookup finds the archive.
		const pod = podPath(FILE_NAME);
		await store(storage, [[pod, transcript(madeDir("pod-work"), NEWER_TURNS)]]);
		expect((await resolveResumableSession(ID, cwd, undefined, storage))?.session.path).toBe(pod);
	});

	it("the log line of a lookup names an archive it could not read as unread", async () => {
		const storage = new FileSessionStorage();
		const cwd = madeDir("role-archive-damaged");
		const local = path.join(await computeDefaultSessionDirAsync(cwd, storage), FILE_NAME);
		await store(storage, [[local, transcript(cwd, OLDER_TURNS, {}, LOCAL_EXIT)]]);
		const damaged = archive("--archived-project--", FILE_NAME, "");
		fs.writeFileSync(damaged, "no gzip member");
		expect(await copyLines(() => lookup(ID, cwd, storage))).toEqual([
			{
				opened: local,
				copies: [
					{ path: local, lastEntry: "2026-12-24T19:46:01.000Z" },
					{ path: damaged, lastEntry: "unread" },
				],
			},
		]);
	});
});

describe("the copies a lookup follows continuations through", () => {
	it("a prefix resume opens the newer copy of the continuation the local copy went on in", async () => {
		for (const original of ["no other copy", "a newer other copy"] as const) {
			const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
			const cwd = madeDir("role-continued");
			const dir = await computeDefaultSessionDirAsync(cwd, storage);
			const podContinued = podPath(CONTINUED_NAME);
			const files: Array<readonly [string, string]> = [
				[podContinued, continued(madeDir("pod-work"), POD_CONTINUED)],
			];
			if (original === "a newer other copy")
				files.push([podPath(FILE_NAME), transcript(madeDir("pod-work"), OLDER_TURNS)]);
			files.push(
				[path.join(dir, FILE_NAME), transcript(cwd, OLDER_TURNS.slice(0, 1))],
				[path.join(dir, CONTINUED_NAME), continued(cwd, LOCAL_CONTINUED, LOCAL_EXIT)],
			);
			await store(storage, files);
			const target = await withDefaultStorage(storage, () => resolveResumeTarget(ID.slice(0, 13), cwd));
			expect(target?.session.path, original).toBe(podContinued);
		}
	});

	it("follows a file named for one session that holds another to the named session's continuation", async () => {
		const named = "legacy-named-t188";
		const held = "legacy-held-t188";
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const cwd = madeDir("role-replaced");
		const dir = await computeDefaultSessionDirAsync(cwd, storage);
		const continuation = path.join(dir, "2026-12-25T00-00-00-000Z_legacy-continued-t188.jsonl");
		await store(storage, [
			// A later copy of the session the named file holds now: not a copy of the conversation the name records.
			[
				podPath(`2026-12-24T00-38-45-664Z_${held}.jsonl`),
				transcript(madeDir("pod-work"), NEWER_TURNS, { id: held }),
			],
			[
				path.join(dir, `2026-12-24T00-38-45-664Z_${named}.jsonl`),
				transcript(cwd, OLDER_TURNS.slice(0, 1), { id: held }),
			],
			[
				continuation,
				transcript(cwd, [OLDER_TURNS[0], "2026-12-24T20:00:00.000Z"], {
					id: "legacy-continued-t188",
					timestamp: "2026-12-24T19:00:30.000Z",
					parentSession: named,
					continuationOf: named,
				}),
			],
		]);
		const target = await withDefaultStorage(storage, () => resolveResumeTarget(named, cwd));
		expect(target?.session.path).toBe(continuation);
	});
});

describe("a store with no id table (file storage)", () => {
	it("--resume <id> opens the current.jsonl a resume by path went on in, newer than the file named for the id", async () => {
		const storage = new FileSessionStorage();
		const cwd = madeDir("role-file-current");
		const dir = await computeDefaultSessionDirAsync(cwd, storage);
		const current = path.join(dir, "current.jsonl");
		await store(storage, [
			[path.join(dir, FILE_NAME), transcript(cwd, OLDER_TURNS)],
			[current, transcript(cwd, NEWER_TURNS)],
		]);
		expect((await launch(["--resume", ID], cwd, storage)).file).toBe(current);
	}, 30_000);

	it("never follows the continuation of a file in the directory that holds another session", async () => {
		const storage = new FileSessionStorage();
		const cwd = madeDir("role-file-other");
		const dir = await computeDefaultSessionDirAsync(cwd, storage);
		const local = path.join(dir, FILE_NAME);
		const otherId = "01a2a57c-0190-7000-8000-000000000190";
		await store(storage, [
			[local, transcript(cwd, OLDER_TURNS)],
			// current.jsonl holds another session, which went on in a file with newer turns.
			[path.join(dir, "current.jsonl"), transcript(cwd, OLDER_TURNS.slice(0, 1), { id: otherId })],
			[
				path.join(dir, `2026-12-25T00-00-00-000Z_${CONTINUED_ID}.jsonl`),
				transcript(cwd, POD_CONTINUED, {
					id: CONTINUED_ID,
					timestamp: "2026-12-24T19:00:30.000Z",
					parentSession: otherId,
					continuationOf: otherId,
				}),
			],
		]);
		const target = await withDefaultStorage(storage, () => resolveResumeTarget(ID.slice(0, 13), cwd));
		expect(target?.session.path).toBe(local);
	});
});

/** {@link resolveResumableSession} of `key`, as the path it found. */
async function lookup(key: string, cwd: string, storage: SessionStorage): Promise<string | undefined> {
	return (await resolveResumableSession(key, cwd, undefined, storage))?.session.path;
}

describe("what makes a copy newer: only real conversation entries of the same session, read in one pass", () => {
	it("weighs copies that begin with their header, as older builds wrote them", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies("another machine's sessions root", [], []);
		const untitled = (dir: string, turns: readonly string[]) => transcript(dir, turns).replace(/^.*\n/, "");
		await store(storage, [
			[other, untitled(madeDir("pod-work"), NEWER_TURNS)],
			[local, untitled(cwd, OLDER_TURNS)],
		]);
		expect(await storage.readText(other)).toStartWith('{"type":"session"');
		expect(await lookup(ID, cwd, storage)).toBe(other);
	});

	it("passes over a copy with no conversation entry, whatever its creation time", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, []);
		await store(storage, [[other, transcript(madeDir("pod-work"), [], { timestamp: "2026-12-25T06:00:00.000Z" })]]);
		expect(await lookup(ID, cwd, storage)).toBe(local);
	});

	it("passes over a `message` record whose message is no object, and a row whose file holds no header", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another machine's sessions root",
			NEWER_TURNS,
			OLDER_TURNS,
		);
		const malformed = JSON.stringify({
			type: "message",
			id: "u9",
			parentId: "u2",
			timestamp: "2026-12-25T04:00:00.000Z",
			message: "not an object",
		});
		await store(storage, [[other, `${transcript(madeDir("pod-work"), OLDER_TURNS)}${malformed}\n`]]);
		// The id table can still name a file that was replaced since; this one now holds the JSON value `null`.
		const stale = podPath(`2026-12-23T00-00-00-000Z_${ID}.jsonl`);
		await store(storage, [[stale, "null\n"]]);
		const withStaleRow = new Proxy(storage, {
			get(target, key) {
				const value = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				if (key !== "findPathsById") return value.bind(target);
				return async (id: string) => [...((await value.call(target, id)) ?? []), { path: stale }];
			},
		});
		expect(await lookup(ID, cwd, withStaleRow)).toBe(local);
	});

	it("counts a turn on a line with white space before it, as a session load reads it", async () => {
		const { storage, cwd, other } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS);
		const lines = transcript(madeDir("pod-work"), NEWER_TURNS).trimEnd().split("\n");
		await store(storage, [[other, `${lines.slice(0, -1).join("\n")}\n\t ${lines.at(-1)}\n`]]);
		const loaded = await SessionManager.open(other, undefined, storage, { suppressBreadcrumb: true });
		try {
			const turns = loaded.getEntries().filter(entry => entry.type === "message").length;
			expect(turns, "the session load reads the indented turn").toBe(NEWER_TURNS.length);
		} finally {
			await loaded.close();
		}
		expect(await lookup(ID, cwd, storage)).toBe(other);
	});

	it("weighs the header and the last entry of one read of each copy", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another project's directory",
			NEWER_TURNS,
			OLDER_TURNS,
		);
		// Right after the first read of the other copy, its file is replaced by another session with a later entry.
		const replacement = transcript(madeDir("other-project"), [...NEWER_TURNS, "2026-12-25T06:00:00.000Z"], {
			id: "01a2a57c-0190-7000-8000-000000000190",
		});
		let replaced = false;
		const replacing = new Proxy(storage, {
			get(target, key) {
				const value = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					const result = value.apply(target, args);
					const firstRead = !replaced && typeof key === "string" && key.startsWith("read") && args[0] === other;
					if (!firstRead || !(result instanceof Promise)) return result;
					replaced = true;
					return result.then(async (read: unknown) => {
						await target.writeText(other, replacement);
						return read;
					});
				};
			},
		});
		expect(await lookup(ID, cwd, replacing)).toBe(local);
		expect(replaced, "the other copy was read").toBe(true);
	});

	it("opens the copy found when its own last entry cannot be read", async () => {
		const { storage, cwd, local } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS);
		// Every read of the found copy's tail fails; a read of its header alone still works.
		const failing = new Proxy(storage, {
			get(target, key) {
				const value = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				if (key !== "readTextSlices") return value.bind(target);
				return (file: string, prefixBytes: number, suffixBytes: number, ...rest: unknown[]) =>
					file === local && suffixBytes > 0
						? Promise.reject(new Error("tail read failed"))
						: value.call(target, file, prefixBytes, suffixBytes, ...rest);
			},
		});
		expect(await lookup(ID, cwd, failing)).toBe(local);
	});

	it("reads windows of at most 1 MiB of a copy that ends in a large record", async () => {
		const { storage, cwd, other } = await storeTwoCopies("another machine's sessions root", OLDER_TURNS, NEWER_TURNS);
		// After its newest turn, the other copy ends with a 4 MiB record that does not move the conversation.
		const trailing = JSON.stringify({
			type: "custom",
			id: "c1",
			parentId: "u3",
			timestamp: "2026-12-25T00:00:00.000Z",
			customType: "t188-padding",
			data: "x".repeat(4 << 20),
		});
		await store(storage, [[other, `${transcript(madeDir("pod-work"), NEWER_TURNS)}${trailing}\n`]]);
		const windows: number[] = [];
		const measuring = new Proxy(storage, {
			get(target, key) {
				const value = Reflect.get(target, key, target);
				if (typeof value !== "function") return value;
				if (key !== "readTextSlices" && key !== "readText") return value.bind(target);
				return (file: string, ...rest: unknown[]) => {
					if (file === other) {
						windows.push(
							key === "readText" ? Number.POSITIVE_INFINITY : Math.max(Number(rest[0]), Number(rest[1])),
						);
					}
					return value.call(target, file, ...rest);
				};
			},
		});
		expect(await lookup(ID, cwd, measuring)).toBe(other);
		expect(windows.length, "the other copy was read").toBeGreaterThan(0);
		expect(Math.max(...windows)).toBeLessThanOrEqual(1 << 20);
	}, 30_000);
});

/** What each line that `run` logs about a session's stored copies says: the copies it names, and the one that opens. */
async function copyLines(run: () => Promise<unknown>): Promise<Array<{ opened: unknown; copies: unknown }>> {
	const info = vi.spyOn(logger, "info");
	await run();
	const lines = info.mock.calls.flatMap(([, context]) =>
		context && "opened" in context ? [{ opened: context.opened, copies: context.copies }] : [],
	);
	info.mockRestore();
	return lines;
}

describe("the log line of a lookup that finds more than one copy", () => {
	const OLDER_END = "2026-12-24T19:46:01.000Z";
	const NEWER_END = "2026-12-24T23:21:14.000Z";
	const older = { turns: OLDER_TURNS, end: OLDER_END };
	const newer = { turns: NEWER_TURNS, end: NEWER_END };
	const id = ["--resume", ID];
	const prefix = ["--resume", ID.slice(0, 13)];
	for (const { start, argv, local, other, opens } of [
		{ start: "--resume <id>", argv: id, local: older, other: newer, opens: "other" },
		{ start: "--session-id <id>", argv: ["--session-id", ID], local: older, other: newer, opens: "other" },
		{ start: "--resume <prefix>", argv: prefix, local: older, other: newer, opens: "other" },
		{ start: "--resume <id> (first copy newest)", argv: id, local: newer, other: older, opens: "local" },
		{ start: "--resume <id> (a tie)", argv: id, local: newer, other: newer, opens: "local" },
	] as const) {
		it(`${start} logs one line: each path, the time of its last conversation entry, and what opened`, async () => {
			const stored = await storeTwoCopies("another project's directory", local.turns, other.turns);
			expect(await copyLines(() => launch([...argv], stored.cwd, stored.storage))).toEqual([
				{
					opened: stored[opens],
					copies: [
						{ path: stored.local, lastEntry: local.end },
						{ path: stored.other, lastEntry: other.end },
					],
				},
			]);
		}, 30_000);
	}

	it("says so of a copy that holds no conversation entry", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies("another project's directory", OLDER_TURNS, []);
		expect(await copyLines(() => lookup(ID, cwd, storage))).toEqual([
			{
				opened: local,
				copies: [
					{ path: local, lastEntry: OLDER_END },
					{ path: other, lastEntry: "none" },
				],
			},
		]);
	});

	it("names the copy found first as unread when its end cannot be read, and as the one that opens", async () => {
		const { storage, cwd, local, other } = await storeTwoCopies(
			"another project's directory",
			OLDER_TURNS,
			NEWER_TURNS,
		);
		const readTextSlices = storage.readTextSlices.bind(storage);
		vi.spyOn(storage, "readTextSlices").mockImplementation((file, prefixBytes, suffixBytes, keepBom) =>
			file === local && suffixBytes > 0
				? Promise.reject(new Error("tail read failed"))
				: readTextSlices(file, prefixBytes, suffixBytes, keepBom),
		);
		expect(await copyLines(() => lookup(ID, cwd, storage))).toEqual([
			{
				opened: local,
				copies: [
					{ path: local, lastEntry: "unread" },
					{ path: other, lastEntry: NEWER_END },
				],
			},
		]);
	});

	/**
	 * A SQL store of `files` whose id table names two files more for {@link ID}, neither a copy of it: one holds
	 * another session, and one is deleted as soon as a lookup has read its row.
	 */
	async function storeWithStaleRows(files: ReadonlyArray<readonly [string, string]>): Promise<SqlSessionStorage> {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const replaced = path.join(getSessionsDir(), "--replaced-project--", "current.jsonl");
		const deleted = path.join(getSessionsDir(), "--deleted-project--", FILE_NAME);
		await store(storage, [
			...files,
			[
				replaced,
				transcript(madeDir("replaced-project"), NEWER_TURNS, { id: "01a2a57c-0190-7000-8000-000000000190" }),
			],
			[deleted, transcript(madeDir("deleted-project"), NEWER_TURNS)],
		]);
		await client`UPDATE omp_session_files_ids SET session_id = ${ID} WHERE path = ${replaced}`;
		const findPathsById = storage.findPathsById.bind(storage);
		vi.spyOn(storage, "findPathsById").mockImplementation(async id => {
			const rows = await findPathsById(id);
			if (rows?.some(row => row.path === deleted)) await storage.unlink(deleted);
			return rows;
		});
		return storage;
	}

	it("neither counts nor names a row whose file holds another session or is gone", async () => {
		const cwd = madeDir("role-stale-rows");
		const local = path.join(await computeDefaultSessionDirAsync(cwd, defaultSessionStorage()), FILE_NAME);
		const other = path.join(getSessionsDir(), "--other-project--", FILE_NAME);
		const storage = await storeWithStaleRows([
			[local, transcript(cwd, OLDER_TURNS)],
			[other, transcript(madeDir("other-project"), OLDER_TURNS)],
		]);
		expect(await copyLines(() => lookup(ID, cwd, storage))).toEqual([
			{
				opened: local,
				copies: [
					{ path: local, lastEntry: OLDER_END },
					{ path: other, lastEntry: OLDER_END },
				],
			},
		]);
	});

	it("logs no such line for one copy of a session, nor for it and the session that continues it", async () => {
		const cwd = madeDir("role-one-copy");
		const dir = await computeDefaultSessionDirAsync(cwd, defaultSessionStorage());
		const local = path.join(dir, FILE_NAME);
		const continuation = path.join(dir, CONTINUED_NAME);
		const only = [local, transcript(cwd, OLDER_TURNS.slice(0, 1))] as const;
		for (const { files, opens } of [
			{ files: [only], opens: local },
			{ files: [only, [continuation, continued(cwd, LOCAL_CONTINUED)] as const], opens: continuation },
		]) {
			const storage = await storeWithStaleRows(files);
			let opened: string | undefined;
			const lines = await copyLines(async () => {
				const target = await withDefaultStorage(storage, () => resolveResumeTarget(ID.slice(0, 13), cwd));
				opened = target?.session.path;
			});
			expect({ opened, lines }).toEqual({ opened: opens, lines: [] });
		}
	});
});
