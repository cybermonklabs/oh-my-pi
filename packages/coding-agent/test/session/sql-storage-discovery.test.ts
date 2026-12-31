/** SQL-only conversations must be discoverable through session:// and chat mentions without a local bucket. */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseMentionQuery } from "@oh-my-pi/pi-coding-agent/autocomplete/mentions/parse";
import { HistoryMentions } from "@oh-my-pi/pi-coding-agent/autocomplete/mentions/sources/sessions";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SessionProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/session-protocol";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { sessionJsonl, userMessage } from "../helpers/ucodingagen8";

const previousStorage = defaultSessionStorage();
const LOCAL_ID = "01900000-0000-7000-8000-000000000001";
const OTHER_ID = "02900000-0000-7000-8000-000000000002";
const CURRENT_ID = "03900000-0000-7000-8000-000000000003";
let settingsState: SettingsTestState | undefined;
let directory: TempDir;
let client: SQL;
let storage: SqlSessionStorage;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	initTheme();
	directory = TempDir.createSync("@omp-sql-discovery-");
	setAgentDir(directory.join("agent"));
	setDefaultSessionStorage(new FileSessionStorage());
	client = new SQL("sqlite::memory:");
	storage = await SqlSessionStorage.create({ client });
});

afterEach(async () => {
	setDefaultSessionStorage(previousStorage);
	await client.end();
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	directory.removeSync();
});

async function seed(store: SessionStorage, cwd: string, id: string, prompt: string): Promise<string> {
	const file = path.join(sessionDirForCwd(cwd), `2026-09-01T00-00-00_${id}.jsonl`);
	await store.writeText(file, sessionJsonl(id, [{ type: "message", id: "u1", message: userMessage(prompt) }]));
	await store.drain();
	return file;
}

describe("session:// with SQL storage", () => {
	it.each(["default", "caller"] as const)(
		"lists, completes and reads local and cross-project SQL sessions through the %s storage",
		async selection => {
			const cwd = directory.join("project");
			const localFile = await seed(storage, cwd, LOCAL_ID, "SQL local conversation");
			const otherFile = await seed(storage, directory.join("other-project"), OTHER_ID, "SQL other conversation");
			if (selection === "default") setDefaultSessionStorage(storage);
			const context = selection === "caller" ? { cwd, sessionFile: localFile, sessionStorage: storage } : { cwd };
			// The caller case deliberately leaves the process default on file storage.
			await expect(fs.stat(sessionDirForCwd(cwd))).rejects.toMatchObject({ code: "ENOENT" });
			const handler = new SessionProtocolHandler();

			const listing = await handler.resolve(parseInternalUrl("session://"), context);
			expect(listing.content).toContain(LOCAL_ID);
			expect(listing.content).toContain("SQL local conversation");
			expect(listing.content).not.toContain(OTHER_ID);
			expect((await handler.complete("", context)).map(item => item.value)).toEqual([LOCAL_ID]);

			const local = await handler.resolve(parseInternalUrl(`session://${LOCAL_ID.slice(0, 20)}`), context);
			expect(local.sourcePath).toBe(localFile);
			expect(local.content).toContain("SQL local conversation");
			const other = await handler.resolve(parseInternalUrl(`session://${OTHER_ID}`), context);
			expect(other.sourcePath).toBe(otherFile);
			expect(other.content).toContain("SQL other conversation");
		},
	);
});

it("refreshes SQL-only chat mentions, excludes the current session, and discovers another writer's rows", async () => {
	const cwd = directory.join("project");
	await seed(storage, cwd, LOCAL_ID, "SQL past conversation");
	await seed(storage, cwd, CURRENT_ID, "SQL current conversation");
	setDefaultSessionStorage(storage);
	await expect(fs.stat(sessionDirForCwd(cwd))).rejects.toMatchObject({ code: "ENOENT" });
	const mentions = new HistoryMentions({ getCwd: () => cwd, getCurrentSessionId: () => CURRENT_ID });
	const query = parseMentionQuery("@chat:SQL")!;
	const signal = new AbortController().signal;
	await mentions.warm();

	const first = await mentions.queryAsync(query, signal, new Set());
	expect(first?.items.map(item => item.value)).toEqual([`session://${LOCAL_ID}`]);
	expect(first?.items[0]?.label).toBe("SQL past conversation");
	expect(mentions.querySync(query, new Set()).loading).toBe(false);

	const writer = await SqlSessionStorage.create({ client });
	await seed(writer, cwd, OTHER_ID, "SQL newly written conversation");
	const now = Date.now();
	vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
	const refreshed = await mentions.queryAsync(query, signal, new Set());
	expect(refreshed?.items.map(item => item.value).sort()).toEqual([`session://${LOCAL_ID}`, `session://${OTHER_ID}`]);
	expect(refreshed?.items.find(item => item.value === `session://${OTHER_ID}`)?.label).toBe(
		"SQL newly written conversation",
	);
});
