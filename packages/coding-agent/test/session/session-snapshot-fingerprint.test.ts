/**
 * A fail-closed open (`SessionManager.open` with `throwIfMissing`) adopts the snapshot it parsed only while the store
 * still holds what that parse read: the stored bytes and the title SQL and Redis storage keep beside them, which the
 * display reads lay over the first 256 stored bytes. Its fingerprint (`sessionSnapshotFingerprint`, a load's
 * `sourceFingerprint`) stays equal while neither changes, and changes when another store rewrites a stored header the
 * title slot hides, which leaves the display bytes (`sessionContentDigest`) as they were, or updates the title alone.
 * SQLite always; PostgreSQL (with an en_US.UTF-8 and a C database), MySQL and Redis when `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_POSTGRES_C_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway ones.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	loadSessionFile,
	sessionContentDigest,
	sessionSnapshotFingerprint,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

const X = "06a6fb00-6666-7000-8000-000000000006";
const Y = "07b7fc00-7777-7000-8000-000000000007";
const Z = "08c8fd00-8888-7000-8000-000000000008";

const STORES = [
	["sqlite", "sqlite"],
	["postgres", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["postgres C", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
	["mysql", process.env.OMP_TEST_SQL_MYSQL_URL],
	["redis", process.env.OMP_TEST_REDIS_URL],
] as const;

function header(id: string, pad = ""): string {
	const line = { type: "session", version: 3, id, cwd: "/", timestamp: "2026-12-06T00:00:00.000Z", pad };
	return `${JSON.stringify(line)}\n`;
}

/** Two stores of `kind` on one backend: the writer stands for another process, the reader for the open. */
async function openStores(
	scope: AsyncDisposableStack,
	kind: (typeof STORES)[number][0],
	url: string,
): Promise<{ writer: SessionStorage; reader: SessionStorage; file: string }> {
	const tmp = scope.adopt(TempDir.createSync("@omp-snapshot-fingerprint-"), dir => dir.remove());
	useAgentDir(scope, tmp.join("agent"));
	const file = path.join(tmp.join("sessions"), "current.jsonl");
	if (kind === "redis") {
		const prefix = `omp-test:snapshot-fingerprint:${crypto.randomUUID()}:`;
		const writerClient = new RedisClient(url);
		const readerClient = new RedisClient(url);
		scope.defer(async () => {
			try {
				const keys = (await writerClient.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await writerClient.send("DEL", keys);
			} finally {
				writerClient.close();
				readerClient.close();
			}
		});
		return {
			writer: await RedisSessionStorage.create({ client: writerClient, prefix }),
			reader: await RedisSessionStorage.create({ client: readerClient, prefix }),
			file,
		};
	}
	const db = scope.use(await openLeaseDb(kind === "postgres C" ? "postgres" : kind, url));
	return { writer: await db.open({ claims: false }), reader: await db.open({ claims: false }), file };
}

for (const [kind, url] of STORES) {
	// If this regresses, `--resume <path>` adopts the header it parsed after another process changed the stored header
	// under the title slot or changed the title alone, or parses every unchanged titled session a second time.
	it.skipIf(!url)(
		`fingerprints the stored bytes and the title a load parses, beyond the display bytes, on ${kind}`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { writer, reader, file } = await openStores(scope, kind, url ?? "");
			// A short title line and the stored header end at byte 256, so the display slot covers the whole header.
			const title = `${JSON.stringify({ type: "title", v: 1, title: "t", updatedAt: "now", pad: "" })}\n`;
			const pad = "p".repeat(256 - Buffer.byteLength(title + header(X)));
			expect(Buffer.byteLength(title + header(X, pad))).toBe(256);
			await writer.writeText(file, title + header(X, pad) + header(Z));
			await reader.refresh?.();

			const loaded = await loadSessionFile(file, reader, { digest: true });
			const unchanged = await sessionSnapshotFingerprint(file, reader);
			const shown = await sessionContentDigest(file, reader);
			await writer.writeText(file, title + header(Y, pad) + header(Z));
			const hidden = await sessionSnapshotFingerprint(file, reader);
			const shownAfterHidden = await sessionContentDigest(file, reader);
			await writer.updateSessionTitle(file, { title: "renamed", source: "user", updatedAt: "later" });
			const retitled = await sessionSnapshotFingerprint(file, reader);

			expect({
				parsed: loaded.entries[0]?.id,
				sameWhileUnchanged: unchanged === loaded.sourceFingerprint,
				displayKeptOverHiddenHeader: shownAfterHidden === shown,
				hiddenHeaderChanges: hidden !== unchanged,
				titleChanges: retitled !== hidden,
			}).toEqual({
				parsed: X,
				sameWhileUnchanged: true,
				displayKeptOverHiddenHeader: true,
				hiddenHeaderChanges: true,
				titleChanges: true,
			});
		},
		60_000,
	);
}
