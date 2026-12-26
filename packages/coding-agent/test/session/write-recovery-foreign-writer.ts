/**
 * The other writer of `write-recovery-read-error.test.ts`, as its own process: a build that takes no ownership
 * lease, as an older omp or an external tool is. One command per run, given as one JSON argument:
 *
 * - `{ op: "replace", file, text }`: write `text` over the journal, whole.
 * - `{ op: "append", file, line }`: add `line` after the journal's last line.
 * - `{ op: "edit", file, entryId, content }`: rewrite the journal with the user turn `entryId` holding `content`.
 *
 * With `url` and `table` the journal is a row of a SQL session store, opened with `claims: false`; without them it
 * is a file. The process writes `{"ok":true,"bytes":<the journal's size>}` to stdout and exits.
 */
import * as fs from "node:fs";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

interface Work {
	op: "replace" | "append" | "edit";
	file: string;
	text?: string;
	line?: string;
	entryId?: string;
	content?: string;
	url?: string;
	table?: string;
	adapter?: "sqlite" | "postgres" | "mysql";
}

/** The journal's text after `work`, from its text before it. */
function edited(work: Work, before: string): string {
	if (work.op === "replace") return work.text ?? "";
	if (work.op === "append")
		return before.endsWith("\n") || before.length === 0 ? before + work.line : `${before}\n${work.line}`;
	return `${before
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => {
			const record: unknown = JSON.parse(line);
			if (
				typeof record !== "object" ||
				record === null ||
				!("id" in record) ||
				record.id !== work.entryId ||
				!("message" in record) ||
				typeof record.message !== "object" ||
				record.message === null
			) {
				return line;
			}
			return JSON.stringify({ ...record, message: { ...record.message, content: work.content } });
		})
		.join("\n")}\n`;
}

const work = JSON.parse(process.argv[2] ?? "{}") as Work;
let bytes: number;
if (work.url) {
	const client = new SQL(work.url);
	const storage = await SqlSessionStorage.create({
		client,
		table: work.table,
		adapter: work.adapter,
		claims: false,
	});
	const text = edited(work, await storage.readText(work.file).catch(() => ""));
	await storage.writeText(work.file, text);
	await storage.drain();
	bytes = Buffer.byteLength(text, "utf8");
	await client.end();
} else {
	const text = edited(work, fs.existsSync(work.file) ? fs.readFileSync(work.file, "utf8") : "");
	fs.writeFileSync(work.file, text);
	bytes = Buffer.byteLength(text, "utf8");
}
process.stdout.write(`${JSON.stringify({ ok: true, bytes })}\n`);
