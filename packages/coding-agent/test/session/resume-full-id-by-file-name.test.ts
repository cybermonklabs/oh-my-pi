/**
 * `--resume <full session id>`, and `--session-id` naming a saved session, find the session in the file named for its
 * id or in a file whose name holds no id, and read no file named for another id, however many sessions the projects
 * hold. This project's directory is searched before the others, as before. Only an id that none of those files holds,
 * and any other key, still read the sessions of the directories searched.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { computeDefaultSessionDir } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const LOCAL = "019f1111-0000-7000-8000-000000000001";
const LOCAL_NEIGHBOR = "019f2222-0000-7000-8000-000000000002";
const OTHER = "019f3333-0000-7000-8000-000000000003";
const OTHER_NEIGHBOR = "019f4444-0000-7000-8000-000000000004";
const REPLACEMENT = "019f5555-0000-7000-8000-000000000005";
const NAMED_IN_CAPITALS = "019f6666-0000-7000-8000-0000000000ab";
const ELSEWHERE = "019f7777-0000-7000-8000-000000000007";

describe("resolveResumableSession with a full session id", () => {
	const dirs = useTempAgentDir("omp-resume-full-id-");
	afterEach(() => vi.restoreAllMocks());

	/** The JSONL of a one-prompt session `id` started in `cwd`. */
	function sessionJsonl(id: string, cwd: string): string {
		const header = { type: "session", id, timestamp: "2026-12-01T00:00:00.000Z", cwd };
		const prompt = {
			type: "message",
			id: "u0",
			parentId: null,
			timestamp: "2026-12-01T00:00:01.000Z",
			message: { role: "user", content: "hello", timestamp: 1 },
		};
		return `${JSON.stringify(header)}\n${JSON.stringify(prompt)}\n`;
	}

	/** Writes a one-prompt session `id` of `cwd` in its session directory as `name`, by default the name `id` gets. */
	async function writeSession(cwd: string, id: string, name = `2026-12-01T00-00-00-000Z_${id}.jsonl`) {
		const file = path.join(computeDefaultSessionDir(cwd, new FileSessionStorage()), name);
		await Bun.write(file, sessionJsonl(id, cwd));
		return file;
	}

	/** Two sessions of the test's project and two of another project; their files by session id. */
	async function writeProjects(): Promise<Record<string, string>> {
		const otherCwd = path.join(dirs.dir, "other");
		await fs.mkdir(otherCwd);
		const files: Record<string, string> = {};
		for (const id of [LOCAL, LOCAL_NEIGHBOR]) files[id] = await writeSession(dirs.cwd, id);
		for (const id of [OTHER, OTHER_NEIGHBOR]) files[id] = await writeSession(otherCwd, id);
		return files;
	}

	/** The paths `storage` read content from since this call: one per read, through any of its read methods. */
	function recordReads(storage: FileSessionStorage | MemorySessionStorage): () => string[] {
		const spies = [
			spyOn(storage, "readText"),
			spyOn(storage, "readTextSync"),
			spyOn(storage, "readTextSlices"),
			spyOn(storage, "scanLines"),
		];
		return () => spies.flatMap(spy => spy.mock.calls.map(([file]) => file));
	}

	it.each([
		["this project's session", LOCAL, LOCAL, "local", false],
		["another project's session", OTHER, OTHER, "global", false],
		["another project's session by its id in upper case", OTHER.toUpperCase(), OTHER, "global", false],
		["another project's session from --session-dir with global fallback", OTHER, OTHER, "global", true],
	] as const)("finds %s by reading only its file", async (_name, key, id, scope, fromSessionDir) => {
		const files = await writeProjects();
		const storage = new FileSessionStorage();
		const reads = recordReads(storage);
		const sessionDir = fromSessionDir ? computeDefaultSessionDir(dirs.cwd, storage) : undefined;
		const match = await resolveResumableSession(key, dirs.cwd, sessionDir, storage, {
			allowGlobalFallback: fromSessionDir,
		});
		expect(match).toMatchObject({ scope, session: { id, path: files[id] } });
		expect(reads()).toEqual([files[id]]);
	});

	// The SQL and Redis session stores list by key, matching only `*`, `*.ext` and exact names, as this store does.
	it("finds a session of a key-indexed store by reading only its file", async () => {
		const storage = new MemorySessionStorage();
		const sessionDir = "/sessions/project";
		const [file, neighbor] = [LOCAL, LOCAL_NEIGHBOR].map(id => `${sessionDir}/2026-12-01T00-00-00-000Z_${id}.jsonl`);
		storage.writeTextSync(file, sessionJsonl(LOCAL, "/project"));
		storage.writeTextSync(neighbor, sessionJsonl(LOCAL_NEIGHBOR, "/project"));
		const reads = recordReads(storage);
		const match = await resolveResumableSession(LOCAL, "/project", sessionDir, storage);
		expect(match).toMatchObject({ scope: "local", session: { id: LOCAL, path: file } });
		expect(reads()).toEqual([file]);
	});

	// A session resumed by its path keeps writing `current.jsonl`: this project's copy is taken before another
	// project's, as the full scan takes it.
	it("finds this project's session in a file of another name before another project's file named for it", async () => {
		const files = await writeProjects();
		const current = path.join(path.dirname(files[LOCAL]), "current.jsonl");
		await fs.rename(files[LOCAL], current);
		const olderCopy = await writeSession(path.join(dirs.dir, "other"), LOCAL);
		const older = new Date("2026-12-01T00:00:00.000Z");
		await fs.utimes(olderCopy, older, older);
		const storage = new FileSessionStorage();
		const reads = recordReads(storage);
		const match = await resolveResumableSession(LOCAL, dirs.cwd, undefined, storage);
		expect(match).toMatchObject({ scope: "local", session: { id: LOCAL, path: current } });
		expect(reads()).toEqual([current]);
	});

	// Across the project directories, as in the launch directory, the files named for the id are read before the files
	// whose names hold no id: a project's older file named for it is taken before another project's newer
	// `current.jsonl` holding it, where the full scan took the newest copy.
	it("finds a project's file named for the id before another project's newer file of another name", async () => {
		await writeProjects();
		const projectA = path.join(dirs.dir, "a");
		await fs.mkdir(projectA);
		await writeSession(projectA, ELSEWHERE, "current.jsonl");
		const named = await writeSession(path.join(dirs.dir, "other"), ELSEWHERE);
		const older = new Date("2026-12-01T00:00:00.000Z");
		await fs.utimes(named, older, older);
		const storage = new FileSessionStorage();
		const reads = recordReads(storage);
		const match = await resolveResumableSession(ELSEWHERE, dirs.cwd, undefined, storage);
		expect(match).toMatchObject({ scope: "global", session: { id: ELSEWHERE, path: named } });
		expect(reads()).toEqual([named]);
	});

	it("finds another project's session after reading only this project's file of another name", async () => {
		const files = await writeProjects();
		const current = await writeSession(dirs.cwd, REPLACEMENT, "current.jsonl");
		const storage = new FileSessionStorage();
		const reads = recordReads(storage);
		const match = await resolveResumableSession(OTHER, dirs.cwd, undefined, storage);
		expect(match).toMatchObject({ scope: "global", session: { id: OTHER, path: files[OTHER] } });
		expect(reads()).toEqual([current, files[OTHER]]);
	});

	it("finds another project's session by its id in upper case in the key and its file name", async () => {
		await writeProjects();
		const named = await writeSession(
			path.join(dirs.dir, "other"),
			NAMED_IN_CAPITALS,
			`2026-12-01T00-00-00-000Z_${NAMED_IN_CAPITALS.toUpperCase()}.jsonl`,
		);
		const storage = new FileSessionStorage();
		const reads = recordReads(storage);
		const match = await resolveResumableSession(NAMED_IN_CAPITALS.toUpperCase(), dirs.cwd, undefined, storage);
		expect(match).toMatchObject({ scope: "global", session: { id: NAMED_IN_CAPITALS, path: named } });
		expect(reads()).toEqual([named]);
	});

	it("leaves another project's session unresolved from --session-dir without global fallback", async () => {
		await writeProjects();
		const storage = new FileSessionStorage();
		const sessionDir = computeDefaultSessionDir(dirs.cwd, storage);
		expect(await resolveResumableSession(OTHER, dirs.cwd, sessionDir, storage)).toBeUndefined();
	});

	// Conflict recovery can leave the id's file holding another session, and a session resumed by its path keeps
	// writing a file of another name: each resolves to the session the full scan finds, in this project first.
	it.each([
		[
			"to the file named for it when that file holds another session",
			async (files: Record<string, string>) => {
				await writeSession(dirs.cwd, REPLACEMENT, path.basename(files[LOCAL]));
				return { id: REPLACEMENT, path: files[LOCAL] };
			},
		],
		[
			"to the file named for it when that file holds another session and another project holds the id",
			async (files: Record<string, string>) => {
				await writeSession(dirs.cwd, REPLACEMENT, path.basename(files[LOCAL]));
				await writeSession(path.join(dirs.dir, "other"), LOCAL);
				return { id: REPLACEMENT, path: files[LOCAL] };
			},
		],
		[
			"to its session when a file of another name holds it",
			async (files: Record<string, string>) => {
				const renamed = path.join(path.dirname(files[LOCAL]), "current.jsonl");
				await fs.rename(files[LOCAL], renamed);
				return { id: LOCAL, path: renamed };
			},
		],
	])("still resolves the id %s", async (_name, arrange) => {
		const expected = await arrange(await writeProjects());
		const match = await resolveResumableSession(LOCAL, dirs.cwd, undefined, new FileSessionStorage());
		expect(match).toMatchObject({ scope: "local", session: expected });
	});

	it("still resolves an id prefix of another project's session", async () => {
		const files = await writeProjects();
		const match = await resolveResumableSession(OTHER.slice(0, 8), dirs.cwd, undefined, new FileSessionStorage());
		expect(match).toMatchObject({ scope: "global", session: { id: OTHER, path: files[OTHER] } });
	});
});
