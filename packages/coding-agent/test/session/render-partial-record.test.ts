/**
 * `omp render` of a session whose last record is only partly written (an append in flight when the render took its
 * copy) reports the record it could not read and exits non-zero, rather than printing the history before it as if
 * that were the whole session. Both stores are checked: a file-backed session and an indexed (SQL) one. On SQL
 * storage whose writes are fenced by key, the copy is written under a lease of its own, so a session another process
 * holds renders too, and the copy and its lease are gone afterwards.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { cliDatabase, ROW_LEASE_BACKENDS, STILL } from "./sql-session-lease-fixture";

const CLI = path.join(import.meta.dir, "..", "..", "src", "cli.ts");

/** A session journal of session `id`: its header, one complete message, and `last` as the bytes of a second message. */
function journalParts(root: string, id = Bun.randomUUIDv7()): { head: string; last: string } {
	const at = new Date().toISOString();
	const head = `${[
		{ type: "session", version: 3, id, timestamp: at, cwd: root },
		{
			type: "message",
			id: "before",
			parentId: null,
			timestamp: at,
			message: { role: "user", content: "RENDER-BEFORE", timestamp: 1 },
		},
	]
		.map(row => JSON.stringify(row))
		.join("\n")}\n`;
	const last = `${JSON.stringify({
		type: "message",
		id: "last",
		parentId: "before",
		timestamp: at,
		message: { role: "user", content: "RENDER-LAST-MESSAGE", timestamp: 2 },
	})}\n`;
	return { head, last };
}

/** What one `omp render` run gave: its exit code, its output and its report (stderr). */
interface RenderResult {
	exit: number;
	output: string;
	error: string;
}

