/**
 * Under `session.storage: sql` a sound a transcript names is in the blob table as an image is, so a session resumed on
 * another machine gets it back, and `omp gc --blobs` keeps it, from the transcripts and from the references alone.
 * SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway
 * databases.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { persistedEntryText } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { getBlobsDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb } from "./session/sql-session-lease-fixture";

/** Long enough for persistence to put it in the blob store. */
const SOUND = Buffer.alloc(4096, 9);
const UNNAMED_SOUND = Buffer.alloc(4096, 3);
const DAY_MS = 86_400_000;

let root: string;
let settingsState: SettingsTestState | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-sql-audio-"));
	spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

function sha256(data: Buffer): string {
	return new Bun.SHA256().update(data).digest("hex");
}

describe("omp gc --blobs and audio under SQL session storage", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const marked of [false, true]) {
			test.skipIf(!url)(
				`keeps a sound a transcript names and drops another, marked=${marked}, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await db.open({ claims: false });
					const blobsDir = getBlobsDir(root);
					const entry: SessionMessageEntry = {
						type: "message",
						id: "m1",
						parentId: null,
						timestamp: "2026-12-05T00:00:01.000Z",
						message: {
							role: "user",
							content: [{ type: "audio", data: SOUND.toString("base64"), mimeType: "audio/wav" }],
							timestamp: 1,
						},
					};
					const header = JSON.stringify({
						type: "session",
						version: 3,
						id: "sound",
						timestamp: "2026-12-05T00:00:00.000Z",
						cwd: root,
					});
					const line = persistedEntryText(entry, new BlobStore(blobsDir, store.blobTier)).trimEnd();
					expect(line).toContain(`blob:sha256:${sha256(SOUND)}`);
					await store.writeText(
						path.join(getSessionsDir(root), "--project--", "2026-12-05T00-00-00-000Z_sound.jsonl"),
						`${header}\n${line}\n`,
					);
					store.blobTier.store(sha256(UNNAMED_SOUND), UNNAMED_SOUND, "audio/wav");
					await store.drain();

					const rows = async (): Promise<string[]> =>
						(await db.sql(`SELECT sha256, mime_type FROM ${db.table}_blobs`))
							.map(row => `${String(row.sha256)} ${String(row.mime_type)}`)
							.sort();
					expect(await rows()).toEqual(
						[`${sha256(SOUND)} audio/wav`, `${sha256(UNNAMED_SOUND)} audio/wav`].sort(),
					);

					// Past the sweep's write grace, in the table and on disk.
					await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [Date.now() - DAY_MS]);
					const old = new Date(Date.now() - DAY_MS);
					const local = path.join(blobsDir, sha256(SOUND));
					await fs.utimes(local, old, old);
					spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
					if (marked) await runGcCommand({ flags: { agentDir: root, blobs: true, backfillRefs: true } });

					const { blobs } = await runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } });

					expect(blobs?.errors).toEqual([]);
					expect(blobs?.fromReferences).toBe(marked ? true : undefined);
					expect(await rows()).toEqual([`${sha256(SOUND)} audio/wav`]);
					expect(await Bun.file(local).exists()).toBe(true);
				},
			);
		}
	}
});
