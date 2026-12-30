import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { storageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import { getLogsDir, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import { refusingMysql, refusingPostgres, stopRefusingServers } from "../helpers/refusing-sql-servers";

/**
 * A blob that is a store's first use, on a server that refuses the connection with a message that quotes the
 * pooler's DSN, password and all. The store logs a line for the blob it could not store, with the refusal's codes;
 * the driver's text reaches no message and no log line. With the storage thread on, as it is by default, the store
 * and the logger it calls run on that thread, where no spy on main's logger sees them: these rows read what reached
 * the log files, from where each file ended when the row started, so no row reads another row's lines.
 */

const ID = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e43";
const FILE = `/sessions/p/2026-11-21T08-00-00-000Z_${ID}.jsonl`;
const BLOB_FAILED = "Storing a session blob in the session database failed";
const SENTINEL = "POOLER_DSN_THREAD_LOG_51C2";
const ECHO = `pooler could not connect to postgres://omp:${SENTINEL}@db.example.invalid:5432/sessions`;
const poolers = {
	PostgreSQL: { url: () => refusingPostgres("28P01", ECHO), codes: "ERR_POSTGRES_SERVER_ERROR 28P01" },
	MySQL: { url: () => refusingMysql(1045, "28000", ECHO), codes: "ERR_MYSQL_SERVER_ERROR 28000 1045" },
};
let sequence = 0;

afterEach(async () => {
	stopRefusingServers();
	await storageThreadHost()
		?.shutdown()
		.catch(() => undefined);
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		return toError(err);
	}
	throw new Error("expected a rejection");
}

/** Every string reachable from `value` through own properties (enumerable or not) and causes, to depth 8. */
function deepText(value: unknown, depth = 0, seen = new Set<unknown>()): string {
	if (depth > 8 || value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (typeof value !== "object" && typeof value !== "function") return String(value);
	if (seen.has(value)) return "";
	seen.add(value);
	const out: string[] = [];
	for (const key of Reflect.ownKeys(value as object)) {
		let field: unknown;
		try {
			field = Reflect.get(value as object, key);
		} catch {
			continue;
		}
		out.push(deepText(field, depth + 1, seen));
	}
	return out.join("\n");
}

/** Every file under the logs directory, with its size now. */
function logSizes(): Map<string, number> {
	const sizes = new Map<string, number>();
	const walk = (at: string) => {
		if (!fs.existsSync(at)) return;
		for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
			const full = path.join(at, entry.name);
			if (entry.isDirectory()) walk(full);
			else sizes.set(full, fs.statSync(full).size);
		}
	};
	walk(getLogsDir());
	return sizes;
}

/** What the log files gained since `before`: each file's bytes past the size it had then, a new file's whole. */
function logsSince(before: Map<string, number>): string {
	const out: string[] = [];
	for (const [file, size] of logSizes()) {
		const from = before.get(file) ?? 0;
		if (size <= from) continue;
		const fd = fs.openSync(file, "r");
		try {
			const bytes = Buffer.alloc(size - from);
			fs.readSync(fd, bytes, 0, bytes.length, from);
			out.push(bytes.toString("utf8"));
		} finally {
			fs.closeSync(fd);
		}
	}
	return out.join("\n");
}

describe("a blob that is a store's first use logs the refusal's codes, and no driver text", () => {
	for (const thread of ["1", "0"] as const) {
		for (const [server, pooler] of Object.entries(poolers)) {
			it(`storage thread ${thread === "1" ? "on" : "off"}, ${server}: the log files hold the blob's line, without the pooler's text`, async () => {
				using dir = TempDir.createSync("@omp-first-use-thread-log-");
				const dsnFile = dir.join("dsn");
				await Bun.write(dsnFile, `${pooler.url()}\n`);
				const env = {
					OMP_SESSION_STORAGE: "sql",
					OMP_SESSION_SQL_DSN_FILE: dsnFile,
					OMP_SESSION_STORAGE_THREAD: thread,
				};
				const before = logSizes();
				const storage = await resolveSessionStorage({ settings: Settings.isolated(), env, openOnFirstUse: true });
				const tier = storage.blobTier;
				if (!tier) throw new Error("the store has no blob tier");
				const data = Buffer.from(`an image that is the store's first use ${process.pid} ${sequence++}`);
				const hash = new Bun.SHA256().update(data).digest("hex");
				tier.store(hash, data, "image/png");
				const error = await rejection(tier.reference(FILE, [hash]));
				// The storage thread has written its lines once it has shut down; main's control line comes after.
				await storageThreadHost()
					?.shutdown()
					.catch(() => undefined);
				const control = `FIRST_USE_LOG_CONTROL_${thread}_${server}_${sequence}`;
				logger.warn("first-use log control line", { control });
				const seen = (text: string) => text.includes(control) && text.includes(BLOB_FAILED);
				const deadline = Date.now() + 10_000;
				let logged = logsSince(before);
				while (!seen(logged) && Date.now() < deadline) {
					await Bun.sleep(50);
					logged = logsSince(before);
				}
				const words = `OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, but the session database could not be opened (${pooler.codes})`;
				// The controls: the driver's error held under the refusal quotes the pooler, password and all; and the
				// files this row reads hold main's line and the store's line for the blob, wherever the store ran.
				expect(deepText(error)).toContain(SENTINEL);
				const lines = { control: logged.includes(control), blob: logged.includes(BLOB_FAILED) };
				expect(lines).toEqual({ control: true, blob: true });
				expect(error.message).toStartWith("SqlSessionStorage: session image ");
				expect(error.message).toEndWith(`so no transcript naming it is written yet: ${words}`);
				expect(error.message).not.toContain(SENTINEL);
				expect(Bun.inspect(error, { depth: 8 })).not.toContain(SENTINEL);
				expect(logged).not.toContain(SENTINEL);
			}, 60_000);
		}
	}
});