/** `omp render` of `source` under the storage `env` names: its exit code, output and report. */
async function render(cwd: string, source: string, env: Record<string, string | undefined>): Promise<RenderResult> {
	const run = Bun.spawn([process.execPath, CLI, "render", source, "--plain"], {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	const [exit, output, error] = await Promise.all([
		run.exited,
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
	]);
	return { exit, output, error };
}

/**
 * Whether `result` carries render's own report of one record of `source` it could not read: the report names the
 * session, so a failure's stack trace (one through `truncate`, say) does not pass for it.
 */
function reportsOneUnread(result: RenderResult, source: string): boolean {
	return result.error.includes(`${source}: 1 record could not be read and is not shown`);
}

it.each([false, true])(
	"file storage: reports the partial last record (partial: %s)",
	async partial => {
		using root = TempDir.createSync("@render-partial-file-");
		const source = root.join("probe.jsonl");
		const { head, last } = journalParts(root.path());
		await fs.writeFile(source, head);
		const writer = await fs.open(source, "a");
		try {
			const split = last.indexOf("RENDER-LAST") + 4;
			await writer.write(partial ? last.slice(0, split) : last);
			const result = await render(root.path(), source, {
				...process.env,
				OMP_SESSION_STORAGE: "file",
				PI_CODING_AGENT_DIR: root.join("agent"),
				NO_COLOR: "1",
				PI_NO_TITLE: "1",
			});
			if (partial) await writer.write(last.slice(split));
			const reported = reportsOneUnread(result, source);
			console.log({ partial, exit: result.exit, reported, stderr: result.error.slice(-400) });
			if (partial) {
				expect({ reported, exit: result.exit }).toEqual({ reported: true, exit: 1 });
			} else {
				expect({ exit: result.exit, shown: result.output.includes("RENDER-LAST-MESSAGE") }).toEqual({
					exit: 0,
					shown: true,
				});
			}
		} finally {
			await writer.close();
		}
	},
	90_000,
);

it.each([false, true])(
	"indexed storage: reports the partial last record (partial: %s)",
	async partial => {
		using root = TempDir.createSync("@render-partial-sql-");
		const source = path.join(root.join("sessions"), "probe.jsonl");
		const { head, last } = journalParts(root.path());
		const split = last.indexOf("RENDER-LAST") + 4;
		const database = `sqlite://${root.join("sessions.db")}`;
		const dsnFile = root.join("dsn");
		await Bun.write(dsnFile, `${database}\n`);
		const client = new SQL(database);
		try {
			const storage = await SqlSessionStorage.create({ client });
			await storage.writeText(source, head + (partial ? last.slice(0, split) : last));
			await storage.drain();
		} finally {
			await client.end();
		}
		const result = await render(root.path(), source, {
			...process.env,
			OMP_SESSION_STORAGE: "sql",
			OMP_SESSION_SQL_DSN_FILE: dsnFile,
			PI_CODING_AGENT_DIR: root.join("agent"),
			NO_COLOR: "1",
			PI_NO_TITLE: "1",
		});
		const reported = reportsOneUnread(result, source);
		console.log({ partial, exit: result.exit, reported, stderr: result.error.slice(-400) });
		if (partial) {
			expect({ reported, exit: result.exit }).toEqual({ reported: true, exit: 1 });
		} else {
			expect({ exit: result.exit, shown: result.output.includes("RENDER-LAST-MESSAGE") }).toEqual({
				exit: 0,
				shown: true,
			});
		}
	},
	90_000,
);

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`omp render on ${adapter} storage, whose writes are fenced by key`, () => {
		it.each([false, true])(
			"renders a session another process holds, under a lease of the copy's own, and reports the partial last record (partial: %s)",
			async partial => {
				await using db = await cliDatabase(adapter, url ?? "");
				using root = TempDir.createSync("@render-partial-row-");
				const id = Bun.randomUUIDv7();
				const source = path.join(root.join("sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
				const { head, last } = journalParts(root.path(), id);
				const split = last.indexOf("RENDER-LAST") + 4;
				const dsnFile = root.join("dsn");
				await Bun.write(dsnFile, `${db.dsn}\n`);
				// The session is live in another process: its holder claims it and keeps the claim through the render.
				const holder = await SqlSessionStorage.create({ client: db.sql, claims: true, lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, source);
				expect(release).toBeFunction();
				let result: RenderResult;
				let leftover: { copies: string[]; leases: string[] };
				try {
					await holder.writeText(source, head + (partial ? last.slice(0, split) : last));
					await holder.drain();
					result = await render(root.path(), source, {
						...process.env,
						OMP_SESSION_STORAGE: "sql",
						OMP_SESSION_SQL_DSN_FILE: dsnFile,
						PI_CODING_AGENT_DIR: root.join("agent"),
						NO_COLOR: "1",
						PI_NO_TITLE: "1",
					});
					const paths = (await db.sql.unsafe("SELECT path FROM omp_session_files ORDER BY path")) as Array<{
						path: string;
					}>;
					const leases = (await db.sql.unsafe(
						"SELECT session_id FROM omp_session_leases ORDER BY session_id",
					)) as Array<{ session_id: string }>;
					leftover = {
						copies: paths.map(row => String(row.path)).filter(file => file !== source),
						leases: leases.map(row => String(row.session_id)),
					};
				} finally {
					release?.();
					await holder.releaseHeldClaims?.();
					await holder.drain().catch(() => undefined);
				}
				const reported = reportsOneUnread(result, source);
				console.log("RENDER_ROW_LEASE", {
					adapter,
					partial,
					exit: result.exit,
					reported,
					leftover,
					stderrHead: result.error.slice(0, 400),
					stderrTail: result.error.slice(-400),
				});
				if (partial) {
					expect({ reported, exit: result.exit }).toEqual({ reported: true, exit: 1 });
				} else {
					expect({ exit: result.exit, shown: result.output.includes("RENDER-LAST-MESSAGE") }).toEqual({
						exit: 0,
						shown: true,
					});
				}
				// The copy's rows and its lease went with it; the holder's lease is the only one left.
				expect(leftover).toEqual({ copies: [], leases: [id] });
			},
			120_000,
		);
	});
}
