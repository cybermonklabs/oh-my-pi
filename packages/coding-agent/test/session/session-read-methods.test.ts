import { expect, it } from "bun:test";
import { SessionManager } from "../../src/session/session-manager";
import { ReadLedger } from "./resume-same-harness";
import { SESSION_READ_METHODS, SESSION_REDUCER_READS, type SessionReducerReadMethod } from "./session-read-methods";

/** A name that may be a read of the session's history, so its method must be classified. */
const READ_NAME = /^(?:read|load|with|admit|capture)|Reducer|History|Retention/;

/**
 * Methods with such a name that read nothing from the history: a held branch's copy, whether the history is loaded,
 * an archive's prompt blocks, and the bookkeeping of history failures.
 */
const NOT_READS = new Set([
	"captureReducerBranch",
	"flushHistoryFailures",
	"heldHistoryNotLoaded",
	"isHistoryLoaded",
	"recordExtensionHistoryFailure",
	"reportUndeliveredHistoryFailures",
	"snapcompactHistoryBlocks",
]);

it("classifies every SessionManager method its name marks as a possible history read", () => {
	const marked = Object.getOwnPropertyNames(SessionManager.prototype).filter(name => {
		const value = Object.getOwnPropertyDescriptor(SessionManager.prototype, name)?.value;
		return name !== "constructor" && typeof value === "function" && READ_NAME.test(name);
	});
	expect({
		unclassified: marked.filter(name => !(name in SESSION_READ_METHODS) && !NOT_READS.has(name)),
		gone: [...Object.keys(SESSION_READ_METHODS), ...NOT_READS].filter(name => !marked.includes(name)),
	}).toEqual({ unclassified: [], gone: [] });
});

type Read = (reducer: { id: string }, query: unknown) => unknown;

/** A ledger over a manager whose reducer reads answer as `answers` says, else asynchronously with their name. */
function ledgerOver(answers: Partial<Record<SessionReducerReadMethod, Read>> = {}) {
	const manager: Record<string, unknown> = { getLeafId: () => null };
	for (const method of SESSION_REDUCER_READS) manager[method] = answers[method] ?? (async () => method);
	const ledger = new ReadLedger(manager as unknown as SessionManager);
	ledger.hook = "hook";
	return { ledger, read: (method: SessionReducerReadMethod) => manager[method] as Read };
}

it("names in the resume-same ledger the reducer of every reducer read", async () => {
	const { ledger, read } = ledgerOver();
	for (const method of SESSION_REDUCER_READS) await read(method)({ id: method }, {});
	expect(ledger.hookReads.get("hook")?.map(entry => entry.reducer)).toEqual([...SESSION_REDUCER_READS]);
});

it("measures in the resume-same ledger the read after one whose record threw", () => {
	const { ledger, read } = ledgerOver({ readReducer: () => "answer" });
	const unprintable = {
		toJSON: () => {
			throw new Error("unprintable query");
		},
	};
	expect(() => read("readReducer")({ id: "first" }, unprintable)).toThrow("unprintable query");
	read("readReducer")({ id: "second" }, {});
	expect(ledger.hookReads.get("hook")?.map(entry => entry.reducer)).toEqual(["second"]);
});

it("measures in the resume-same ledger a read that another reaction to a read's answer starts", async () => {
	let settle!: (value: string) => void;
	const answer = new Promise<string>(resolve => {
		settle = resolve;
	});
	const { ledger, read } = ledgerOver({ readReducerWindow: () => answer, readReducer: () => "second answer" });
	const first = read("readReducerWindow")({ id: "first" }, {});
	const second = answer.then(() => read("readReducer")({ id: "second" }, {}));
	settle("first answer");
	await Promise.all([first, second]);
	expect(ledger.hookReads.get("hook")?.map(entry => [entry.reducer, entry.answer])).toEqual([
		["first", '"first answer"'],
		["second", '"second answer"'],
	]);
});
