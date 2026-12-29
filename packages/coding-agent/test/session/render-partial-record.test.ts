/**
 * `omp render` of a session whose last record is only partly written (an append in flight when the render took its
 * copy) reports the record it could not read and exits non-zero, rather than printing the history before it as if
 * that were the whole session. Both stores are checked: a file-backed session and an indexed (SQL) one.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

const CLI = path.join(import.meta.dir, "..", "..", "src", "cli.ts");

/** A session journal: its header, one complete message, and `last` as the bytes of a second message. */
function journalParts(root: string): { head: string; last: string } {
	const at = new Date().toISOString();
	const head = `${[
		{ type: "session", version: 3, id: Bun.randomUUIDv7(), timestamp: at, cwd: root },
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

/** `omp render` of `source` under the storage `env` names: its exit code, output and report. */
async function render(cwd: string, source: string, env: Record<string, string | undefined>) {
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
			const reported = /could not be read|malformed|truncat|incomplete/i.test(result.error);
			console.log({ partial, exit: result.exit, reported, stderr: result.error.slice(-400) });
			if (partial) {
				expect({ reported, zero: result.exit === 0 }).toEqual({ reported: true, zero: false });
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
		const reported = /could not be read|malformed|truncat|incomplete/i.test(result.error);
		console.log({ partial, exit: result.exit, reported, stderr: result.error.slice(-400) });
		if (partial) {
			expect({ reported, zero: result.exit === 0 }).toEqual({ reported: true, zero: false });
		} else {
			expect({ exit: result.exit, shown: result.output.includes("RENDER-LAST-MESSAGE") }).toEqual({
				exit: 0,
				shown: true,
			});
		}
	},
	90_000,
);
