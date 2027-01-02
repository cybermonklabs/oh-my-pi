/**
 * A custom `--session-dir` is its own sessions root: its loose transcripts belong to the all-projects picker, and the
 * artifact directory beside a transcript is no project, so a subagent in it is no session. Every store gives the
 * answers the files give. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and
 * `OMP_TEST_SQL_MYSQL_URL` name throwaway databases.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	allProjectsRootFor,
	listAllSessions,
	listAllSessionsForPicker,
	listProjectsByCwd,
	listRecentSessions,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	defaultSessionStorage,
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createFakeRedis } from "../helpers/fake-redis";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const IN_BUCKET = "0198aaaa-0000-7000-8000-000000000001";
const LOOSE = "0198aaaa-0000-7000-8000-000000000002";
const SUBAGENT_OF_LOOSE = "0198aaaa-0000-7000-8000-000000000003";
const LOOSE_ALONE = "0198aaaa-0000-7000-8000-000000000004";

interface Backend {
	name: string;
	available: boolean;
	open(scope: AsyncDisposableStack): Promise<SessionStorage>;
}

const BACKENDS: Backend[] = [
	{ name: "file", available: true, open: async () => new FileSessionStorage() },
	{ name: "memory", available: true, open: async () => new MemorySessionStorage() },
	{ name: "redis", available: true, open: () => RedisSessionStorage.create({ client: createFakeRedis() }) },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({
		name: adapter,
		available: url !== undefined,
		open: async (scope: AsyncDisposableStack) =>
			scope.use(await openLeaseDb(adapter, url ?? "")).open({ claims: false }),
	})),
];

let settingsState: SettingsTestState | undefined;
let previousStorage: SessionStorage;
let dir: TempDir;

beforeEach(() => {
	settingsState = beginSettingsTest();
	previousStorage = defaultSessionStorage();
	dir = TempDir.createSync("@omp-all-projects-root-");
	setAgentDir(dir.join("agent"));
});

afterEach(() => {
	setDefaultSessionStorage(previousStorage);
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	dir.removeSync();
});

function stem(id: string): string {
	return `2026-10-15T00-00-00-000Z_${id}`;
}

async function seed(storage: SessionStorage, root: string): Promise<void> {
	const write = (id: string, cwd: string, ...parents: string[]): Promise<void> =>
		storage
			.writeText(path.join(root, ...parents, `${stem(id)}.jsonl`), transcript(id, `prompt of ${id}`, cwd))
			.then(() => {});
	await write(IN_BUCKET, "/project/a", "--project-a--");
	await write(LOOSE, "/project/b");
	await write(SUBAGENT_OF_LOOSE, "/project/b", stem(LOOSE));
	await write(LOOSE_ALONE, "/project/c");
	await storage.drain();
}

function sortedIds(sessions: ReadonlyArray<{ id: string }>): string[] {
	return sessions.map(session => session.id).sort();
}

async function pickerIds(storage: SessionStorage, sessionDir: string): Promise<string[]> {
	const listing = await listAllSessionsForPicker(storage, new Set(), allProjectsRootFor(sessionDir));
	return sortedIds(await listing.complete);
}

describe("all-projects lists under a custom sessions root", () => {
	for (const { name, available, open } of BACKENDS) {
		it.skipIf(!available)(`list its loose sessions and no subagent of one, on ${name}`, async () => {
			await using scope = new AsyncDisposableStack();
			const storage = await open(scope);
			const root = dir.join("custom");
			await seed(storage, root);

			expect(await pickerIds(storage, root)).toEqual([IN_BUCKET, LOOSE, LOOSE_ALONE]);
			// The other lists walk project directories only.
			expect(sortedIds(await listAllSessions(storage, root))).toEqual([IN_BUCKET]);
			const { projects } = await listProjectsByCwd(storage, new Set(), root);
			expect(projects.map(project => project.cwd)).toEqual(["/project/a"]);
			setDefaultSessionStorage(storage);
			expect(sortedIds(await listRecentSessions({ limit: 10, sessionsRoot: root }))).toEqual([IN_BUCKET]);
		});

		it.skipIf(!available)(`keep a loose transcript of the default store out, on ${name}`, async () => {
			await using scope = new AsyncDisposableStack();
			const storage = await open(scope);
			await seed(storage, getSessionsDir());

			expect(await pickerIds(storage, path.join(getSessionsDir(), "--project-a--"))).toEqual([IN_BUCKET]);
		});

		it.skipIf(!available)(`are empty for a root that holds nothing, on ${name}`, async () => {
			await using scope = new AsyncDisposableStack();
			expect(await pickerIds(await open(scope), dir.join("absent"))).toEqual([]);
		});
	}
});
