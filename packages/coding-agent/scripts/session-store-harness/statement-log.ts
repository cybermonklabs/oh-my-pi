/**
 * The PostgreSQL server log, cut by byte offset around one start, read as the
 * statements one database ran. The harness sets `log_statement = 'all'` on
 * each run's database alone (`ALTER DATABASE … SET`), so only that database's
 * sessions log statements. A line is the run's when its prefix names the
 * database (`db=%d` in `log_line_prefix`) and, once the counting proxy has
 * seen the backends of the run, when its process id is one of them; for a
 * prefix without `db=`, the process id alone decides.
 *
 * The log is streamed, never held whole: a base build's start can log
 * hundreds of thousands of statements on the full fixture.
 */
import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

/** One statement as the log records it: `statement: …` (simple) or `execute <name>: …` (extended). */
export interface LoggedStatement {
	pid: number;
	sql: string;
	params: (string | null)[];
}

/** `2026-12-05 08:50:52.005 UTC [24555] db=postgres LOG:  …`; `db=` is optional. */
const LINE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? \S+ \[(\d+)\] (?:db=(\S*) )?([A-Z]+):  (.*)$/;
const STATEMENT = /^(?:statement|execute [^:]*): ([\s\S]*)$/;
const PARAMETER = /\$(\d+) = (?:'((?:[^']|'')*)'|NULL)/g;

export function logSize(file: string): number {
	return fs.statSync(file).size;
}

function parseParameters(text: string): (string | null)[] {
	const params: (string | null)[] = [];
	for (const match of text.matchAll(PARAMETER)) {
		params[Number(match[1]) - 1] = match[2] === undefined ? null : match[2].replaceAll("''", "'");
	}
	return params;
}

/**
 * Read the log from byte `from` up to byte `to` and hand each statement of
 * `database` (and of a backend in `pids`, when given) to `visit`, with its
 * bound values once its `DETAIL:  Parameters:` line has been read.
 */
export function readStatements(
	file: string,
	range: { from: number; to: number },
	filter: { database: string; pids?: ReadonlySet<number> },
	visit: (statement: LoggedStatement) => void,
): { bytes: number; lines: number } {
	const fd = fs.openSync(file, "r");
	const chunk = Buffer.alloc(4 * 1024 * 1024);
	const decoder = new StringDecoder("utf8");
	let position = range.from;
	let carry = "";
	let lines = 0;
	// The last statement each backend logged, waiting for its parameters; and the entry being read.
	const waiting = new Map<number, LoggedStatement>();
	let entry: { pid: number; db: string | undefined; level: string; text: string } | undefined;
	const byPid = filter.pids !== undefined && filter.pids.size > 0;
	const ours = (pid: number, db: string | undefined) =>
		(db === undefined || db === filter.database) && (byPid ? (filter.pids?.has(pid) ?? false) : db !== undefined);
	const flushEntry = () => {
		if (!entry) return;
		const { pid, db, level, text } = entry;
		entry = undefined;
		if (!ours(pid, db)) return;
		if (level === "LOG") {
			const match = STATEMENT.exec(text);
			if (!match) return;
			const previous = waiting.get(pid);
			if (previous) visit(previous);
			waiting.set(pid, { pid, sql: match[1], params: [] });
		} else if (level === "DETAIL" && text.startsWith("Parameters: ")) {
			const statement = waiting.get(pid);
			if (!statement) return;
			statement.params = parseParameters(text.slice("Parameters: ".length));
			waiting.delete(pid);
			visit(statement);
		}
	};
	const take = (line: string) => {
		lines++;
		const match = LINE.exec(line);
		if (!match) {
			// A continuation of the entry before: a statement or a value with a newline in it.
			if (entry) entry.text += `\n${line}`;
			return;
		}
		flushEntry();
		entry = { pid: Number(match[1]), db: match[2], level: match[3], text: match[4] };
	};
	try {
		while (position < range.to) {
			const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, range.to - position), position);
			if (read === 0) break;
			position += read;
			const text = carry + decoder.write(chunk.subarray(0, read));
			const parts = text.split("\n");
			carry = parts.pop() ?? "";
			for (const line of parts) take(line);
		}
		if (carry) take(carry);
		flushEntry();
		for (const statement of waiting.values()) visit(statement);
	} finally {
		fs.closeSync(fd);
	}
	return { bytes: position - range.from, lines };
}
