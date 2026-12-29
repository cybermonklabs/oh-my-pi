// The maker of the session files for the test of 84e6630aa6e0, from the measurement kit of the commit's author
// (INFRA-8609). Only its `make` mode is used here: the probe reads the running program, not this class.
// Throwaway measurement (OmpRepairs, INFRA-8609): what one appended entry costs in a session of N entries.
// usage: bun zz-bench.ts make <dir> <n>  |  bun zz-bench.ts run <name> <file> <shape>
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const [mode, first, second, third] = process.argv.slice(2);
const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
const reply = (content: string, timestamp: number) => ({ ...createAssistantMessage(content), timestamp });

async function make(dir: string, n: number): Promise<void> {
	fs.mkdirSync(dir, { recursive: true });
	const manager = SessionManager.create(dir, dir);
	const ids = [
		manager.appendMessage(user("Text of a user message", 1)),
		manager.appendMessage(reply("Text of a reply", 2)),
		manager.appendCustomEntry("record", { value: 1 }),
	];
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("no session file");
	await manager.close();
	const lines = fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line.trim() !== "")
		.map(line => JSON.parse(line));
	const head = lines.filter(line => !ids.includes(line.id));
	const [userLine, replyLine, recordLine] = ids.map(id => lines.find(line => line.id === id));
	if (!userLine || !replyLine || !recordLine) throw new Error("a template entry is missing");
	const id = (i: number) => (0x10000000 + i).toString(16);
	const write = (name: string, body: (put: (kind: "user" | "reply" | "record", i: number, parent: number | null) => void) => void) => {
		const out = fs.openSync(path.join(dir, `${name}.jsonl`), "w");
		let buffer: string[] = head.map(line => JSON.stringify(line));
		let count = 0;
		const flush = () => {
			if (buffer.length > 0) fs.writeSync(out, `${buffer.join("\n")}\n`);
			buffer = [];
		};
		body((kind, i, parent) => {
			const from = kind === "user" ? userLine : kind === "reply" ? replyLine : recordLine;
			const entry = { ...from, id: id(i), parentId: parent === null ? null : id(parent) };
			if (kind !== "record") entry.message = { ...from.message, timestamp: 1000 + i };
			buffer.push(JSON.stringify(entry));
			count++;
			if (buffer.length >= 5000) flush();
		});
		flush();
		fs.closeSync(out);
		console.log(`made ${name}: ${count} entries, ${fs.statSync(path.join(dir, `${name}.jsonl`)).size >> 20} MiB, head lines ${head.length}`);
	};
	const other = (i: number) => (i % 2 === 0 ? ("reply" as const) : ("record" as const));
	// A user message every 100 entries.
	write("ordinary", put => {
		for (let i = 0; i < n; i++) put(i % 100 === 0 ? "user" : other(i), i, i === 0 ? null : i - 1);
	});
	// One user message, then no other.
	write("alone", put => {
		for (let i = 0; i < n; i++) put(i === 0 ? "user" : other(i), i, i === 0 ? null : i - 1);
	});
	// As "alone", each entry with a sibling written right after it; the file ends on a short branch from the root.
	write("siblings", put => {
		put("user", 0, null);
		for (let i = 1; i < n; i++) {
			put(other(i), i, i - 1);
			put("record", n + i, i - 1);
		}
		put("user", 2 * n, 0);
		put("reply", 2 * n + 1, 2 * n);
	});
	fs.rmSync(file, { force: true });
}

async function run(name: string, file: string, shape: string): Promise<void> {
	const n = Number(process.env.PK_N ?? "330000");
	const id = (i: number) => (0x10000000 + i).toString(16);
	let rebuildMs = 0;
	let rebuilds = 0;
	const rebuild = SessionEntryIndex.prototype.rebuild;
	SessionEntryIndex.prototype.rebuild = function (...args: Parameters<typeof rebuild>) {
		const start = performance.now();
		rebuild.apply(this, args);
		rebuildMs += performance.now() - start;
		rebuilds++;
	};
	const opening = performance.now();
	const manager = await SessionManager.open(file, path.dirname(file));
	const openMs = performance.now() - opening;
	SessionEntryIndex.prototype.rebuild = rebuild;
	const entries = manager.getEntries();
	console.log(`B ${name} ${shape} | open | total ${openMs.toFixed(1)} index ${rebuilds > 0 ? rebuildMs.toFixed(1) : "UNKNOWN"} | rebuilds ${rebuilds}, entries ${entries.length}`);
	if (process.env.PK_REBUILD === "1") {
		const index = new SessionEntryIndex();
		const start = performance.now();
		index.rebuild(entries);
		console.log(`B ${name} ${shape} | rebuild alone | total ${(performance.now() - start).toFixed(1)} index 0 | entries ${entries.length}`);
	}

	let insertMs = 0;
	let inserts = 0;
	const insert = SessionEntryIndex.prototype.insert;
	SessionEntryIndex.prototype.insert = function (...args: Parameters<typeof insert>) {
		const start = performance.now();
		insert.apply(this, args);
		insertMs += performance.now() - start;
		inserts++;
	};
	let clock = 10_000_000;
	const one = async (label: string, step: () => unknown) => {
		await manager.flush();
		await Bun.sleep(2);
		insertMs = 0;
		inserts = 0;
		const start = performance.now();
		step();
		const total = performance.now() - start;
		console.log(`B ${name} ${shape} | ${label} | total ${total.toFixed(2)} index ${insertMs.toFixed(2)} | inserts ${inserts}`);
	};
	if (shape === "ordinary") {
		await one("2 first user message after opening", () => manager.appendMessage(user("First", ++clock)));
		await one("next user message", () => manager.appendMessage(user("Next", ++clock)));
		await one("1 assistant message", () => manager.appendMessage(reply("Reply", ++clock)));
		await one("1b assistant message again", () => manager.appendMessage(reply("Reply", ++clock)));
	} else if (shape === "alone") {
		await one("1 assistant message", () => manager.appendMessage(reply("Reply", ++clock)));
		await one("3 user message after N entries without one", () => manager.appendMessage(user("First", ++clock)));
		await one("3b next user message", () => manager.appendMessage(user("Next", ++clock)));
	} else if (shape === "siblings") {
		manager.branch(id(n - 1));
		await one("4 first user message after the change of branch", () => manager.appendMessage(user("First", ++clock)));
		await one("4b next user message", () => manager.appendMessage(user("Next", ++clock)));
	} else if (shape === "parents") {
		// Entries under older parents; the leaf stays where it is.
		for (let k = 0; k < 10; k++) {
			await one(`5 same old parent, ${k === 0 ? "1st" : "2nd to 10th"}`, () => manager.appendMessageToBranch(reply("Aside", ++clock), id(10)));
		}
		for (let k = 0; k < 10; k++) {
			await one("5b ten different old parents, each", () => manager.appendMessageToBranch(reply("Aside", ++clock), id(20 + k)));
		}
		for (let k = 0; k < 10; k++) {
			await one("5c ten different parents 500 entries back, each", () => manager.appendMessageToBranch(reply("Aside", ++clock), id(n - 500 + k)));
		}
	}
	await manager.flush();
	await manager.close();
}

if (mode === "make" && first && second) await make(first, Number(second));
else if (mode === "run" && first && second && third) await run(first, second, third);
else throw new Error("usage: make <dir> <n> | run <name> <file> <shape>");
process.exit(0);
