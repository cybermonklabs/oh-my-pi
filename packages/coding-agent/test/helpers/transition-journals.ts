/**
 * Journals and readers for session transition tests: conversations told apart by marker texts, journals written the
 * way a session writes them, gates the code under test passes, and what a reader finds for the main agent.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { INTERRUPTED_TURN_ERROR, SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

/** The texts that tell the conversations apart: A's two turns, B's turn, C's turn, and a /btw question and answer. */
export const A_ROOT = "MARK_A_ROOT";
export const A_LATER = "MARK_A_LATER";
export const B_TEXT = "MARK_B_TEXT";
export const BTW_QUESTION = "MARK_BTW_QUESTION";
export const BTW_ANSWER = "MARK_BTW_ANSWER";
export const C_TEXT = "MARK_C_TEXT";
const MARKS = [A_ROOT, A_LATER, B_TEXT, BTW_QUESTION, BTW_ANSWER, C_TEXT];

/** The conversation A runs: both its turns. */
export const A_WHOLE = [A_ROOT, A_LATER];

/** The marks `value` (text, or messages as JSON) holds, in {@link MARKS} order. */
export function marksIn(value: unknown): string[] {
	const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
	return MARKS.filter(mark => text.includes(mark));
}

/**
 * A journal at `<dir>/main.jsonl`, recorded in `cwd`, with one user turn per text. `interrupted` ends it as a process
 * that stopped during its last turn leaves it: the turn has no reply, and a signal exit record follows it, so a session
 * that resumes it writes the turn's abort record first.
 */
export async function writeJournal(
	dir: string,
	cwd: string,
	texts: readonly string[],
	options?: { interrupted?: boolean },
): Promise<string> {
	fs.mkdirSync(dir, { recursive: true });
	const manager = SessionManager.create(cwd, dir, new FileSessionStorage());
	await manager.ensureOnDisk();
	manager.appendSessionInit({ systemPrompt: ["binding prompt"], task: "binding task", tools: ["read"] });
	for (const text of texts) manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	if (options?.interrupted) {
		const exit = { reason: "sigterm", kind: "signal", recordedAt: new Date().toISOString() };
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, exit);
	}
	const created = manager.getSessionFile();
	if (!created) throw new Error("Expected a persisted session file");
	await manager.close();
	const target = path.join(dir, "main.jsonl");
	fs.renameSync(created, target);
	return target;
}

/** What a journal on disk holds: its conversation, its model change records, and its interrupted-turn abort records. */
export interface JournalRecords {
	marks: string[];
	modelChanges: string[];
	aborts: number;
}

export async function journalRecords(file: string): Promise<JournalRecords> {
	const records: JournalRecords = { marks: [], modelChanges: [], aborts: 0 };
	const text = await Bun.file(file).text();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const entry = JSON.parse(line) as {
			type?: string;
			model?: string;
			message?: { role?: string; errorMessage?: string };
		};
		if (entry.type === "model_change" && entry.model) records.modelChanges.push(entry.model);
		if (entry.type === "message" && entry.message?.errorMessage === INTERRUPTED_TURN_ERROR) records.aborts++;
	}
	records.marks = marksIn(text);
	return records;
}

/** A gate the code under test passes: `reached` settles when it arrives, and it waits there until `open`. */
export interface Gate {
	reached: Promise<void>;
	pass(): Promise<void>;
	open(): void;
}

export function gate(): Gate {
	const reached = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		async pass(): Promise<void> {
			reached.resolve();
			await opened.promise;
		},
		open: () => opened.resolve(),
	};
}

/** What a reader finds for the main agent at one moment. */
export interface BindingView {
	/** The journal the registry names for it. */
	path: string | null | undefined;
	/** The conversation of the live messages its ref holds. */
	messages: string[];
	/** A `history://Main` read: the journal it labels the transcript with, and the transcript's conversation. */
	read: { source: string | undefined; marks: string[] };
}

/** A {@link BindingView} of one conversation: `file`, with the messages and the read that hold `marks`. */
export function whole(file: string | undefined, marks: string[]): BindingView {
	return { path: file, messages: marks, read: { source: file, marks } };
}

/** {@link BindingView} now, with the read made as a peer in the root `peer` makes it. */
export async function bindingView(peer: string): Promise<BindingView> {
	const ref = AgentRegistry.global().get(MAIN_AGENT_ID);
	const read = await InternalUrlRouter.instance().resolve(`history://${MAIN_AGENT_ID}`, {
		sessionFile: peer,
		storage: new FileSessionStorage(),
	});
	return {
		path: ref?.sessionFile,
		messages: marksIn(ref?.session?.messages),
		read: { source: read.sourcePath, marks: marksIn(read.content) },
	};
}

/**
 * `outcome`, or `timed out` once `ms` passed without it. Only a broken admission reaches the bound: a transition that
 * waits for one that waits for it fails the test instead of hanging the run. A real timer, since the transitions
 * under test run on real file I/O.
 */
export async function bounded(outcome: Promise<string>, ms = 10_000): Promise<string> {
	const expired = Promise.withResolvers<string>();
	const timer = setTimeout(() => expired.resolve("timed out"), ms);
	try {
		return await Promise.race([outcome, expired.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * What `transition` settled with, read through a handler attached at once (a rejection nobody handles yet fails the
 * run): `ran: <value>`; `refused` for a `SessionTransitionReentryError` whose message tells the caller to start the
 * transition after the hook returns; `failed: <message>` for any other failure. Read by name, so the same test also
 * runs against a build that has no such error.
 */
export function outcomeOf(transition: Promise<unknown>): Promise<string> {
	return transition.then(
		value => `ran: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`,
		(error: unknown) =>
			error instanceof Error &&
			error.name === "SessionTransitionReentryError" &&
			error.message.includes("Start it after that hook returns")
				? "refused"
				: `failed: ${error instanceof Error ? error.message : String(error)}`,
	);
}

/** `outcome` if it settled by the time pending I/O callbacks run (`setImmediate`), else `pending`. */
export async function settledNow(outcome: Promise<string>): Promise<string> {
	const later = Promise.withResolvers<string>();
	setImmediate(() => later.resolve("pending"));
	return Promise.race([outcome, later.promise]);
}
