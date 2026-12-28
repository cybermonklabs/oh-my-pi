/**
 * `omp --session-id <id>` opens the session that holds a launcher's id. On a store that takes no ownership lease
 * (Redis) it refuses without an opt-in that covers that session, right after it claims the id: before it asks to
 * move a session whose directory is gone, and before anything is written. `--resume <id>` refuses before that
 * question too. Redis (`OMP_TEST_REDIS_URL`), under a key prefix of each case's own, is the store.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { transcript } from "./sql-session-lease-fixture";

setDefaultTimeout(60_000);

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function refusal(id: string): string {
	return (
		`Session ${id} cannot be resumed: its session store takes no ownership lease, so another omp process could ` +
		`write the same session. To open it anyway, pass --allow-unleased-resume to the command that opens ` +
		`it, or set allowUnleasedResume to true in the RPC command, the ACP request's _meta or the SDK call. ` +
		`Each command that opens a session names the flag in its own help.`
	);
}

/** A stored session on a Redis store of this case's own whose recorded directory is gone, as the default store. */
async function goneDirectorySession() {
	const dir = TempDir.createSync("@omp-leaseless-by-id-");
	cleanups.push(() => dir.remove());
	const client = new RedisClient(REDIS_URL);
	const prefix = `omp-leaseless-by-id:${crypto.randomUUID()}:`;
	const storage = await RedisSessionStorage.create({ client, prefix });
	cleanups.push(async () => {
		await storage.drain().catch(() => undefined);
		await cleanupRedisPrefix(client, prefix);
	});
	const storageBefore = defaultSessionStorage();
	cleanups.push(() => setDefaultSessionStorage(storageBefore));
	setAgentDir(dir.join("agent"));
	cleanups.push(() => setAgentDir(path.join(getConfigRootDir(), "agent")));
	const cwd = dir.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const goneCwd = dir.join("removed-directory");
	const sessionDir = SessionManager.getDefaultSessionDir(goneCwd, undefined, storage);
	const id = Bun.randomUUIDv7();
	const file = path.join(sessionDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	storage.ensureDirSync(sessionDir);
	const before = transcript(id, "stored", goneCwd);
	await storage.writeText(file, before);
	await storage.drain();
	setDefaultSessionStorage(storage);
	const settings = Settings.isolated({ "marketplace.autoUpdate": "off", "compaction.enabled": false });
	return { storage, cwd, sessionDir, id, file, before, settings };
}

async function outcome(promise: Promise<SessionManager | undefined>): Promise<string> {
	return await promise.then(
		manager => {
			if (manager) cleanups.push(() => manager.close());
			return `opened ${manager?.getSessionId()} at ${manager?.getSessionFile()}`;
		},
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
}

describe.skipIf(!REDIS_URL)("a by-id open on a store that takes no ownership lease", () => {
	for (const flag of ["--session-id", "--resume"] as const) {
		it(`${flag} <id> refuses without the opt-in before it asks to move the session or writes anything`, async () => {
			const { storage, cwd, sessionDir, id, file, before, settings } = await goneDirectorySession();
			const asked: string[] = [];
			const refused = await outcome(
				createSessionManager(parseArgs([flag, id, "--session-dir", sessionDir]), cwd, settings, async session => {
					asked.push(session.id);
					return "accepted";
				}),
			);

			expect(refused).toBe(refusal(id));
			expect(asked).toEqual([]);
			expect(await storage.readText(file)).toBe(before);
		});
	}

	it("--session-id <id> with the opt-in for that session asks to move it and opens it", async () => {
		// The control: the same open that covers the session gets to the question, so the refusal above is the
		// store's, not a path that never asks.
		const { cwd, sessionDir, id, settings } = await goneDirectorySession();
		const asked: string[] = [];
		const opened = await outcome(
			createSessionManager(
				parseArgs(["--session-id", id, "--session-dir", sessionDir, `--allow-unleased-resume=${id}`]),
				cwd,
				settings,
				async session => {
					asked.push(session.id);
					return "accepted";
				},
			),
		);

		expect(asked).toEqual([id]);
		expect(opened).toStartWith(`opened ${id} at `);
	});
});

describe.skipIf(!REDIS_URL)("--allow-unleased-resume <id> on a store that takes no ownership lease", () => {
	for (const spaced of [true, false]) {
		const form = spaced ? "--allow-unleased-resume <id>" : "--allow-unleased-resume=<id>";
		it(`${form} naming another session refuses the resume, and is no prompt`, async () => {
			const { storage, cwd, sessionDir, id, file, before, settings } = await goneDirectorySession();
			const other = Bun.randomUUIDv7();
			const flag = spaced ? ["--allow-unleased-resume", other] : [`--allow-unleased-resume=${other}`];
			const parsed = parseArgs(["--resume", file, "--session-dir", sessionDir, ...flag]);
			const result = await outcome(createSessionManager(parsed, cwd, settings, async () => "keep"));

			expect(result).toBe(refusal(id));
			expect({ consent: parsed.allowUnleasedResume, messages: parsed.messages }).toEqual({
				consent: other,
				messages: [],
			});
			expect(await storage.readText(file)).toBe(before);
		});
	}

	it("--allow-unleased-resume <id> naming the session the command resumes opens it", async () => {
		// The control: the spaced id is the consent, so the refusal above is about which session it names.
		const { cwd, sessionDir, id, file, settings } = await goneDirectorySession();
		const parsed = parseArgs(["--resume", file, "--session-dir", sessionDir, "--allow-unleased-resume", id]);
		const result = await outcome(createSessionManager(parsed, cwd, settings, async () => "keep"));

		expect(result).toStartWith(`opened ${id} at `);
		expect(parsed.messages).toEqual([]);
	});
});
