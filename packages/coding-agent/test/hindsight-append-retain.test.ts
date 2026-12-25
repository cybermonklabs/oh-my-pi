/**
 * Append-mode Hindsight retain (`hindsight.retainMode: append`), tool-action turns, configurable
 * metadata and entities, excluded-text cutting, and recall source references.
 *
 * Every test builds its config through `loadHindsightConfig(Settings.isolated(...))` and names
 * session entry types by their string values, so this file loads on a tree whose client and
 * settings lack the append mode, and a test there fails on an assertion, never on an import or
 * a hang.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_TOOLS, HIDDEN_TOOLS, MemoryRecallTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger, type TempDir } from "@oh-my-pi/pi-utils";
import recallSourceFactsFixture from "./fixtures/hindsight-1.2.0/recall_source_facts.json";
import recallSourceFactsTruncatedFixture from "./fixtures/hindsight-1.2.0/recall_source_facts_truncated.json";
import {
	APPEND_DOC_ID_RE,
	APPEND_MARKER,
	APPEND_PENDING,
	appendConfig,
	appendSettings,
	arrival,
	assistantMessage,
	type BankEntity,
	type BankRequest,
	branchAt,
	cleanUp,
	codesOf,
	customData,
	entryIdOf,
	expectEachOnce,
	FakeBank,
	type FakeSourceFact,
	heldRequest,
	holdAndStop,
	type HoldMode,
	maskedStore,
	messageTexts,
	newSession,
	otherSession,
	Process,
	reopen,
	requestsWhileOn,
	sessionFileOf,
	startClock,
	stopClock,
	switchDuringNextFlush,
	switchTo,
	tempDir,
	transcriptBlocks,
	transcriptOf,
	turn,
	UUID_RE,
} from "./hindsight-retain-harness";
import { KiB, pathSince } from "./session/resume-tail-fixture";

afterEach(cleanUp);

/** Extracts `[role: action]` block bodies in order from a retained transcript. */
function actionTexts(transcript: string): string[] {
	return transcriptBlocks(transcript)
		.filter(block => block.role === "action")
		.map(block => block.text);
}

/** Asserts `documentId` has the append shape `<headerId>-a-<32 hex>` and returns it. */
function expectAppendDocumentId(documentId: string | undefined, headerId: string): string {
	expect(documentId).toBeDefined();
	const match = documentId ? APPEND_DOC_ID_RE.exec(documentId) : null;
	expect(match?.[1]).toBe(headerId);
	expect(match?.[2]).toMatch(/^[0-9a-f]{32}$/);
	return documentId!;
}

/** Asserts `operationId` is a UUID and returns it. */
function expectUuid(operationId: string | undefined): string {
	expect(operationId).toBeDefined();
	expect(operationId).toMatch(UUID_RE);
	return operationId!;
}

function headerIdOf(omp: Process): string {
	const id = omp.sessionManager.getHeader()?.id;
	if (!id) throw new Error("session has no header id");
	return id;
}

/** Runs git in `cwd` and throws with stderr on non-zero exit. */
function runGit(cwd: string, args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Acme Test",
			GIT_AUTHOR_EMAIL: "test@acme.example",
			GIT_COMMITTER_NAME: "Acme Test",
			GIT_COMMITTER_EMAIL: "test@acme.example",
		},
	});
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr.toString()}`);
	}
	return result.stdout.toString().trim();
}

/** Initialises a git repo in `dir` with `origin` `https://github.com/acme/demo.git` and one commit; returns HEAD SHA. */
async function initGitRepo(dir: TempDir): Promise<string> {
	const cwd = dir.path();
	runGit(cwd, ["init", "-q", "-b", "main"]);
	runGit(cwd, ["remote", "add", "origin", "https://github.com/acme/demo.git"]);
	await Bun.write(path.join(cwd, "README.md"), "acme demo\n");
	runGit(cwd, ["add", "README.md"]);
	runGit(cwd, ["commit", "-q", "-m", "initial commit"]);
	return runGit(cwd, ["rev-parse", "HEAD"]);
}

/** Commits a file change in `dir` and returns the new HEAD SHA. */
async function commitGitChange(dir: TempDir, fileName: string, content: string): Promise<string> {
	const cwd = dir.path();
	await Bun.write(path.join(cwd, fileName), content);
	runGit(cwd, ["add", fileName]);
	runGit(cwd, ["commit", "-q", "-m", `update ${fileName}`]);
	return runGit(cwd, ["rev-parse", "HEAD"]);
}

/** One tool call with its optional matching `toolResult` message. */
interface ToolStep {
	id: string;
	name: string;
	args: Record<string, unknown>;
	resultText?: string;
	details?: unknown;
	isError?: boolean;
}

/** Appends a user prompt, an assistant message (optional text + toolCalls), and matching `toolResult` entries. */
function appendToolTurn(
	omp: Process,
	userText: string,
	assistantText: string | undefined,
	steps: readonly ToolStep[],
): void {
	omp.sessionManager.appendMessage({ role: "user", content: userText, timestamp: Date.now() });
	const content: Array<
		| { type: "text"; text: string }
		| { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
	> = [];
	if (assistantText !== undefined) {
		content.push({ type: "text", text: assistantText });
	}
	for (const step of steps) {
		content.push({ type: "toolCall", id: step.id, name: step.name, arguments: step.args });
	}
	omp.sessionManager.appendMessage(assistantMessage(content, "toolUse"));
	for (const step of steps) {
		if (step.resultText === undefined && step.details === undefined) continue;
		omp.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: step.id,
			toolName: step.name,
			content: [{ type: "text", text: step.resultText ?? "ok" }],
			details: step.details,
			isError: step.isError ?? false,
			timestamp: Date.now(),
		});
	}
}

/** Sorts entities canonically for order-insensitive equality assertions. */
function sortEntities(entities: readonly BankEntity[] | undefined): BankEntity[] {
	return [...(entities ?? [])].sort((a, b) => `${a.type}:${a.text}`.localeCompare(`${b.type}:${b.text}`));
}

/** Extracts bullet lines from `recallForContext` or `MemoryRecallTool` output. */
function memoryBullets(text: string): string[] {
	return text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.startsWith("- "));
}

/** Asserts `values` appear inside `text` in that exact order. */
function expectInOrder(text: string, values: readonly string[]): void {
	let cursor = 0;
	for (const value of values) {
		const idx = text.indexOf(value, cursor);
		expect(idx).toBeGreaterThanOrEqual(0);
		cursor = idx + value.length;
	}
}

/**
 * Writes what the client before append repairs wrote for the window of `question <n>`: a marker
 * asking for the document whole, a replace claim whose text joins every claim's text with a blank
 * line, its send under a new operation id (answered as `mode` says; `refused` is the 413 that
 * client passed over), and the marker after it. Returns the bank's record of that send.
 */
async function writeEarlierWholeReplace(
	omp: Process,
	bank: FakeBank,
	n: string,
	mode: "answer" | "fail-later" | "refused",
): Promise<BankRequest> {
	const sm = omp.sessionManager;
	const claims = sm
		.getEntries()
		.map(entry => customData(entry, APPEND_PENDING) as Record<string, unknown> | undefined)
		.filter(data => data !== undefined);
	const last = claims.at(-1)!;
	const parts = [
		transcriptOf([
			["user", `question ${n}`],
			["assistant", `reply to question ${n}`],
		]),
	];
	const text = [...claims.map(claim => (claim.parts as string[]).join("")), ...parts].join("\n\n");
	const operationId = crypto.randomUUID();
	const lastEntryId = entryIdOf(sm, `reply to question ${n}`);
	const marker = {
		version: 1,
		scopeCodes: last.scopeCodes,
		documentCodes: last.documentCodes,
		refused: false,
	};
	sm.appendCustomEntry(APPEND_MARKER, {
		...marker,
		lastEntryCodes: last.lastEntryCodes,
		lastOperationCodes: last.operationCodes,
		openOperationCodes: [],
		replaceNext: true,
	});
	sm.appendCustomEntry(APPEND_PENDING, {
		...last,
		lastEntryCodes: codesOf(lastEntryId),
		firstEntryCodes: codesOf(entryIdOf(sm, `question ${n}`)),
		operationCodes: codesOf(operationId),
		replace: true,
		parts,
	});
	bank.next(mode === "refused" ? "status:413" : mode);
	const sent = bank.retain("bank", text, {
		documentId: String.fromCharCode(...(last.documentCodes as number[])),
		async: true,
		updateMode: "replace",
		operationId,
	} as Parameters<FakeBank["retain"]>[2]);
	if (mode === "refused") await expect(sent).rejects.toThrow("413");
	else await sent;
	sm.appendCustomEntry(APPEND_MARKER, {
		...marker,
		lastEntryCodes: codesOf(lastEntryId),
		lastOperationCodes: codesOf(operationId),
		openOperationCodes: mode === "refused" ? [] : [codesOf(operationId)],
		replaceNext: false,
		refused: mode === "refused",
	});
	return bank.requests.at(-1)!;
}

/** Writes what the earlier client wrote for a plain append of the turn `question <n>`, which the bank completed. */
async function writeEarlierAppend(omp: Process, bank: FakeBank, n: string): Promise<void> {
	const sm = omp.sessionManager;
	const last = sm
		.getEntries()
		.map(entry => customData(entry, APPEND_PENDING) as Record<string, unknown> | undefined)
		.findLast(data => data !== undefined)!;
	const text = transcriptOf([
		["user", `question ${n}`],
		["assistant", `reply to question ${n}`],
	]);
	const operationId = crypto.randomUUID();
	const lastEntryCodes = codesOf(entryIdOf(sm, `reply to question ${n}`));
	sm.appendCustomEntry(APPEND_PENDING, {
		...last,
		lastEntryCodes,
		firstEntryCodes: codesOf(entryIdOf(sm, `question ${n}`)),
		operationCodes: codesOf(operationId),
		replace: false,
		parts: [text],
	});
	await bank.retain("bank", text, {
		documentId: String.fromCharCode(...(last.documentCodes as number[])),
		async: true,
		updateMode: "append",
		operationId,
	} as Parameters<FakeBank["retain"]>[2]);
	sm.appendCustomEntry(APPEND_MARKER, {
		version: 1,
		scopeCodes: last.scopeCodes,
		documentCodes: last.documentCodes,
		lastEntryCodes,
		lastOperationCodes: codesOf(operationId),
		openOperationCodes: [],
		replaceNext: false,
		refused: false,
	});
}

/** Writes about `bytes` of requests and replies that no retain sent, about 3.9 KB each. */
function pad(omp: Process, bytes: number): void {
	for (let written = 0, n = 0; written < bytes; n++) {
		const text = `padding ${n} `.repeat(320);
		if (n % 2 === 0) omp.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		else omp.reply(text);
		written += text.length;
	}
}

/**
 * A whole-file copy that holds an unfinished write of its parent: the bank stored `question one`,
 * accepted the write of `question two` (an append, or a replace where it keeps no document text)
 * and never answered it, the file was copied, and the parent's process stopped. `operationId` is
 * the unanswered write's, still pending.
 */
async function copyWithUnfinishedAppend(
	dir: TempDir,
	bank: FakeBank,
): Promise<{ copyFile: string; parentFile: string; parentDocId: string; operationId: string }> {
	const parent = new Process(newSession(dir), bank, appendConfig());
	const parentHeaderId = headerIdOf(parent);
	parent.userTurn("question one");
	await parent.endTurn();
	const held = bank.next("fail-later", { hold: true });
	parent.userTurn("question two");
	parent.emitEnd();
	await arrival(held, "the parent's write of question two");
	const request = heldRequest(held);
	const forked = await parent.sessionManager.fork();
	if (!forked) throw new Error("fork made no file");
	await parent.stop();
	return {
		copyFile: forked.newSessionFile,
		parentFile: forked.oldSessionFile,
		parentDocId: expectAppendDocumentId(request.documentId, parentHeaderId),
		operationId: expectUuid(request.operationId),
	};
}

/**
 * Leaves in a copy's file what the client before append repairs left when it stopped in the middle
 * of its repair of the parent's document: the marker that ended the parent's claim and asked for
 * the document whole, then a replace claim without a window, under an operation id that no other
 * file holds. `applied`: the bank stored that replace before the stop. Returns its operation id.
 */
async function leaveEarlierCopyRepair(copy: Process, bank: FakeBank, applied: boolean): Promise<string> {
	const sm = copy.sessionManager;
	const claims = sm
		.getEntries()
		.map(entry => customData(entry, APPEND_PENDING) as Record<string, unknown> | undefined)
		.filter(data => data !== undefined);
	const last = claims.at(-1)!;
	const operationId = crypto.randomUUID();
	sm.appendCustomEntry(APPEND_MARKER, {
		version: 1,
		scopeCodes: last.scopeCodes,
		lastEntryCodes: last.lastEntryCodes,
		documentCodes: last.documentCodes,
		lastOperationCodes: last.operationCodes,
		openOperationCodes: [],
		replaceNext: true,
		refused: false,
	});
	sm.appendCustomEntry(APPEND_PENDING, {
		...last,
		operationCodes: codesOf(operationId),
		replace: true,
		parts: [],
		entities: [],
	});
	if (applied) {
		await bank.retain("bank", claims.map(claim => (claim.parts as string[]).join("")).join("\n\n"), {
			documentId: String.fromCharCode(...(last.documentCodes as number[])),
			async: true,
			updateMode: "replace",
			operationId,
		} as Parameters<FakeBank["retain"]>[2]);
	}
	return operationId;
}

describe("Hindsight append retain", () => {
	beforeEach(startClock);
	afterEach(() => {
		delete Bun.env.OMP_HINDSIGHT_TEST_ISSUE;
		stopClock();
	});

	it("three user turns with a card's turn between them go to one document, each message once", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);

		omp.userTurn("question one");
		await omp.endTurn();
		omp.cardTurn("card one");
		await omp.endTurn();
		omp.userTurn("question two");
		await omp.endTurn();
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		expect(bank.documents.size).toBe(1);
		const docId = expectAppendDocumentId([...bank.documents.keys()][0], headerId);
		expect(bank.requests).toHaveLength(3);
		expect(bank.requests[0]?.documentId).toBe(docId);
		expect(bank.requests[0]?.updateMode).toBe("replace");
		expect(bank.requests[0]?.async).toBe(true);
		const op1 = expectUuid(bank.requests[0]?.operationId);
		for (const req of bank.requests.slice(1)) {
			expect(req.documentId).toBe(docId);
			expect(req.updateMode).toBe("append");
			expect(req.async).toBe(true);
			expectUuid(req.operationId);
		}
		expect(new Set(bank.requests.map(req => req.operationId)).size).toBe(3);
		expect(op1).not.toBe(bank.requests[1]?.operationId);
		expectEachOnce(bank, [...turn("one"), "reply to card one", ...turn("two"), ...turn("three")]);
	});

	it("a stop after the bank stored an append resends it under its operation id, and the document holds each message once", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two", "store-and-hold");
		const docId = expectAppendDocumentId(held.documentId, headerId);
		const heldOpId = expectUuid(held.operationId);
		expect(held.updateMode).toBe("append");
		expect(held.async).toBe(true);

		const fromReq = bank.requests.length;
		const fromOps = bank.operationReads.length;
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		const resumed = bank.requests.slice(fromReq);
		expect(resumed.length).toBeGreaterThanOrEqual(2);
		const resend = resumed[0]!;
		const nextWindow = resumed[1]!;
		expect(resend.documentId).toBe(docId);
		expect(resend.updateMode).toBe("append");
		expect(resend.operationId).toBe(heldOpId);
		expect(resend.async).toBe(true);
		const opReadAfterResend = bank.operationReads
			.slice(fromOps)
			.find(read => read.operationId === heldOpId && read.seq > resend.seq && read.seq < nextWindow.seq);
		expect(opReadAfterResend?.status).toBe("completed");
		expect(nextWindow.documentId).toBe(docId);
		expect(nextWindow.updateMode).toBe("append");
		expect(expectUuid(nextWindow.operationId)).not.toBe(heldOpId);
		expect(messageTexts(nextWindow.content)).toEqual(turn("three"));
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("a stop after an append the bank did not store sends it after the resume, and no message is missing", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two", "drop-and-hold");
		const docId = expectAppendDocumentId(held.documentId, headerId);
		const heldOpId = expectUuid(held.operationId);
		expect(held.updateMode).toBe("append");
		expect(bank.hasOperation(heldOpId)).toBe(false);

		const fromReq = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		const resumed = bank.requests.slice(fromReq);
		expect(resumed.length).toBeGreaterThanOrEqual(2);
		expect(resumed[0]?.documentId).toBe(docId);
		expect(resumed[0]?.operationId).toBe(heldOpId);
		expect(resumed[0]?.updateMode).toBe("append");
		expect(bank.hasOperation(heldOpId)).toBe(true);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("a stop after the bank stored an append that carries a failed window resends the same request, and the document holds each message once", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		first.userTurn("question one");
		await first.endTurn();
		const failQ2 = bank.next("fail-later");
		first.userTurn("question two");
		await first.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));
		const { request: held, file } = await holdAndStop(first, "question three", "store-and-hold");
		expect(held.updateMode).toBe("append");
		expect(messageTexts(held.content)).toEqual([...turn("two"), ...turn("three")]);

		const fromReq = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		second.userTurn("question four");
		await second.endTurn();
		await second.exit();

		const [resend, next, ...rest] = bank.requests.slice(fromReq);
		expect(resend).toEqual({ ...held, seq: resend!.seq });
		expect(next!.updateMode).toBe("append");
		expect(messageTexts(next!.content)).toEqual(turn("four"));
		expect(rest).toEqual([]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
	});

	it("a resume, /clear, a session switch and back, and a fork at a reply each go on in one document per session", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const other = new Process(newSession(dir), bank, appendConfig());
		const otherHeaderId = headerIdOf(other);
		other.userTurn("other question");
		await other.endTurn();
		const otherFile = sessionFileOf(other.sessionManager);
		await other.exit();

		const first = new Process(newSession(dir), bank, appendConfig());
		const mainHeaderId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const mainFile = sessionFileOf(first.sessionManager);
		await first.exit();

		const second = new Process(await reopen(dir, mainFile), bank, appendConfig());
		second.userTurn("question two");
		await second.endTurn();
		second.clear("provider-after-clear");
		second.userTurn("question three");
		await second.endTurn();
		await switchTo(second, otherFile);
		second.userTurn("question in other");
		await second.endTurn();
		await switchTo(second, mainFile);
		second.userTurn("question four");
		await second.endTurn();

		const replyFour = entryIdOf(second.sessionManager, "reply to question four");
		const forkFile = await branchAt(second, replyFour);
		const fork = new Process(await reopen(dir, forkFile), bank, appendConfig());
		const forkHeaderId = headerIdOf(fork);
		fork.userTurn("question in fork");
		await fork.endTurn();
		await fork.exit();

		expect(bank.documents.size).toBe(3);
		const docIds = [...bank.documents.keys()];
		const mainDocId = docIds.find(id => id.startsWith(`${mainHeaderId}-a-`));
		const otherDocId = docIds.find(id => id.startsWith(`${otherHeaderId}-a-`));
		const forkDocId = docIds.find(id => id.startsWith(`${forkHeaderId}-a-`));
		expectAppendDocumentId(mainDocId, mainHeaderId);
		expectAppendDocumentId(otherDocId, otherHeaderId);
		expectAppendDocumentId(forkDocId, forkHeaderId);
		expect(forkDocId).not.toBe(mainDocId);

		expect(messageTexts(bank.documents.get(mainDocId!) ?? "")).toEqual([
			...turn("one"),
			...turn("two"),
			...turn("three"),
			...turn("four"),
		]);
		expect(messageTexts(bank.documents.get(forkDocId!) ?? "")).toEqual(turn("in fork"));
		expectEachOnce(bank, [
			"other question",
			"reply to other question",
			...turn("in other"),
			...turn("one"),
			...turn("two"),
			...turn("three"),
			...turn("four"),
			...turn("in fork"),
		]);
	});

	it("a session that last-turn retains marked starts its append document after the marker", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const from = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		second.userTurn("question two");
		await second.endTurn();
		await second.exit();

		const appendReqs = bank.requests.slice(from);
		expect(appendReqs).toHaveLength(1);
		expectAppendDocumentId(appendReqs[0]?.documentId, headerId);
		expect(appendReqs[0]?.updateMode).toBe("replace");
		expect(appendReqs[0]?.async).toBe(true);
		expectUuid(appendReqs[0]?.operationId);
		expect(messageTexts(appendReqs[0]?.content ?? "")).toEqual(turn("two"));
		expectEachOnce(bank, [...turn("one"), ...turn("two")]);
	});

	it("an operation id the bank answers 409 for is repaired at once by an append that carries its window, under a new operation id", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);
		omp.userTurn("question one");
		await omp.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const conflict = bank.next("status:409");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(conflict, "the 409 append of question two");
		const conflictReq = heldRequest(conflict);
		const conflictOpId = expectUuid(conflictReq.operationId);

		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		const after = bank.requests.filter(req => req.seq > conflictReq.seq);
		expect(after.map(req => req.updateMode)).toEqual(["append", "append"]);
		expect(after[0]?.documentId).toBe(docId);
		expect(expectUuid(after[0]?.operationId)).not.toBe(conflictOpId);
		expect(messageTexts(after[0]?.content ?? "")).toEqual(turn("two"));
		expect(messageTexts(after[1]?.content ?? "")).toEqual(turn("three"));
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("an append whose operation failed is read after its replay, and the next append carries its window", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();

		const { request: held, file } = await holdAndStop(first, "question two", "fail-later", { hold: true });
		const docId = expectAppendDocumentId(held.documentId, headerId);
		const failedOpId = expectUuid(held.operationId);
		expect(held.updateMode).toBe("append");
		bank.failOperation(failedOpId);

		// First resume: resends the failed append under its own operation id, then stops before its marker.
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		const replayHold = bank.next("store-and-hold");
		second.userTurn("question three");
		second.emitEnd();
		await arrival(replayHold, "the replay resend of the failed append");
		expect(heldRequest(replayHold).operationId).toBe(failedOpId);
		await second.stop();

		// Second resume: resends (replay answer), reads getOperation (failed), then appends what the bank lacks.
		const fromReq = bank.requests.length;
		const fromOps = bank.operationReads.length;
		const third = new Process(await reopen(dir, file), bank, appendConfig());
		await third.endTurn();
		await third.exit();

		const finalReqs = bank.requests.slice(fromReq);
		expect(finalReqs.map(req => [req.operationId === failedOpId, req.updateMode])).toEqual([
			[true, "append"],
			[false, "append"],
		]);
		const repair = finalReqs[1]!;
		expect(repair.documentId).toBe(docId);
		expectUuid(repair.operationId);
		expect(messageTexts(repair.content)).toEqual([...turn("two"), ...turn("three")]);

		const failedRead = bank.operationReads
			.slice(fromOps)
			.find(read => read.operationId === failedOpId && read.status === "failed");
		expect(failedRead).toBeDefined();
		expect(failedRead!.seq).toBeGreaterThan(finalReqs[0]!.seq);
		expect(failedRead!.seq).toBeLessThan(repair.seq);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("an append answered and later failed, with no replay, is read before the next window, and that window's append carries it", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);
		omp.userTurn("question one");
		await omp.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const failLater = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failLater, "the fail-later append of question two");
		const failedOpId = expectUuid(heldRequest(failLater).operationId);
		bank.failOperation(failedOpId);

		const fromReq = bank.requests.length;
		const fromOps = bank.operationReads.length;
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		const nextReqs = bank.requests.slice(fromReq);
		expect(nextReqs).toHaveLength(1);
		const repair = nextReqs[0]!;
		expect(repair.documentId).toBe(docId);
		expect(repair.updateMode).toBe("append");
		expect(repair.async).toBe(true);
		expect(expectUuid(repair.operationId)).not.toBe(failedOpId);
		expect(messageTexts(repair.content)).toEqual([...turn("two"), ...turn("three")]);

		const failedRead = bank.operationReads
			.slice(fromOps)
			.find(read => read.operationId === failedOpId && read.status === "failed");
		expect(failedRead).toBeDefined();
		expect(failedRead!.seq).toBeLessThan(repair.seq);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("after a failed append and a repair that completed, the next append sends its own window alone", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		omp.userTurn("question one");
		await omp.endTurn();

		const failLater = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failLater, "the fail-later append of question two");
		const failedOpId = expectUuid(heldRequest(failLater).operationId);
		bank.failOperation(failedOpId);
		omp.userTurn("question three");
		await omp.endTurn();
		const repair = bank.requests.at(-1)!;
		expect(messageTexts(repair.content)).toEqual([...turn("two"), ...turn("three")]);

		const fromReq = bank.requests.length;
		const fromOps = bank.operationReads.length;
		omp.userTurn("question four");
		await omp.endTurn();
		await omp.exit();

		const next = bank.requests.slice(fromReq);
		expect(next.map(req => req.updateMode)).toEqual(["append"]);
		expect(messageTexts(next[0]!.content)).toEqual(turn("four"));
		expect(bank.operationReads.slice(fromOps).map(read => [read.operationId, read.status])).toEqual([
			[expectUuid(repair.operationId), "completed"],
		]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
	});

	it("an append whose operation failed after writing part of its window is carried whole: its text may repeat, and none is missing", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		omp.userTurn("question one");
		await omp.endTurn();
		const docId = bank.requests[0]!.documentId!;

		const failLater = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failLater, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failLater).operationId), { applied: true });

		const fromReq = bank.requests.length;
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		const next = bank.requests.slice(fromReq);
		expect(next.map(req => req.updateMode)).toEqual(["append"]);
		expect(messageTexts(next[0]!.content)).toEqual([...turn("two"), ...turn("three")]);
		expect(messageTexts(bank.documents.get(docId) ?? "")).toEqual([
			...turn("one"),
			...turn("two"),
			...turn("two"),
			...turn("three"),
		]);
	});

	it("an operation still pending at the next retain stays open across a restart and is read again", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const pending = bank.next("pending-retry");
		first.userTurn("question two");
		await first.endTurn();
		await arrival(pending, "the pending-retry append of question two");
		const op2 = expectUuid(heldRequest(pending).operationId);

		const reqsAfterQ2 = bank.requests.length;
		const readsAfterQ2 = bank.operationReads.length;
		first.userTurn("question three");
		await first.endTurn();
		expect(
			bank.operationReads.slice(readsAfterQ2).some(read => read.operationId === op2 && read.status === "pending"),
		).toBe(true);
		expect(bank.requests).toHaveLength(reqsAfterQ2);

		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const second = new Process(await reopen(dir, file), bank, appendConfig());
		const readsBeforeReopen = bank.operationReads.length;
		await second.endTurn();
		expect(
			bank.operationReads
				.slice(readsBeforeReopen)
				.some(read => read.operationId === op2 && read.status === "pending"),
		).toBe(true);
		expect(bank.requests).toHaveLength(reqsAfterQ2);

		bank.runOperation(op2);
		const readsBeforeFinal = bank.operationReads.length;
		await second.endTurn();
		const readsAfterFinal = bank.operationReads.length;
		expect(
			bank.operationReads
				.slice(readsBeforeFinal, readsAfterFinal)
				.some(read => read.operationId === op2 && read.status === "completed"),
		).toBe(true);

		second.userTurn("question four");
		await second.endTurn();
		await second.exit();
		// Once completed, op2 leaves the open set and is not read again on the next turn.
		expect(bank.operationReads.slice(readsAfterFinal).some(read => read.operationId === op2)).toBe(false);
		expect(bank.documents.size).toBe(1);
		expect([...bank.documents.keys()][0]).toBe(docId);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
	});

	it("two failed appends in a row are both carried by the next append, each write under its own operation id", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);
		omp.userTurn("question one");
		await omp.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const failQ2 = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		const op2 = expectUuid(heldRequest(failQ2).operationId);
		bank.failOperation(op2);

		const failRepair = bank.next("fail-later");
		omp.userTurn("question three");
		await omp.endTurn();
		await arrival(failRepair, "the fail-later repair carrying question two");
		const repair1 = heldRequest(failRepair);
		expect(repair1.updateMode).toBe("append");
		expect(messageTexts(repair1.content)).toEqual([...turn("two"), ...turn("three")]);
		const repair1OpId = expectUuid(repair1.operationId);
		bank.failOperation(repair1OpId);

		const fromReq = bank.requests.length;
		omp.userTurn("question four");
		await omp.endTurn();
		await omp.exit();

		const next = bank.requests.slice(fromReq);
		expect(next.map(req => req.updateMode)).toEqual(["append"]);
		const repair2 = next[0]!;
		expect(repair2.documentId).toBe(docId);
		expect(messageTexts(repair2.content)).toEqual([...turn("two"), ...turn("three"), ...turn("four")]);
		expect(new Set([op2, repair1OpId, expectUuid(repair2.operationId)]).size).toBe(3);
		expect(bank.requests.some(req => req.updateMode === "replace" && req.seq > bank.requests[0]!.seq)).toBe(false);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
	});

	it("a replace that the bank refuses as too large is followed, in the same run, by an append of what the bank lacks", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		omp.userTurn("question one");
		await omp.endTurn();
		const failQ2 = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));

		const fromReq = bank.requests.length;
		const tooLarge = bank.next("status:413");
		await omp.enqueue();
		await arrival(tooLarge, "the replace the bank refuses as too large");
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		const next = bank.requests.slice(fromReq);
		expect(next.map(req => req.updateMode)).toEqual(["replace", "append", "append"]);
		expect(messageTexts(next[1]!.content)).toEqual(turn("two"));
		expect(messageTexts(next[2]!.content)).toEqual(turn("three"));
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("a session the earlier client left with a failed whole replace sends, on its next retain after a resume, only the windows the bank lacks, as one append", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		first.userTurn("question one");
		await first.endTurn();
		const failQ2 = bank.next("fail-later");
		first.userTurn("question two");
		await first.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));
		first.userTurn("question three");
		const oldReplace = await writeEarlierWholeReplace(first, bank, "three", "fail-later");
		bank.failOperation(oldReplace.operationId!);
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const fromReq = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		second.userTurn("question four");
		await second.endTurn();
		await second.exit();

		const next = bank.requests.slice(fromReq);
		expect(next.map(req => req.updateMode)).toEqual(["append"]);
		expect(messageTexts(next[0]!.content)).toEqual([...turn("two"), ...turn("three"), ...turn("four")]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
	});

	it("a document the earlier client stored whole with blank lines between its windows gets only a failed window again", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		first.userTurn("question one");
		await first.endTurn();
		first.userTurn("question two");
		const oldReplace = await writeEarlierWholeReplace(first, bank, "two", "answer");
		expect(oldReplace.content).toContain("[assistant:end]\n\n[role: user]");
		const docId = oldReplace.documentId!;
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const second = new Process(await reopen(dir, file), bank, appendConfig());
		const failQ3 = bank.next("fail-later");
		second.userTurn("question three");
		await second.endTurn();
		await arrival(failQ3, "the fail-later append of question three");
		bank.failOperation(expectUuid(heldRequest(failQ3).operationId));
		const fromReq = bank.requests.length;
		second.userTurn("question four");
		await second.endTurn();
		await second.exit();

		const next = bank.requests.slice(fromReq);
		expect(next.map(req => req.updateMode)).toEqual(["append"]);
		expect(messageTexts(next[0]!.content)).toEqual([...turn("three"), ...turn("four")]);
		expect(bank.documents.get(docId)?.startsWith(oldReplace.content)).toBe(true);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three"), ...turn("four")]);
	});

	it("a bank that keeps no document text gets each retain as a whole replace", async () => {
		const bank = new FakeBank();
		bank.storeDocumentText = false;
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);

		for (const n of ["one", "two", "three"]) {
			omp.userTurn(`question ${n}`);
			await omp.endTurn();
		}
		await omp.exit();

		expect(bank.bankConfigReads.some(read => read.status === 200 && read.storeDocumentText === false)).toBe(true);
		expect(bank.requests).toHaveLength(3);
		for (const req of bank.requests) {
			expectAppendDocumentId(req.documentId, headerId);
			expect(req.updateMode).toBe("replace");
			expect(req.async).toBe(true);
			expectUuid(req.operationId);
		}
		expect(bank.requests.some(req => req.updateMode === "append")).toBe(false);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("an append refused with 400 after the bank stops keeping text goes into a replace only once the append's own operation is final", async () => {
		// Run (i): bank answers an append, then store_document_text turns false; next append gets 400, config is re-read, replace holds it.
		{
			const bank = new FakeBank();
			const omp = new Process(newSession(tempDir()), bank, appendConfig());
			const headerId = headerIdOf(omp);
			omp.userTurn("question one");
			await omp.endTurn();
			omp.userTurn("question two");
			await omp.endTurn();
			const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

			bank.storeDocumentText = false;
			const configReadsBefore = bank.bankConfigReads.length;
			const reqsBefore = bank.requests.length;
			omp.userTurn("question three");
			await omp.endTurn();
			await omp.exit();

			expect(
				bank.bankConfigReads
					.slice(configReadsBefore)
					.some(read => read.status === 200 && read.storeDocumentText === false),
			).toBe(true);
			const after = bank.requests.slice(reqsBefore);
			expect(after.some(req => req.updateMode === "append")).toBe(true);
			const replace = after.find(req => req.updateMode === "replace");
			expect(replace?.documentId).toBe(docId);
			expect(bank.documents.size).toBe(1);
			expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
		}

		// Run (ii): append stored with pending-retry and answer lost; store_document_text turns false; resend gets 400;
		// client reads original id (pending) and waits until it is completed before replacing.
		{
			const dir = tempDir();
			const bank = new FakeBank();
			const first = new Process(newSession(dir), bank, appendConfig());
			const headerId = headerIdOf(first);
			first.userTurn("question one");
			await first.endTurn();
			const { request: held, file } = await holdAndStop(first, "question two", "pending-retry", { hold: true });
			const docId = expectAppendDocumentId(held.documentId, headerId);
			const op2 = expectUuid(held.operationId);

			bank.storeDocumentText = false;
			const reqsBeforeReopen = bank.requests.length;
			const readsBeforeReopen = bank.operationReads.length;
			const second = new Process(await reopen(dir, file), bank, appendConfig());
			await second.endTurn();

			const whilePendingReqs = bank.requests.slice(reqsBeforeReopen);
			expect(whilePendingReqs.some(req => req.updateMode === "append" && req.operationId === op2)).toBe(true);
			expect(
				bank.operationReads
					.slice(readsBeforeReopen)
					.some(read => read.operationId === op2 && read.status === "pending"),
			).toBe(true);
			expect(whilePendingReqs.some(req => req.updateMode === "replace")).toBe(false);

			bank.runOperation(op2);
			const readsBeforeComplete = bank.operationReads.length;
			const reqsBeforeComplete = bank.requests.length;
			await second.endTurn();
			await second.exit();

			const completedRead = bank.operationReads
				.slice(readsBeforeComplete)
				.find(read => read.operationId === op2 && read.status === "completed");
			const replace = bank.requests.slice(reqsBeforeComplete).find(req => req.updateMode === "replace");
			expect(completedRead).toBeDefined();
			expect(replace).toBeDefined();
			expect(replace?.documentId).toBe(docId);
			expect(completedRead!.seq).toBeLessThan(replace!.seq);
			expect(bank.documents.size).toBe(1);
			expectEachOnce(bank, [...turn("one"), ...turn("two")]);
		}
	});

	it("an append refused with 413 is passed over, and the next turn reaches the document", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);
		omp.userTurn("question one");
		await omp.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const refused = bank.next("status:413");
		omp.userTurn("question refused");
		await omp.endTurn();
		await arrival(refused, "the 413 append");

		const fromAfterRefusal = bank.requests.length;
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.enqueue();
		await omp.exit();

		const afterRefusal = bank.requests.slice(fromAfterRefusal);
		expect(afterRefusal.length).toBeGreaterThanOrEqual(2);
		for (const req of afterRefusal) {
			expect(req.documentId).toBe(docId);
			expect(req.content).not.toContain("question refused");
		}
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("three")]);
	});

	it("/memory enqueue sends the document whole once, and the document holds no message twice", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);
		omp.userTurn("question one");
		await omp.endTurn();
		omp.userTurn("question two");
		await omp.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const from = bank.requests.length;
		await omp.enqueue();
		await omp.exit();

		const enqueued = bank.requests.slice(from);
		expect(enqueued).toHaveLength(1);
		expect(enqueued[0]?.documentId).toBe(docId);
		expect(enqueued[0]?.updateMode).toBe("replace");
		expect(enqueued[0]?.async).toBe(true);
		expectUuid(enqueued[0]?.operationId);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two")]);
	});

	it("a switch from append to last-turn sends no message the append document holds", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		first.userTurn("question two");
		await first.endTurn();
		expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const from = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank);
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		const lastTurnReqs = bank.requests.slice(from);
		expect(lastTurnReqs).toHaveLength(1);
		expect(messageTexts(lastTurnReqs[0]?.content ?? "")).toEqual(turn("three"));
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("a last-turn window after a change from append mode does not send a window the append mode refused", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		first.userTurn("question one");
		await first.endTurn();
		bank.refuseStatus = request => (request.content.includes("question two") ? 413 : undefined);
		first.userTurn("question two");
		await first.endTurn();
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const from = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, { retainOverlapTurns: 2 });
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		expect(bank.requests.slice(0, from).some(request => request.content.includes("question two"))).toBe(true);
		const lastTurn = bank.requests.slice(from).map(request => messageTexts(request.content));
		expect(lastTurn.filter(texts => texts.includes("question two"))).toEqual([]);
		expect(bank.documentTexts().flat()).toEqual(expect.arrayContaining(turn("three")));
	});

	it("retainOverlapTurns repeats nothing in the document", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig({ "hindsight.retainOverlapTurns": 2 }));
		const headerId = headerIdOf(omp);

		for (const n of ["one", "two", "three"]) {
			omp.userTurn(`question ${n}`);
			await omp.endTurn();
		}
		await omp.exit();

		expect(bank.documents.size).toBe(1);
		expectAppendDocumentId([...bank.documents.keys()][0], headerId);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("a window of more than 500,000 characters stays whole in its claim and its resend", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();

		const largeQuestion = `large-start ${"a".repeat(600_000)} large-end`;
		const { request: held, file } = await holdAndStop(first, largeQuestion, "drop-and-hold");
		const docId = expectAppendDocumentId(held.documentId, headerId);
		const opId = expectUuid(held.operationId);
		expect(held.content.length).toBeGreaterThan(500_000);
		expect(held.content).toContain("large-end");

		const from = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		await second.endTurn();
		await second.exit();

		const resend = bank.requests[from];
		expect(resend?.documentId).toBe(docId);
		expect(resend?.operationId).toBe(opId);
		expect(resend?.content).toBe(held.content);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), largeQuestion, `reply to ${largeQuestion}`]);
	});

	it("another tag set in the same bank has a document of its own", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig(), { retainTags: ["project:alpha"] });
		const headerId = headerIdOf(first);
		first.userTurn("question alpha");
		await first.endTurn();
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const second = new Process(await reopen(dir, file), bank, appendConfig(), { retainTags: ["project:beta"] });
		second.userTurn("question beta");
		await second.endTurn();
		await second.exit();

		expect(bank.documents.size).toBe(2);
		const [docAlpha, docBeta] = [...bank.documents.keys()];
		expectAppendDocumentId(docAlpha, headerId);
		expectAppendDocumentId(docBeta, headerId);
		expect(docAlpha).not.toBe(docBeta);
		expect(messageTexts(bank.documents.get(docAlpha!) ?? "")).toEqual(turn("alpha"));
		expect(messageTexts(bank.documents.get(docBeta!) ?? "")).toEqual(turn("beta"));
		expectEachOnce(bank, [...turn("alpha"), ...turn("beta")]);
	});

	it("a whole-file copy holding an unfinished append finishes it in the parent's document, also when its operation failed by an append that carries it, then starts its own document", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const parent = new Process(newSession(dir), bank, appendConfig());
		const parentHeaderId = headerIdOf(parent);
		parent.userTurn("question one");
		await parent.endTurn();

		const held = bank.next("fail-later", { hold: true });
		parent.userTurn("question two");
		parent.emitEnd();
		await arrival(held, "the parent's fail-later append");
		const parentReq = heldRequest(held);
		const parentDocId = expectAppendDocumentId(parentReq.documentId, parentHeaderId);
		const failedOpId = expectUuid(parentReq.operationId);
		bank.failOperation(failedOpId);

		const forked = await parent.sessionManager.fork();
		if (!forked) throw new Error("fork made no file");
		await parent.stop();

		const fromReq = bank.requests.length;
		const fromOps = bank.operationReads.length;
		const child = new Process(await reopen(dir, forked.newSessionFile), bank, appendConfig());
		const childHeaderId = headerIdOf(child);
		child.userTurn("question in copy");
		await child.endTurn();
		await child.exit();

		const childReqs = bank.requests.slice(fromReq);
		expect(childReqs.length).toBeGreaterThanOrEqual(3);
		const resend = childReqs[0]!;
		expect(resend.documentId).toBe(parentDocId);
		expect(resend.operationId).toBe(failedOpId);
		expect(resend.updateMode).toBe("append");

		const failedRead = bank.operationReads
			.slice(fromOps)
			.find(read => read.operationId === failedOpId && read.status === "failed");
		expect(failedRead).toBeDefined();
		expect(failedRead!.seq).toBeGreaterThan(resend.seq);

		const parentRepair = childReqs.find(req => req.documentId === parentDocId && req.seq > failedRead!.seq);
		expect(parentRepair?.updateMode).toBe("append");
		expect(messageTexts(parentRepair?.content ?? "")).toEqual(turn("two"));
		expect(expectUuid(parentRepair?.operationId)).not.toBe(failedOpId);
		expect(childReqs.some(req => req.updateMode === "replace" && req.documentId === parentDocId)).toBe(false);

		const childWrite = childReqs.find(req => req.documentId !== parentDocId);
		const childDocId = expectAppendDocumentId(childWrite?.documentId, childHeaderId);
		expect(childDocId).not.toBe(parentDocId);

		expect(bank.documents.size).toBe(2);
		expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual([...turn("one"), ...turn("two")]);
		expect(messageTexts(bank.documents.get(childDocId) ?? "")).toEqual(turn("in copy"));
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("in copy")]);
	});

	it("a copy whose repair of its parent's document meets one failed status read finishes the repair on a later retain, and its own turns do not wait", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const { copyFile, parentDocId, operationId } = await copyWithUnfinishedAppend(dir, bank);
		bank.failOperation(operationId);

		// The first read finds the append failed; the second, before the repair, gets no answer.
		let reads = 0;
		bank.dropRead = id => id === operationId && ++reads === 2;
		const child = new Process(await reopen(dir, copyFile), bank, appendConfig());
		child.userTurn("question in copy");
		await child.endTurn();
		expect(bank.operationReads.at(-1)?.status).toBe("unanswered");
		expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual(turn("one"));
		expect(bank.documentTexts()).toContainEqual(turn("in copy"));

		child.userTurn("question next in copy");
		await child.endTurn();
		expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual([...turn("one"), ...turn("two")]);

		const fromReq = bank.requests.length;
		await child.enqueue();
		await child.exit();
		expect(bank.requests.slice(fromReq).filter(request => request.documentId === parentDocId)).toEqual([]);
		expect(bank.documents.size).toBe(2);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("in copy"), ...turn("next in copy")]);
	});

	it("while no status read of the parent's append is answered, a copy sends each of its own turns at that turn's end, and after a restart it repairs the parent's document", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const { copyFile, parentDocId, operationId } = await copyWithUnfinishedAppend(dir, bank);
		bank.failOperation(operationId);

		bank.dropRead = id => id === operationId;
		const child = new Process(await reopen(dir, copyFile), bank, appendConfig());
		const own: string[] = [];
		for (const n of ["A", "B", "C"]) {
			const fromRead = bank.operationReads.length;
			child.userTurn(`question ${n}`);
			own.push(...turn(n));
			await child.endTurn();
			expect(bank.documentTexts()).toEqual([turn("one"), own]);
			// An unanswered read costs one request timeout: the copy's own window goes before it.
			const unanswered = bank.operationReads.slice(fromRead).filter(read => read.status === "unanswered");
			expect(unanswered).toHaveLength(1);
			expect(bank.requests.at(-1)!.seq).toBeLessThan(unanswered[0]!.seq);
		}
		await child.exit();

		bank.dropRead = undefined;
		const resumed = new Process(await reopen(dir, copyFile), bank, appendConfig());
		resumed.userTurn("question D");
		await resumed.endTurn();
		await resumed.exit();

		const repair = bank.requests.findLast(request => request.documentId === parentDocId)!;
		expect(repair.updateMode).toBe("append");
		expect(messageTexts(repair.content)).toEqual(turn("two"));
		expect(bank.documentTexts()).toEqual([
			[...turn("one"), ...turn("two")],
			[...own, ...turn("D")],
		]);
	});

	it("a copy follows its parent's append until its operation is final: one that fails later is repaired, one that completes is not sent again nor read again", async () => {
		for (const end of ["fails", "completes"] as const) {
			const dir = tempDir();
			const bank = new FakeBank();
			const { copyFile, parentDocId, operationId } = await copyWithUnfinishedAppend(dir, bank);

			const child = new Process(await reopen(dir, copyFile), bank, appendConfig());
			child.userTurn("question A");
			await child.endTurn();
			expect(bank.documentTexts()).toEqual([turn("one"), turn("A")]);

			if (end === "fails") bank.failOperation(operationId);
			else bank.runOperation(operationId);
			const fromReq = bank.requests.length;
			child.userTurn("question B");
			await child.endTurn();
			const toParent = bank.requests.slice(fromReq).filter(request => request.documentId === parentDocId);
			expect(toParent.map(request => messageTexts(request.content))).toEqual(end === "fails" ? [turn("two")] : []);

			const fromRead = bank.operationReads.length;
			child.userTurn("question C");
			await child.endTurn();
			await child.exit();
			expect(bank.operationReads.slice(fromRead).some(read => read.operationId === operationId)).toBe(false);
			expect(bank.documentTexts()).toEqual([
				[...turn("one"), ...turn("two")],
				[...turn("A"), ...turn("B"), ...turn("C")],
			]);
		}
	});

	it("a copy that changed to last-turn retains still finishes the repair of its parent's append document", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const { copyFile, parentDocId, operationId } = await copyWithUnfinishedAppend(dir, bank);
		bank.failOperation(operationId);

		let reads = 0;
		bank.dropRead = id => id === operationId && ++reads === 2;
		const child = new Process(await reopen(dir, copyFile), bank);
		child.userTurn("question A");
		await child.endTurn();
		expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual(turn("one"));
		child.userTurn("question B");
		await child.endTurn();
		await child.exit();

		expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual([...turn("one"), ...turn("two")]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("A"), ...turn("B")]);
	});

	for (const [mode, config] of [
		["append", appendConfig()],
		["last-turn", {}],
	] as const) {
		it(`in ${mode} mode, a copy of a copy sends its own window before it reads its ancestors' writes, stops at the first read without an answer, and still repairs each ancestor's document`, async () => {
			const dir = tempDir();
			const bank = new FakeBank();
			const { copyFile, parentDocId, operationId: parentOp } = await copyWithUnfinishedAppend(dir, bank);
			bank.failOperation(parentOp);

			// The first copy leaves its parent's repair pending, and its own first write unanswered.
			bank.dropRead = () => true;
			const middle = new Process(await reopen(dir, copyFile), bank, appendConfig());
			bank.next("answer");
			const held = bank.next("fail-later", { hold: true });
			middle.userTurn("question in copy");
			middle.emitEnd();
			await arrival(held, "the first copy's own write");
			const middleDocId = heldRequest(held).documentId!;
			const middleOp = expectUuid(heldRequest(held).operationId);
			bank.failOperation(middleOp);
			const forked = await middle.sessionManager.fork();
			if (!forked) throw new Error("fork made no file");
			await middle.stop();

			bank.dropRead = id => id === parentOp || id === middleOp;
			const last = new Process(await reopen(dir, forked.newSessionFile), bank, config);
			for (const n of ["A", "B"]) {
				const fromReq = bank.requests.length;
				const fromRead = bank.operationReads.length;
				last.userTurn(`question ${n}`);
				await last.endTurn();
				const own = bank.requests
					.slice(fromReq)
					.find(request => messageTexts(request.content)[0] === `question ${n}`);
				const unanswered = bank.operationReads.slice(fromRead).filter(read => read.status === "unanswered");
				expect(unanswered).toHaveLength(1);
				expect(own!.seq).toBeLessThan(unanswered[0]!.seq);
			}

			// A read that never gets an answer keeps the other ancestor waiting for one retain at most.
			bank.dropRead = id => id === middleOp;
			for (const n of ["C", "D"]) {
				last.userTurn(`question ${n}`);
				await last.endTurn();
			}
			expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual([...turn("one"), ...turn("two")]);
			expect(bank.documents.has(middleDocId)).toBe(false);

			bank.dropRead = undefined;
			last.userTurn("question E");
			await last.endTurn();
			await last.exit();
			expect(messageTexts(bank.documents.get(middleDocId) ?? "")).toEqual(turn("in copy"));
			expectEachOnce(
				bank,
				["one", "two", "in copy", "A", "B", "C", "D", "E"].flatMap(n => turn(n)),
			);
		});
	}

	it("on a bank that keeps no document text, a copy never replaces its parent's document: the parent's newer turns stay, and the parent's own next retain repairs a lost write", async () => {
		for (const parentGoesOn of [
			"before the copy opens",
			"before its repair is due",
			"after its repair ended",
		] as const) {
			const dir = tempDir();
			const bank = new FakeBank();
			bank.storeDocumentText = false;
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			warn.mockClear();
			const { copyFile, parentFile, parentDocId, operationId } = await copyWithUnfinishedAppend(dir, bank);
			bank.failOperation(operationId);
			const parentTurnThree = async () => {
				const parent = new Process(await reopen(dir, parentFile), bank, appendConfig());
				parent.userTurn("question three");
				await parent.endTurn();
				await parent.exit();
				expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual(
					["one", "two", "three"].flatMap(n => turn(n)),
				);
			};
			if (parentGoesOn === "before the copy opens") await parentTurnThree();

			// The copy finishes the parent's unanswered write under its own id, then no read of it is answered.
			bank.dropRead = id => id === operationId;
			const child = new Process(await reopen(dir, copyFile), bank, appendConfig());
			let fromReq = bank.requests.length;
			child.userTurn("question A");
			await child.endTurn();
			expect(
				bank.requests.slice(fromReq).flatMap(req => (req.documentId === parentDocId ? [req.operationId] : [])),
			).toEqual([operationId]);
			bank.dropRead = undefined;
			if (parentGoesOn === "before its repair is due") await parentTurnThree();

			const parentText = bank.documents.get(parentDocId)!;
			fromReq = bank.requests.length;
			child.userTurn("question B");
			await child.endTurn();
			const fromRead = bank.operationReads.length;
			child.userTurn("question C");
			await child.endTurn();
			await child.enqueue();
			await child.exit();
			expect(bank.requests.slice(fromReq).filter(request => request.documentId === parentDocId)).toEqual([]);
			expect(bank.documents.get(parentDocId)).toBe(parentText);
			expect(bank.operationReads.slice(fromRead).some(read => read.operationId === operationId)).toBe(false);
			expect(warn.mock.calls.filter(([, context]) => context?.documentId === parentDocId)).toHaveLength(1);
			if (parentGoesOn === "after its repair ended") await parentTurnThree();
		}
	});

	it("on a bank that keeps no document text, a session that changed to last-turn retains repairs its own append document whole", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		bank.storeDocumentText = false;
		const first = new Process(newSession(dir), bank, appendConfig());
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two", "fail-later", { hold: true });
		bank.failOperation(expectUuid(held.operationId));

		const second = new Process(await reopen(dir, file), bank);
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();
		expect(messageTexts(bank.documents.get(held.documentId!) ?? "")).toEqual([...turn("one"), ...turn("two")]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	for (const keepsText of [true, false]) {
		it(`on a bank that keeps ${keepsText ? "" : "no "}document text, a copy never sends the whole replace of its parent's document that the earlier client left unanswered: the parent's newer turns stay`, async () => {
			for (const applied of [false, true]) {
				const dir = tempDir();
				const bank = new FakeBank();
				bank.storeDocumentText = keepsText;
				const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
				warn.mockClear();
				const { copyFile, parentFile, parentDocId, operationId } = await copyWithUnfinishedAppend(dir, bank);
				bank.failOperation(operationId);
				const earlier = new Process(await reopen(dir, copyFile), bank, appendConfig());
				earlier.userTurn("question A");
				const replaceId = await leaveEarlierCopyRepair(earlier, bank, applied);
				await earlier.exit();

				const parent = new Process(await reopen(dir, parentFile), bank, appendConfig());
				parent.userTurn("question three");
				await parent.endTurn();
				await parent.exit();
				const parentTexts = messageTexts(bank.documents.get(parentDocId)!);
				expect(new Set(parentTexts)).toEqual(new Set(["one", "two", "three"].flatMap(n => turn(n))));

				const fromReq = bank.requests.length;
				const copy = new Process(await reopen(dir, copyFile), bank, appendConfig());
				for (const n of ["B", "C"]) {
					copy.userTurn(`question ${n}`);
					await copy.endTurn();
				}
				const fromRead = bank.operationReads.length;
				copy.userTurn("question D");
				await copy.endTurn();
				await copy.exit();

				// What the bank has not applied goes as an append where that is possible, and stays the parent's where not.
				const repaired = keepsText && !applied ? [turn("two")] : [];
				const toParent = bank.requests.slice(fromReq).filter(request => request.documentId === parentDocId);
				expect(toParent.map(request => [request.updateMode, messageTexts(request.content)])).toEqual(
					repaired.map(texts => ["append", texts]),
				);
				expect(messageTexts(bank.documents.get(parentDocId)!)).toEqual([...parentTexts, ...repaired.flat()]);
				const own = [...bank.documents].flatMap(([id, text]) => (id === parentDocId ? [] : [messageTexts(text)]));
				expect(own).toEqual([["A", "B", "C", "D"].flatMap(n => turn(n))]);

				// The operation's status settles it: nothing is owed after that, and only a dropped repair is logged.
				expect(bank.operationReads.some(read => read.operationId === replaceId)).toBe(true);
				expect(bank.operationReads.slice(fromRead).some(read => read.operationId === replaceId)).toBe(false);
				const logged = warn.mock.calls.filter(([, context]) => context?.documentId === parentDocId);
				expect(logged).toHaveLength(!keepsText && !applied ? 1 : 0);
			}
		});
	}

	it("a copy sends its parent's unanswered `/memory enqueue` again under the parent's operation id where the record shows whose it is, and never sends it where it does not", async () => {
		Bun.env.OMP_HINDSIGHT_TEST_ISSUE = "ACME-1";
		for (const entityKeys of [["issue"], []]) {
			const dir = tempDir();
			const bank = new FakeBank();
			const config = appendConfig({
				"hindsight.retainMetadata": { issue: "env:OMP_HINDSIGHT_TEST_ISSUE" },
				"hindsight.retainEntityKeys": entityKeys,
			});
			const parent = new Process(newSession(dir), bank, config);
			parent.userTurn("question one");
			await parent.endTurn();
			const held = bank.next("drop-and-hold");
			void parent.enqueue();
			await arrival(held, "the parent's /memory enqueue");
			const { documentId, operationId } = heldRequest(held);
			const forked = await parent.sessionManager.fork();
			if (!forked) throw new Error("fork made no file");
			await parent.stop();

			const fromReq = bank.requests.length;
			const copy = new Process(await reopen(dir, forked.newSessionFile), bank, config);
			for (const n of ["A", "B"]) {
				copy.userTurn(`question ${n}`);
				await copy.endTurn();
			}
			await copy.exit();
			const toParent = bank.requests.slice(fromReq).filter(request => request.documentId === documentId);
			expect(toParent.map(request => request.operationId)).toEqual(entityKeys.length > 0 ? [operationId] : []);
			expectEachOnce(bank, [...turn("one"), ...turn("A"), ...turn("B")]);
		}
	});

	it("a session the earlier client left after a whole replace the bank refused as too large gets every window the bank lacks, and no other", async () => {
		for (const wentOn of [[], ["four", "five"]]) {
			const dir = tempDir();
			const bank = new FakeBank();
			const first = new Process(newSession(dir), bank, appendConfig());
			first.userTurn("question one");
			await first.endTurn();
			const failQ2 = bank.next("fail-later");
			first.userTurn("question two");
			await first.endTurn();
			await arrival(failQ2, "the fail-later append of question two");
			bank.failOperation(expectUuid(heldRequest(failQ2).operationId));
			first.userTurn("question three");
			await writeEarlierWholeReplace(first, bank, "three", "refused");
			for (const n of wentOn) {
				first.userTurn(`question ${n}`);
				await writeEarlierAppend(first, bank, n);
			}
			const file = sessionFileOf(first.sessionManager);
			await first.exit();

			const fromReq = bank.requests.length;
			const second = new Process(await reopen(dir, file), bank, appendConfig());
			for (const n of ["six", "seven"]) {
				second.userTurn(`question ${n}`);
				await second.endTurn();
			}
			await second.exit();

			const next = bank.requests.slice(fromReq);
			expect(next.map(req => [req.updateMode, messageTexts(req.content)])).toEqual([
				["append", ["two", "three", "six"].flatMap(n => turn(n))],
				["append", turn("seven")],
			]);
			expectEachOnce(
				bank,
				["one", "two", "three", ...wentOn, "six", "seven"].flatMap(n => turn(n)),
			);
		}
	});

	for (const status of [422, 413] as const) {
		it(`a ${status} on an append that carries an earlier window passes over the new window alone: the carried one goes in an append of its own`, async () => {
			const bank = new FakeBank();
			const omp = new Process(newSession(tempDir()), bank, appendConfig());
			omp.userTurn("question one");
			await omp.endTurn();
			const failQ2 = bank.next("fail-later");
			omp.userTurn("question two");
			await omp.endTurn();
			await arrival(failQ2, "the fail-later append of question two");
			bank.failOperation(expectUuid(heldRequest(failQ2).operationId));

			const fromReq = bank.requests.length;
			bank.next(`status:${status}`);
			for (const n of ["three", "four"]) {
				omp.userTurn(`question ${n}`);
				await omp.endTurn();
			}
			await omp.exit();

			expect(bank.requests.slice(fromReq).map(req => messageTexts(req.content))).toEqual([
				[...turn("two"), ...turn("three")],
				turn("two"),
				turn("four"),
			]);
			expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("four")]);
		});
	}

	it("a bank that also refuses the carried windows alone gets them no more, and later turns still reach it", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		omp.userTurn("question one");
		await omp.endTurn();
		const failQ2 = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));

		const fromReq = bank.requests.length;
		bank.next("status:422");
		bank.next("status:422");
		for (const n of ["three", "four", "five"]) {
			omp.userTurn(`question ${n}`);
			await omp.endTurn();
		}
		await omp.exit();

		expect(bank.requests.slice(fromReq).map(req => messageTexts(req.content))).toEqual([
			[...turn("two"), ...turn("three")],
			turn("two"),
			turn("four"),
			turn("five"),
		]);
		expectEachOnce(bank, [...turn("one"), ...turn("four"), ...turn("five")]);
	});

	it("a carried window the bank refused alone stays passed over: no later /memory enqueue sends it, also after a restart", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		first.userTurn("question one");
		await first.endTurn();
		const failQ2 = bank.next("fail-later");
		first.userTurn("question two");
		await first.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));
		// The bank refuses every write that holds question two, from here on.
		bank.refuseStatus = request => (request.content.includes("question two") ? 422 : undefined);

		const fromReq = bank.requests.length;
		for (const n of ["three", "four"]) {
			first.userTurn(`question ${n}`);
			await first.endTurn();
		}
		await first.enqueue();
		const file = sessionFileOf(first.sessionManager);
		await first.exit();
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		await second.enqueue();
		await second.exit();

		const whole = [...turn("one"), ...turn("four")];
		expect(bank.requests.slice(fromReq).map(req => [req.updateMode, messageTexts(req.content)])).toEqual([
			["append", [...turn("two"), ...turn("three")]],
			["append", turn("two")],
			["append", turn("four")],
			["replace", whole],
			["replace", whole],
		]);
		expectEachOnce(bank, whole);
	});

	it("a 422 on the replace of /memory enqueue leaves the window the bank lacks owed: it goes as an append", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		omp.userTurn("question one");
		await omp.endTurn();
		const failQ2 = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));

		const fromReq = bank.requests.length;
		bank.next("status:422");
		await omp.enqueue();
		omp.userTurn("question three");
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests.slice(fromReq).map(req => [req.updateMode, messageTexts(req.content)])).toEqual([
			["replace", [...turn("one"), ...turn("two")]],
			["append", turn("two")],
			["append", turn("three")],
		]);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("operations the bank has forgotten behind the newest plain append are not sent again", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		for (const n of ["one", "two", "three"]) {
			omp.userTurn(`question ${n}`);
			await omp.endTurn();
		}
		const failQ4 = bank.next("fail-later");
		omp.userTurn("question four");
		await omp.endTurn();
		await arrival(failQ4, "the fail-later append of question four");
		for (const request of bank.requests.slice(0, 3)) bank.forgetOperation(expectUuid(request.operationId));
		bank.failOperation(expectUuid(heldRequest(failQ4).operationId));

		const fromReq = bank.requests.length;
		omp.userTurn("question five");
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests.slice(fromReq).map(req => messageTexts(req.content))).toEqual([
			[...turn("four"), ...turn("five")],
		]);
		expectEachOnce(
			bank,
			["one", "two", "three", "four", "five"].flatMap(n => turn(n)),
		);
	});

	it("a repair reaches back no further than the newest write the bank completed", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		omp.userTurn("question one");
		await omp.endTurn();
		const failQ2 = bank.next("fail-later");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));
		omp.userTurn("question three");
		await omp.endTurn();
		const failReplace = bank.next("fail-later");
		omp.userTurn("question four");
		await omp.enqueue();
		await arrival(failReplace, "the fail-later replace of /memory enqueue");
		bank.failOperation(expectUuid(heldRequest(failReplace).operationId));

		const fromReq = bank.requests.length;
		omp.userTurn("question five");
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests.slice(fromReq).map(req => messageTexts(req.content))).toEqual([
			[...turn("four"), ...turn("five")],
		]);
		expectEachOnce(
			bank,
			["one", "two", "three", "four", "five"].flatMap(n => turn(n)),
		);
	});

	it("a replace of what the bank already holds leaves the stored text byte for byte as the appends made it", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		for (const n of ["one", "two", "three"]) {
			omp.userTurn(`question ${n}`);
			await omp.endTurn();
		}
		const [documentId] = bank.documents.keys();
		const appended = bank.documents.get(documentId!);
		await omp.enqueue();
		await omp.exit();

		expect(bank.requests.at(-1)!.updateMode).toBe("replace");
		expect(bank.documents.get(documentId!)).toBe(appended!);
	});

	it("after a partial resume, a window the bank refused before the compaction cut is not carried again", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		pad(first, 1100 * KiB);
		first.userTurn("question one");
		await first.endTurn();
		const failQ2 = bank.next("fail-later");
		first.userTurn("question two");
		await first.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));
		// The append of three, carrying two, is refused; two then goes alone, and that append fails too.
		bank.next("status:422");
		const failAlone = bank.next("fail-later");
		first.userTurn("question three");
		await first.endTurn();
		await arrival(failAlone, "the append of question two alone");
		bank.failOperation(expectUuid(heldRequest(failAlone).operationId));
		// The next window moves the position past the refused one, and its append fails as well.
		const failQ4 = bank.next("fail-later");
		first.userTurn("question four");
		await first.endTurn();
		await arrival(failQ4, "the fail-later append of question four");
		bank.failOperation(expectUuid(heldRequest(failQ4).operationId));
		// A fifth window, whose append fails too, moves the position and its overlap turns past the refused claim,
		// and turns that no retain sends push the claim behind the turns the bound keeps whole.
		const failQ5 = bank.next("fail-later");
		first.userTurn("question five");
		await first.endTurn();
		await arrival(failQ5, "the fail-later append of question five");
		bank.failOperation(expectUuid(heldRequest(failQ5).operationId));
		const unsent = Array.from({ length: 8 }, (_, index) => `unsent ${index}`);
		for (const text of unsent) first.userTurn(text);
		const kept = first.sessionManager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		first.reply("reply to kept");
		first.sessionManager.appendCompaction("summary", undefined, kept, 1000);
		const file = sessionFileOf(first.sessionManager);
		await first.exit();

		const before = { ...SessionManager.transcriptLoads };
		const manager = await reopen(dir, file);
		expect(pathSince(before)).toBe("partial");
		const second = new Process(manager, bank, appendConfig());
		const fromReq = bank.requests.length;
		await second.endTurn();
		await second.exit();

		const rest = [...unsent.flatMap(text => [text, `reply to ${text}`]), "kept", "reply to kept"];
		expect(bank.requests.slice(fromReq).map(req => messageTexts(req.content))).toEqual([
			[...turn("two"), ...turn("four"), ...turn("five"), ...rest],
		]);
		expect(manager.isHistoryLoaded()).toBe(false);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("four"), ...turn("five"), ...rest]);
	});

	for (const [after, accepted, refused] of [
		["accepted writes and then two refused ones", ["one", "two", "three"], ["x", "y"]],
		// With no write ever accepted, a third refusal puts the first refused claim before the bound.
		["three refused writes and none accepted", [], ["x", "y", "z"]],
	] as const) {
		it(`after ${after}, a compaction and a partial resume, the session goes on retaining`, async () => {
			const dir = tempDir();
			const bank = new FakeBank();
			const first = new Process(newSession(dir), bank, appendConfig());
			pad(first, 1100 * KiB);
			for (const n of accepted) {
				first.userTurn(`question ${n}`);
				await first.endTurn();
			}
			for (const n of refused) {
				bank.next("status:422");
				first.userTurn(`question ${n}`);
				await first.endTurn();
			}
			const unsent = Array.from({ length: 8 }, (_, index) => `unsent ${index}`);
			for (const text of unsent) first.userTurn(text);
			const kept = first.sessionManager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			first.reply("reply to kept");
			first.sessionManager.appendCompaction("summary", undefined, kept, 1000);
			const file = sessionFileOf(first.sessionManager);
			await first.exit();

			const before = { ...SessionManager.transcriptLoads };
			const manager = await reopen(dir, file);
			expect(pathSince(before)).toBe("partial");
			const second = new Process(manager, bank, appendConfig());
			const fromReq = bank.requests.length;
			for (const n of ["six", "seven"]) {
				second.userTurn(`question ${n}`);
				await second.endTurn();
			}
			await second.exit();

			const rest = [...unsent.flatMap(text => [text, `reply to ${text}`]), "kept", "reply to kept"];
			expect(bank.requests.slice(fromReq).map(req => messageTexts(req.content))).toEqual([
				[...rest, ...turn("six")],
				turn("seven"),
			]);
			expectEachOnce(bank, [...accepted.flatMap(n => turn(n)), ...rest, ...turn("six"), ...turn("seven")]);
		});
	}

	it("a session with an unfinished last-turn record finishes it under its own id before its append document starts", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank);
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const { request: held, file } = await holdAndStop(first, "question two", "drop-and-hold");
		expect(held.documentId).toContain("-r-");

		const from = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		const resumed = bank.requests.slice(from);
		expect(resumed).toHaveLength(2);
		expect(resumed[0]?.documentId).toBe(held.documentId);
		expect(resumed[0]?.content).toBe(held.content);
		expectAppendDocumentId(resumed[1]?.documentId, headerId);
		expect(resumed[1]?.updateMode).toBe("replace");
		expect(messageTexts(resumed[1]?.content ?? "")).toEqual(turn("three"));
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("a session switch during an append's flush sends nothing from the file it left, and that file's next retain sends the window once", async () => {
		const dir = tempDir();
		const otherFile = await otherSession(dir, appendConfig());
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		const file = sessionFileOf(first.sessionManager);

		const sentOnOther = requestsWhileOn(bank, first.sessionManager, otherFile);
		switchDuringNextFlush(first.sessionManager, otherFile);
		const reqsBeforeSwitch = bank.requests.length;
		first.userTurn("question two");
		await first.endTurn();
		expect(sentOnOther).toEqual([]);
		expect(bank.requests).toHaveLength(reqsBeforeSwitch);
		await first.exit();

		const second = new Process(await reopen(dir, file), bank, appendConfig());
		await second.endTurn();
		await second.exit();

		expect(bank.documents.size).toBe(1);
		expect([...bank.documents.keys()][0]).toBe(docId);
		expectEachOnce(bank, [...turn("one"), ...turn("two")]);
	});

	it("a replace waits for an earlier append that the bank will retry, and the document holds each message once", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);
		omp.userTurn("question one");
		await omp.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const pending = bank.next("pending-retry");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(pending, "the pending-retry append of question two");
		const op2 = expectUuid(heldRequest(pending).operationId);

		const reqsBeforeEnqueue = bank.requests.length;
		await omp.enqueue();
		// No replace may be sent while the earlier append's operation is still open.
		expect(bank.requests).toHaveLength(reqsBeforeEnqueue);

		bank.runOperation(op2);
		const readsBeforeRetry = bank.operationReads.length;
		await omp.enqueue();
		await omp.exit();

		const completedRead = bank.operationReads
			.slice(readsBeforeRetry)
			.find(read => read.operationId === op2 && read.status === "completed");
		const replace = bank.requests.slice(reqsBeforeEnqueue).find(req => req.updateMode === "replace");
		expect(completedRead).toBeDefined();
		expect(replace).toBeDefined();
		expect(replace?.documentId).toBe(docId);
		expect(completedRead!.seq).toBeLessThan(replace!.seq);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two")]);
	});

	it("an append waits for an earlier replace that the bank will retry, also across a restart, and the session's last turn reaches the document with no further turn", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question A");
		await first.endTurn();
		first.userTurn("question B");
		await first.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const pendingReplace = bank.next("pending-retry");
		await first.enqueue();
		await arrival(pendingReplace, "the pending-retry replace of A and B");
		const replaceReq = heldRequest(pendingReplace);
		expect(replaceReq.updateMode).toBe("replace");
		const replaceOpId = expectUuid(replaceReq.operationId);

		const reqsBeforeC = bank.requests.length;
		first.userTurn("question C");
		await first.endTurn();
		expect(bank.requests).toHaveLength(reqsBeforeC);

		const file = sessionFileOf(first.sessionManager);
		await first.stop();

		vi.useFakeTimers();
		try {
			const second = new Process(await reopen(dir, file), bank, appendConfig());
			second.userTurn("question D");
			await second.endTurn();
			expect(bank.requests).toHaveLength(reqsBeforeC);

			bank.runOperation(replaceOpId);
			const readsBeforeTimer = bank.operationReads.length;
			const expectedAppend = bank.next("answer");

			// Drive the held retain's backoff timer (2s, 4s, 8s, ...) with no further turn and no /memory enqueue.
			vi.advanceTimersByTime(60_000);
			vi.useRealTimers();
			await arrival(expectedAppend, "the timer-triggered append of C and D");
			const appendReq = heldRequest(expectedAppend);

			const completedRead = bank.operationReads
				.slice(readsBeforeTimer)
				.find(read => read.operationId === replaceOpId && read.status === "completed");
			expect(completedRead).toBeDefined();
			expect(appendReq.updateMode).toBe("append");
			expect(appendReq.documentId).toBe(docId);
			expect(completedRead!.seq).toBeLessThan(appendReq.seq);
			expect(messageTexts(appendReq.content)).toEqual([...turn("C"), ...turn("D")]);
			expect(bank.documents.size).toBe(1);
			expectEachOnce(bank, [...turn("A"), ...turn("B"), ...turn("C"), ...turn("D")]);
			await second.exit();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a retry held for one session sends nothing after a switch to another session", async () => {
		const dir = tempDir();
		const otherFile = await otherSession(dir, appendConfig());
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, appendConfig());
		omp.userTurn("question one");
		await omp.endTurn();
		const pending = bank.next("pending-retry");
		omp.userTurn("question two");
		await omp.endTurn();
		await arrival(pending, "the pending-retry append of question two");

		vi.useFakeTimers();
		try {
			const reqsBeforeEnqueue = bank.requests.length;
			// `/memory enqueue` is held behind the open append: its replace waits for the timer.
			await omp.enqueue();
			expect(bank.requests).toHaveLength(reqsBeforeEnqueue);

			await switchTo(omp, otherFile);
			const otherHeaderId = headerIdOf(omp);
			const fromSwitch = bank.requests.length;
			vi.advanceTimersByTime(60_000);
			vi.useRealTimers();
			await omp.retainsSettled();

			const afterSwitch = bank.requests.slice(fromSwitch);
			expect(afterSwitch.filter(request => request.documentId?.startsWith(`${otherHeaderId}-a-`))).toEqual([]);
			expect(afterSwitch.filter(request => request.updateMode === "replace")).toEqual([]);
			await omp.exit();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a session's first append-mode retain on a bank that does not exist yet creates it, reads its config and reaches the document", async () => {
		const bank = new FakeBank();
		const omp = new Process(newSession(tempDir()), bank, appendConfig());
		const headerId = headerIdOf(omp);

		omp.userTurn("question one");
		await omp.endTurn();
		await omp.exit();

		expect(bank.bankCreates.length).toBeGreaterThanOrEqual(1);
		expect(bank.bankConfigReads.length).toBeGreaterThanOrEqual(1);
		expect(bank.bankConfigReads[0]?.status).toBe(200);
		expect(bank.bankCreates[0]!.seq).toBeLessThan(bank.bankConfigReads[0]!.seq);
		expect(bank.documents.size).toBe(1);
		expectAppendDocumentId([...bank.documents.keys()][0], headerId);
		expectEachOnce(bank, turn("one"));
	});

	// K2
	it("with the store mask on, an append stopped after its send is resent after the resume with the same request body and operation id", async () => {
		const textSecret = "k2-body-secret-9b4e";
		const metaSecret = "k2-meta-secret";
		const fileSecret = "k2-file-secret";
		const issueValue = `ACME-${metaSecret}`;
		const filePath = `src/${fileSecret}-mod.ts`;
		Bun.env.OMP_HINDSIGHT_TEST_ISSUE = issueValue;
		const config = appendConfig({
			"hindsight.retainMetadata": { issue: "env:OMP_HINDSIGHT_TEST_ISSUE" },
			"hindsight.retainEntityKeys": ["issue"],
		});
		const cases: [mode: HoldMode, label: string][] = [
			["store-and-hold", "the bank stored the append"],
			["drop-and-hold", "the bank did not store the append"],
		];

		for (const [mode, label] of cases) {
			const dir = tempDir();
			const bank = new FakeBank();
			const sessionManager = newSession(dir);
			const store = maskedStore(dir.path());
			store.hold({
				TEXT_SECRET_TOKEN: textSecret,
				META_SECRET_TOKEN: metaSecret,
				FILE_SECRET_TOKEN: fileSecret,
			});
			store.bind(sessionManager);
			const first = new Process(sessionManager, bank, config);
			const headerId = headerIdOf(first);
			first.userTurn("question one");
			await first.endTurn();

			const held = bank.next(mode);
			const questionTwo = `question two about ${textSecret}`;
			const replyTwo = `reply to question two about ${textSecret}`;
			appendToolTurn(first, questionTwo, replyTwo, [
				{ id: "call-read-k2", name: "read", args: { path: filePath }, resultText: "file body" },
			]);
			first.emitEnd();
			await arrival(held, `the append of question two (${label})`);
			const firstSend = heldRequest(held);
			const file = sessionFileOf(sessionManager);
			await first.stop();

			const from = bank.requests.length;
			const reopened = await reopen(dir, file);
			store.bind(reopened);
			const second = new Process(reopened, bank, config);
			second.userTurn("question three");
			await second.endTurn();
			await second.exit();

			const maskedText = store.mask(textSecret);
			const maskedIssue = store.mask(issueValue);
			const maskedFile = store.mask(filePath);
			const docId = expectAppendDocumentId(firstSend.documentId, headerId);
			const opId = expectUuid(firstSend.operationId);
			expect(firstSend.updateMode, label).toBe("append");
			expect(firstSend.content, label).toContain(maskedText);
			expect(firstSend.content, label).toContain(maskedFile);
			expect(firstSend.content, label).not.toContain(textSecret);
			expect(firstSend.content, label).not.toContain(fileSecret);
			expect(firstSend.metadata, label).toEqual({ session_id: headerId, issue: maskedIssue });
			expect(firstSend.metadata?.issue, label).not.toContain(metaSecret);
			expect(sortEntities(firstSend.entities), label).toEqual(
				sortEntities([
					{ text: maskedIssue, type: "issue" },
					{ text: maskedFile, type: "file" },
				]),
			);
			expect(JSON.stringify(firstSend.entities), label).not.toContain(metaSecret);
			expect(JSON.stringify(firstSend.entities), label).not.toContain(fileSecret);

			const resend = bank.requests[from];
			expect(resend?.documentId, label).toBe(docId);
			expect(resend?.updateMode, label).toBe("append");
			expect(resend?.operationId, label).toBe(opId);
			expect(resend?.content, label).toBe(firstSend.content);
			expect(resend?.context, label).toBe(firstSend.context);
			expect(resend?.metadata, label).toEqual(firstSend.metadata);
			expect(resend?.entities, label).toEqual(firstSend.entities);

			expect(bank.documents.size, label).toBe(1);
			expectEachOnce(bank, [
				...turn("one"),
				store.mask(questionTwo),
				store.mask(replyTwo),
				store.mask(`read ${filePath}`),
				...turn("three"),
			]);
		}
	});
});

describe("Hindsight append retain: actions, metadata and cut texts", () => {
	beforeEach(() => {
		startClock();
		Bun.env.OMP_HINDSIGHT_TEST_ISSUE = "ACME-1";
		Bun.env.OMP_HINDSIGHT_TEST_ROLE = "builder";
	});
	afterEach(() => {
		delete Bun.env.OMP_HINDSIGHT_TEST_ISSUE;
		delete Bun.env.OMP_HINDSIGHT_TEST_ROLE;
		stopClock();
	});

	const actionsConfig = (overrides: Readonly<Record<string, unknown>> = {}) =>
		appendConfig({
			"hindsight.retainMetadata": {
				issue: "env:OMP_HINDSIGHT_TEST_ISSUE",
				repository: "repository",
				commit: "commit",
				role: "env:OMP_HINDSIGHT_TEST_ROLE",
			},
			"hindsight.retainEntityKeys": ["issue"],
			...overrides,
		});

	it("a turn that reads a file, edits a file and runs a command sends one action turn for each call, and none of the tools' output", async () => {
		const dir = tempDir();
		const headCommit = await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		const headerId = headerIdOf(omp);
		const secretToolOutput = "UNIQUE_TOOL_OUTPUT_SENTENCE_MUST_NOT_BE_RETAINED";

		appendToolTurn(omp, "inspect and update the widget", "Working on the widget now.", [
			{
				id: "call-read",
				name: "read",
				args: { path: path.join(dir.path(), "src/a.ts:1-20") },
				resultText: `${secretToolOutput} from read`,
			},
			{
				id: "call-edit",
				name: "edit",
				args: { input: "[src/b.ts#ABCD]\nPUT 1-1:\n+export const x = 1;\n" },
				resultText: `${secretToolOutput} from edit`,
				details: {
					path: path.join(dir.path(), "src/b.ts"),
					diff: "--- a/src/b.ts\n+++ b/src/b.ts\n-export const x = 0;\n+export const x = 1;\n",
				},
			},
			{
				id: "call-bash",
				name: "bash",
				args: { command: "echo build step\nbun test src/b.test.ts" },
				resultText: `${secretToolOutput} from bash`,
			},
		]);
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests).toHaveLength(1);
		const req = bank.requests[0]!;
		const docId = expectAppendDocumentId(req.documentId, headerId);
		expect(actionTexts(req.content)).toEqual([
			"read src/a.ts",
			"edit src/b.ts",
			"bash echo build step\nbun test src/b.test.ts",
		]);
		for (const r of bank.requests) {
			expect(r.content).not.toContain(secretToolOutput);
		}
		expect(req.metadata).toEqual({
			session_id: headerId,
			issue: "ACME-1",
			repository: "acme/demo",
			commit: headCommit,
			role: "builder",
		});
		expect(sortEntities(req.entities)).toEqual(
			sortEntities([
				{ text: "ACME-1", type: "issue" },
				{ text: "src/a.ts", type: "file" },
				{ text: "src/b.ts", type: "file" },
			]),
		);
		expect(bank.documentMetadata.get(docId)).toEqual(req.metadata);
		expect(sortEntities(bank.documentEntities.get(docId))).toEqual(sortEntities(req.entities));
	});

	it("a message that holds a matching text beside its own text sends only its own text; a message that is only a matching text is left out", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const config = actionsConfig({
			"hindsight.retainExcludePatterns": ["^Working copy: .*$", "^Step \\d+ of \\d+: .*$"],
		});
		const omp = new Process(newSession(dir), bank, config);
		const headerId = headerIdOf(omp);

		omp.sessionManager.appendMessage({
			role: "user",
			content: "Working copy: /acme/workspace\nFix the widget cache invalidation bug.\nStep 1 of 3: implement",
			timestamp: Date.now(),
		});
		omp.reply("Investigating cache invalidation.");
		// A turn end here gives the first message its own window: with no marker and
		// retainEveryNTurns 1, a session's first window holds only its last user turn.
		await omp.endTurn();
		omp.sessionManager.appendMessage({
			role: "user",
			content: "Working copy: /acme/workspace\nStep 2 of 3: verify",
			timestamp: Date.now(),
		});
		omp.userTurn("follow-up task question");
		await omp.endTurn();
		omp.userTurn("later turn question");
		await omp.endTurn();
		await omp.enqueue();
		await omp.exit();

		expect(bank.documents.size).toBe(1);
		const docId = expectAppendDocumentId([...bank.documents.keys()][0], headerId);
		for (const req of bank.requests) {
			expect(req.content).not.toContain("Working copy: /acme/workspace");
			expect(req.content).not.toContain("Step 1 of 3: implement");
			expect(req.content).not.toContain("Step 2 of 3: verify");
		}
		const docText = bank.documents.get(docId) ?? "";
		expect(messageTexts(docText)).toEqual([
			"Fix the widget cache invalidation bug.",
			"Investigating cache invalidation.",
			"follow-up task question",
			"reply to follow-up task question",
			"later turn question",
			"reply to later turn question",
		]);
	});

	it("an assistant entry with tool calls and no text sends its action turns", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		const headerId = headerIdOf(omp);

		appendToolTurn(omp, "read src/only-tools.ts", undefined, [
			{
				id: "call-read-1",
				name: "read",
				args: { path: "src/only-tools.ts" },
				resultText: "file content",
			},
		]);
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests).toHaveLength(1);
		expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		const blocks = transcriptBlocks(bank.requests[0]?.content ?? "");
		expect(blocks.some(block => block.role === "assistant")).toBe(false);
		expect(actionTexts(bank.requests[0]?.content ?? "")).toEqual(["read src/only-tools.ts"]);
	});

	it("each tool names its targets", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const cwd = dir.path();

		interface ToolInventoryCase {
			tool: string;
			caseName: string;
			args: Record<string, unknown>;
			resultText?: string;
			details?: unknown;
			expectedAction: string;
			expectedFileEntities: string[];
			mustNotContain?: string[];
		}

		const TOOL_CASES: ToolInventoryCase[] = [
			{
				tool: "read",
				caseName: "read with line selector",
				args: { path: path.join(cwd, "src/read-target.ts:10-20") },
				resultText: "read result body",
				expectedAction: "read src/read-target.ts",
				expectedFileEntities: ["src/read-target.ts"],
			},
			{
				tool: "write",
				caseName: "write changed file",
				args: { path: "src/written.ts", content: "export const a = 1;" },
				details: { resolvedPath: path.join(cwd, "src/written.ts") },
				expectedAction: "write src/written.ts",
				expectedFileEntities: ["src/written.ts"],
			},
			{
				tool: "write",
				caseName: "write touchesNoFiles",
				args: { path: "src/noop-write.ts", content: "noop" },
				details: { touchesNoFiles: true },
				expectedAction: "write src/noop-write.ts",
				expectedFileEntities: [],
			},
			{
				tool: "edit",
				caseName: "edit two-file result",
				args: { input: "[src/e1.ts#ABCD]\nPUT 1-1:\n+a\n[src/e2.ts#EF01]\nPUT 1-1:\n+b\n" },
				details: {
					diff: "+a\n+b",
					perFileResults: [
						{ path: path.join(cwd, "src/e1.ts"), diff: "+a" },
						{ path: path.join(cwd, "src/e2.ts"), diff: "+b" },
					],
				},
				expectedAction: "edit src/e1.ts, src/e2.ts",
				expectedFileEntities: ["src/e1.ts", "src/e2.ts"],
			},
			{
				tool: "edit",
				caseName: "edit move",
				args: { input: "[src/old-name.ts#ABCD]\nMV src/new-name.ts\n" },
				details: {
					diff: "rename",
					path: path.join(cwd, "src/new-name.ts"),
					sourcePath: path.join(cwd, "src/old-name.ts"),
					move: path.join(cwd, "src/new-name.ts"),
				},
				expectedAction: "edit src/old-name.ts, src/new-name.ts",
				expectedFileEntities: ["src/old-name.ts", "src/new-name.ts"],
			},
			{
				tool: "edit",
				caseName: "edit changed nothing",
				args: { input: "[src/failed-edit.ts#ABCD]\nPUT 1-1:\n+x\n" },
				details: { diff: "" },
				expectedAction: "edit src/failed-edit.ts",
				expectedFileEntities: [],
			},
			{
				tool: "ast_edit",
				caseName: "ast_edit applied",
				args: { ops: [{ pat: "oldFn($X)", out: "newFn($X)" }], paths: ["src/**/*.ts"] },
				details: {
					totalReplacements: 2,
					filesTouched: 2,
					filesSearched: 4,
					applied: true,
					limitReached: false,
					files: ["src/ae1.ts", "src/ae2.ts"],
				},
				expectedAction: "ast_edit src/ae1.ts, src/ae2.ts",
				expectedFileEntities: ["src/ae1.ts", "src/ae2.ts"],
			},
			{
				tool: "ast_edit",
				caseName: "ast_edit previewed",
				args: { ops: [{ pat: "oldFn($X)", out: "newFn($X)" }], paths: ["src/**/*.ts"] },
				details: {
					totalReplacements: 2,
					filesTouched: 2,
					filesSearched: 4,
					applied: false,
					limitReached: false,
					files: ["src/ae1.ts", "src/ae2.ts"],
				},
				expectedAction: "ast_edit src/**/*.ts",
				expectedFileEntities: [],
			},
			{
				tool: "ast_grep",
				caseName: "ast_grep search",
				args: { pat: "foo($X)", path: "src" },
				resultText: "src/ast-hit-1.ts:1\nsrc/ast-hit-2.ts:2",
				expectedAction: "ast_grep foo($X), src",
				expectedFileEntities: [],
				mustNotContain: ["src/ast-hit-1.ts", "src/ast-hit-2.ts"],
			},
			{
				tool: "grep",
				caseName: "grep search",
				args: { pattern: "needle", path: "src" },
				resultText: "src/grep-hit-1.ts:1\nsrc/grep-hit-2.ts:2",
				expectedAction: "grep needle, src",
				expectedFileEntities: [],
				mustNotContain: ["src/grep-hit-1.ts", "src/grep-hit-2.ts"],
			},
			{
				tool: "glob",
				caseName: "glob search",
				args: { path: "src/**/*.ts" },
				resultText: "src/glob-hit-1.ts\nsrc/glob-hit-2.ts",
				expectedAction: "glob src/**/*.ts",
				expectedFileEntities: [],
				mustNotContain: ["src/glob-hit-1.ts", "src/glob-hit-2.ts"],
			},
			{
				tool: "find",
				caseName: "find search",
				args: { query: "retry loop", grep_keywords: ["retry"], path: "src" },
				resultText: "src/find-hit-1.ts:1-10\nsrc/find-hit-2.ts:5-12",
				expectedAction: "find retry loop, src",
				expectedFileEntities: [],
				mustNotContain: ["src/find-hit-1.ts", "src/find-hit-2.ts"],
			},
			{
				tool: "bash",
				caseName: "bash three-line command",
				args: { command: "echo line one\necho line two\necho line three" },
				resultText: "line one\nline two\nline three",
				expectedAction: "bash echo line one\necho line two\necho line three",
				expectedFileEntities: [],
			},
			{
				tool: "web_search",
				caseName: "web_search query",
				args: { query: "acme widget compiler" },
				expectedAction: "web_search acme widget compiler",
				expectedFileEntities: [],
			},
			{
				tool: "recall",
				caseName: "recall query",
				args: { query: "prior decisions" },
				expectedAction: "recall prior decisions",
				expectedFileEntities: [],
			},
			{
				tool: "reflect",
				caseName: "reflect query",
				args: { query: "architecture trade-offs" },
				expectedAction: "reflect architecture trade-offs",
				expectedFileEntities: [],
			},
			{
				tool: "manage_skill",
				caseName: "manage_skill name",
				args: { action: "create", name: "alpha-skill", description: "desc", body: "body" },
				expectedAction: "manage_skill alpha-skill",
				expectedFileEntities: [],
			},
			{
				tool: "goal",
				caseName: "goal id",
				args: { action: "get", id: "goal-1" },
				expectedAction: "goal goal-1",
				expectedFileEntities: [],
			},
			{
				tool: "lsp",
				caseName: "lsp path",
				args: { action: "diagnostics", path: "src/lsp-checked.ts" },
				expectedAction: "lsp src/lsp-checked.ts",
				expectedFileEntities: [],
			},
			{
				tool: "github",
				caseName: "github id",
				args: { op: "issue_view", id: "42" },
				expectedAction: "github 42",
				expectedFileEntities: [],
			},
			{
				tool: "security_scan",
				caseName: "security_scan no target",
				args: { action: "status", scan_id: "scan-1" },
				expectedAction: "security_scan",
				expectedFileEntities: [],
			},
			{
				tool: "ask",
				caseName: "ask no target",
				args: { questions: [{ id: "q1", question: "Proceed?" }] },
				expectedAction: "ask",
				expectedFileEntities: [],
			},
			{
				tool: "debug",
				caseName: "debug no target",
				args: { action: "status" },
				expectedAction: "debug",
				expectedFileEntities: [],
			},
			{
				tool: "ida",
				caseName: "ida no target",
				args: { action: "list" },
				expectedAction: "ida",
				expectedFileEntities: [],
			},
			{
				tool: "eval",
				caseName: "eval no target",
				args: { code: "1 + 1" },
				expectedAction: "eval",
				expectedFileEntities: [],
			},
			{
				tool: "checkpoint",
				caseName: "checkpoint no target",
				args: { goal: "check parser" },
				expectedAction: "checkpoint",
				expectedFileEntities: [],
			},
			{
				tool: "rewind",
				caseName: "rewind no target",
				args: { report: "found root cause" },
				expectedAction: "rewind",
				expectedFileEntities: [],
			},
			{
				tool: "context_notes",
				caseName: "context_notes no target",
				args: { action: "list" },
				expectedAction: "context_notes",
				expectedFileEntities: [],
			},
			{
				tool: "new_context",
				caseName: "new_context no target",
				args: { summary: "fresh start" },
				expectedAction: "new_context",
				expectedFileEntities: [],
			},
			{
				tool: "task",
				caseName: "task no target",
				args: { agent: "worker", tasks: [{ id: "t1", description: "do work" }] },
				expectedAction: "task",
				expectedFileEntities: [],
			},
			{
				tool: "wait",
				caseName: "wait no target",
				args: {},
				expectedAction: "wait",
				expectedFileEntities: [],
			},
			{
				tool: "todo",
				caseName: "todo no target",
				args: { ops: [] },
				expectedAction: "todo",
				expectedFileEntities: [],
			},
			{
				tool: "memory_edit",
				caseName: "memory_edit no target",
				args: { action: "list" },
				expectedAction: "memory_edit",
				expectedFileEntities: [],
			},
			{
				tool: "retain",
				caseName: "retain no target",
				args: { items: [{ content: "fact" }] },
				expectedAction: "retain",
				expectedFileEntities: [],
			},
			{
				tool: "learn",
				caseName: "learn no target",
				args: { lesson: "keep functions small" },
				expectedAction: "learn",
				expectedFileEntities: [],
			},
			{
				tool: "think",
				caseName: "think no target",
				args: { thought: "weighing options" },
				expectedAction: "think",
				expectedFileEntities: [],
			},
			{
				tool: "yield",
				caseName: "yield no target",
				args: { result: "done" },
				expectedAction: "yield",
				expectedFileEntities: [],
			},
		];

		// Every key of BUILTIN_TOOLS and HIDDEN_TOOLS must have a row in the table (and vice versa).
		const registryTools = [...Object.keys(BUILTIN_TOOLS), ...Object.keys(HIDDEN_TOOLS)].sort();
		const tableTools = [...new Set(TOOL_CASES.map(row => row.tool))].sort();
		expect(tableTools).toEqual(registryTools);

		for (const row of TOOL_CASES) {
			const bank = new FakeBank();
			const omp = new Process(newSession(dir), bank, actionsConfig());
			const headerId = headerIdOf(omp);
			appendToolTurn(omp, `run ${row.caseName}`, undefined, [
				{
					id: `call-${row.tool}`,
					name: row.tool,
					args: row.args,
					resultText: row.resultText,
					details: row.details,
				},
			]);
			await omp.endTurn();
			await omp.exit();

			expect(bank.requests, row.caseName).toHaveLength(1);
			const req = bank.requests[0]!;
			expectAppendDocumentId(req.documentId, headerId);
			expect(actionTexts(req.content), row.caseName).toEqual([row.expectedAction]);
			for (const forbidden of row.mustNotContain ?? []) {
				expect(req.content, row.caseName).not.toContain(forbidden);
			}
			const fileEntities = (req.entities ?? [])
				.filter(entity => entity.type === "file")
				.map(entity => entity.text)
				.sort();
			expect(fileEntities, row.caseName).toEqual([...row.expectedFileEntities].sort());
		}
	});

	it("a later retain at a new head commit sends the new commit; the resend of a stopped window sends the values it was claimed with", async () => {
		const dir = tempDir();
		const commit1 = await initGitRepo(dir);
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, actionsConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		expect(bank.requests[0]?.metadata?.commit).toBe(commit1);

		const { request: held, file } = await holdAndStop(first, "question two", "drop-and-hold");
		expect(held.metadata?.commit).toBe(commit1);

		const commit2 = await commitGitChange(dir, "second.txt", "second commit\n");
		expect(commit2).not.toBe(commit1);

		const from = bank.requests.length;
		const second = new Process(await reopen(dir, file), bank, actionsConfig());
		second.userTurn("question three");
		await second.endTurn();
		await second.exit();

		const resumed = bank.requests.slice(from);
		expect(resumed).toHaveLength(2);
		expect(resumed[0]?.metadata?.commit).toBe(commit1);
		expect(resumed[1]?.metadata?.commit).toBe(commit2);
	});

	it("a metadata key whose source gives no value is left out", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		delete Bun.env.OMP_HINDSIGHT_TEST_ROLE;
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		const headerId = headerIdOf(omp);

		omp.userTurn("question one");
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests).toHaveLength(1);
		expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		const metadata = bank.requests[0]?.metadata;
		expect(metadata).toBeDefined();
		expect("role" in (metadata ?? {})).toBe(false);
		expect(metadata?.issue).toBe("ACME-1");
		expect(metadata?.repository).toBe("acme/demo");
	});

	it("a window with nothing left after the cut sends nothing and moves the position", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const config = actionsConfig({
			"hindsight.retainExcludePatterns": ["^Working copy: .*$"],
		});
		const omp = new Process(newSession(dir), bank, config);
		const headerId = headerIdOf(omp);

		omp.userTurn("question one");
		await omp.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		const reqsAfterFirst = bank.requests.length;

		// Turn whose user and assistant text are completely cut out.
		omp.sessionManager.appendMessage({
			role: "user",
			content: "Working copy: /acme/only-excluded",
			timestamp: Date.now(),
		});
		omp.reply("Working copy: /acme/only-excluded-reply");
		await omp.endTurn();

		expect(bank.requests).toHaveLength(reqsAfterFirst);
		const appendMarkers = omp.sessionManager
			.getEntries()
			.filter(entry => customData(entry, APPEND_MARKER) !== undefined);
		expect(appendMarkers.length).toBeGreaterThanOrEqual(2);

		omp.userTurn("question after empty window");
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests).toHaveLength(reqsAfterFirst + 1);
		const nextReq = bank.requests[reqsAfterFirst]!;
		expect(nextReq.documentId).toBe(docId);
		expect(nextReq.updateMode).toBe("append");
		expect(messageTexts(nextReq.content)).toEqual(turn("after empty window"));
		expect(nextReq.content).not.toContain("Working copy:");
	});

	it("an entry that does not compile is logged and ignored", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const bank = new FakeBank();
		const config = actionsConfig({
			"hindsight.retainExcludePatterns": ["[unclosed-regex", "^Working copy: .*$"],
		});
		const omp = new Process(newSession(dir), bank, config);
		const headerId = headerIdOf(omp);

		omp.sessionManager.appendMessage({
			role: "user",
			content: "Working copy: /acme/workspace\nKeep this task line.",
			timestamp: Date.now(),
		});
		omp.reply("Done.");
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests).toHaveLength(1);
		expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		expect(bank.requests[0]?.content).not.toContain("Working copy: /acme/workspace");
		expect(bank.requests[0]?.content).toContain("Keep this task line.");
		const patternWarns = warn.mock.calls.filter(call => String(call[0]).toLowerCase().includes("pattern"));
		expect(patternWarns.length).toBeGreaterThanOrEqual(1);
	});

	it("a text that only quotes part of a matching line is sent whole", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const config = actionsConfig({
			"hindsight.retainExcludePatterns": ["^Working copy: .*$", "^Step \\d+ of \\d+: .*$"],
		});
		const omp = new Process(newSession(dir), bank, config);
		const headerId = headerIdOf(omp);

		const nearMiss = 'The log printed "Working copy: /acme/x" and mentioned "Step 1 of 3: init" inline.';
		omp.userTurn(nearMiss);
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests).toHaveLength(1);
		expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		expect(messageTexts(bank.requests[0]?.content ?? "")).toEqual([nearMiss, `reply to ${nearMiss}`]);
	});

	it("each write names every file entity of the document so far", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		const headerId = headerIdOf(omp);

		appendToolTurn(omp, "read file a", "Read a.", [
			{
				id: "call-read-a",
				name: "read",
				args: { path: "src/a.ts" },
				resultText: "contents of a",
			},
		]);
		await omp.endTurn();

		appendToolTurn(omp, "edit file b", "Edited b.", [
			{
				id: "call-edit-b",
				name: "edit",
				args: { input: "[src/b.ts#ABCD]\nPUT 1-1:\n+export const b = 1;\n" },
				resultText: "ok",
				details: {
					path: path.join(dir.path(), "src/b.ts"),
					diff: "+export const b = 1;\n",
				},
			},
		]);
		await omp.endTurn();

		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		const expectedAll = sortEntities([
			{ text: "ACME-1", type: "issue" },
			{ text: "src/a.ts", type: "file" },
			{ text: "src/b.ts", type: "file" },
		]);
		expect(sortEntities(bank.documentEntities.get(docId))).toEqual(expectedAll);

		await omp.enqueue();
		await omp.exit();

		expect(bank.requests.at(-1)?.updateMode).toBe("replace");
		expect(sortEntities(bank.documentEntities.get(docId))).toEqual(expectedAll);
	});

	it("a command line that matches a cut entry is in no request, and the rest of the action turn is", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const config = actionsConfig({
			"hindsight.retainExcludePatterns": ["^Working copy: .*$"],
		});
		const omp = new Process(newSession(dir), bank, config);
		const headerId = headerIdOf(omp);

		appendToolTurn(omp, "run check script", "Running script.", [
			{
				id: "call-bash-cut",
				name: "bash",
				args: { command: "echo first line\nWorking copy: /acme/secret-banner\necho third line" },
				resultText: "ok",
			},
		]);
		await omp.endTurn();
		await omp.enqueue();
		await omp.exit();

		expect(bank.requests.length).toBeGreaterThanOrEqual(2);
		for (const req of bank.requests) {
			expectAppendDocumentId(req.documentId, headerId);
			expect(req.content).not.toContain("Working copy: /acme/secret-banner");
		}
		const actions = actionTexts(bank.requests[0]?.content ?? "");
		expect(actions).toHaveLength(1);
		expect(actions[0]).toContain("bash");
		expect(actions[0]).toContain("echo first line");
		expect(actions[0]).toContain("echo third line");
		expect(actions[0]).not.toContain("Working copy: /acme/secret-banner");
	});
});

describe("Hindsight recall references", () => {
	beforeEach(startClock);
	afterEach(stopClock);

	const REF_KEYS = ["issue", "repository", "commit"];
	const fixtureWorld = recallSourceFactsFixture.response.results[0]!;
	const fixtureObs = recallSourceFactsFixture.response.results[1]!;
	const fixtureSourceFact = recallSourceFactsFixture.response.source_facts["00d86aac-ec0b-4efc-a1f4-89c87832839b"]!;

	function referencedAnswer() {
		const sourceId = "src-fact-obs-1";
		return {
			results: [
				{
					...fixtureWorld,
					id: "world-with-meta",
					text: "The Acme compiler caches object archives in dist/widget.a.",
					type: "world",
					metadata: {
						issue: "ACME-1",
						repository: "acme/demo",
						commit: "1111111111111111111111111111111111111111",
					},
					source_fact_ids: null,
				},
				{
					...fixtureObs,
					id: "obs-from-source",
					text: "The Acme runner retries transient timeouts up to three times.",
					type: "observation",
					metadata: {},
					source_fact_ids: [sourceId],
				},
				{
					...fixtureWorld,
					id: "world-without-meta",
					text: "The Acme documentation uses plain headings.",
					type: "world",
					metadata: null,
					source_fact_ids: null,
				},
			],
			source_facts: {
				[sourceId]: {
					...fixtureSourceFact,
					id: sourceId,
					text: "PRIVATE_SOURCE_FACT_TEXT_MUST_NOT_APPEAR",
					metadata: {
						issue: "ACME-2",
						repository: "acme/runner",
						commit: "2222222222222222222222222222222222222222",
					},
				},
			},
			source_facts_truncated: false,
		};
	}

	it("the recall output shows the issue, repository and commit of each memory that has them", async () => {
		const bank = new FakeBank();
		bank.recallResponse = referencedAnswer();
		const omp = new Process(newSession(tempDir()), bank, appendConfig({ "hindsight.recallReferenceKeys": REF_KEYS }));

		const outcome = await omp.state.recallForContext("Acme widget");
		await omp.exit();

		expect(bank.recallRequests).toHaveLength(1);
		expect(bank.recallRequests[0]?.include?.source_facts).toBeDefined();
		expect(outcome.ok).toBe(true);
		expect(outcome.context).toBeTruthy();

		const bullets = memoryBullets(outcome.context ?? "");
		expect(bullets).toHaveLength(3);
		expectInOrder(bullets[0]!, ["ACME-1", "acme/demo", "1111111111111111111111111111111111111111"]);
		expectInOrder(bullets[1]!, ["ACME-2", "acme/runner", "2222222222222222222222222222222222222222"]);
		expect(outcome.context).not.toContain("PRIVATE_SOURCE_FACT_TEXT_MUST_NOT_APPEAR");
		expect(bullets[2]).not.toContain("ACME-1");
		expect(bullets[2]).not.toContain("ACME-2");
		expect(bullets[2]).not.toContain("acme/demo");
		expect(bullets[2]).not.toContain("acme/runner");
	});

	it("with no reference keys the recall asks for no source facts and shows no reference", async () => {
		const bank = new FakeBank();
		bank.recallResponse = referencedAnswer();
		const omp = new Process(newSession(tempDir()), bank, appendConfig({ "hindsight.recallReferenceKeys": [] }));

		const outcome = await omp.state.recallForContext("Acme widget");
		await omp.exit();

		expect(bank.recallRequests).toHaveLength(1);
		expect(bank.recallRequests[0]?.include?.source_facts).toBeUndefined();
		expect(outcome.context).toBeTruthy();
		expect(outcome.context).not.toContain("ACME-1");
		expect(outcome.context).not.toContain("ACME-2");
		expect(outcome.context).not.toContain("acme/demo");
		expect(outcome.context).not.toContain("1111111111111111111111111111111111111111");
	});

	it("an observation with two source documents shows each reference once, and a cut source list says more were not returned", async () => {
		const bank = new FakeBank();
		const metaDoc1 = {
			issue: "ACME-1",
			repository: "acme/demo",
			commit: "1111111111111111111111111111111111111111",
		};
		const metaDoc2 = {
			issue: "ACME-2",
			repository: "acme/demo",
			commit: "2222222222222222222222222222222222222222",
		};
		bank.recallResponse = {
			results: [
				{
					...fixtureObs,
					id: "obs-two-docs",
					text: "Combined observation across two documents.",
					type: "observation",
					metadata: {},
					source_fact_ids: ["sf-1a", "sf-1b", "sf-2a"],
				},
			],
			source_facts: {
				"sf-1a": { ...fixtureSourceFact, id: "sf-1a", text: "fact 1a", metadata: metaDoc1 },
				"sf-1b": { ...fixtureSourceFact, id: "sf-1b", text: "fact 1b", metadata: metaDoc1 },
				"sf-2a": { ...fixtureSourceFact, id: "sf-2a", text: "fact 2a", metadata: metaDoc2 },
			},
			source_facts_truncated: false,
		};
		const omp = new Process(newSession(tempDir()), bank, appendConfig({ "hindsight.recallReferenceKeys": REF_KEYS }));

		const fullOutcome = await omp.state.recallForContext("two docs");
		const fullBullet = memoryBullets(fullOutcome.context ?? "")[0] ?? "";
		expectInOrder(fullBullet, [
			"ACME-1",
			"1111111111111111111111111111111111111111",
			"ACME-2",
			"2222222222222222222222222222222222222222",
		]);
		expect(fullBullet.split("ACME-1").length - 1).toBe(1);
		expect(fullBullet.split("ACME-2").length - 1).toBe(1);

		// Truncated source_facts response shaped as captured in recall_source_facts_truncated.json.
		bank.recallResponse = {
			results: [
				{
					...recallSourceFactsTruncatedFixture.response.results[1]!,
					id: "obs-cut",
					text: "Observation whose source facts were truncated.",
					type: "observation",
					metadata: {},
					source_fact_ids: ["sf-present", "sf-missing"],
				},
			],
			source_facts: {
				"sf-present": { ...fixtureSourceFact, id: "sf-present", text: "fact present", metadata: metaDoc1 },
			},
			source_facts_truncated: recallSourceFactsTruncatedFixture.response.source_facts_truncated,
		};
		const cutOutcome = await omp.state.recallForContext("cut sources");
		await omp.exit();
		const cutBullet = memoryBullets(cutOutcome.context ?? "")[0] ?? "";
		expectInOrder(cutBullet, ["ACME-1", "acme/demo", "1111111111111111111111111111111111111111"]);
		expect(cutBullet).toMatch(/not returned|more sources/i);
	});

	it("a client that writes no metadata still shows the references the bank returns", async () => {
		const bank = new FakeBank();
		bank.recallResponse = referencedAnswer();
		const omp = new Process(
			newSession(tempDir()),
			bank,
			appendConfig({
				"hindsight.retainMetadata": {},
				"hindsight.recallReferenceKeys": REF_KEYS,
			}),
		);

		const outcome = await omp.state.recallForContext("Acme widget");
		await omp.exit();

		const bullets = memoryBullets(outcome.context ?? "");
		expect(bullets).toHaveLength(3);
		expectInOrder(bullets[0]!, ["ACME-1", "acme/demo", "1111111111111111111111111111111111111111"]);
		expectInOrder(bullets[1]!, ["ACME-2", "acme/runner", "2222222222222222222222222222222222222222"]);
	});

	it("an observation whose only referenced source lies past the default source-fact budget still shows that reference", async () => {
		const bank = new FakeBank();
		const sourceFacts: Record<string, FakeSourceFact> = {};
		const sourceIds: string[] = [];
		// 30 large filler facts (~30 * 1,000 / 4 = 7,500 tokens > default 4,096 token budget).
		for (let i = 0; i < 30; i++) {
			const id = `filler-source-${i}`;
			sourceIds.push(id);
			sourceFacts[id] = {
				...fixtureSourceFact,
				id,
				text: `FILLER_SOURCE_BODY_${i} ${"w".repeat(1_000)}`,
				metadata: {},
			};
		}
		const targetId = "late-referenced-source";
		sourceIds.push(targetId);
		sourceFacts[targetId] = {
			...fixtureSourceFact,
			id: targetId,
			text: "TARGET_SOURCE_BODY_MUST_NOT_APPEAR",
			metadata: {
				issue: "ACME-9",
				repository: "acme/late",
				commit: "9999999999999999999999999999999999999999",
			},
		};
		bank.recallResponse = {
			results: [
				{
					...fixtureObs,
					id: "obs-late",
					text: "Observation whose referenced source comes after many filler facts.",
					type: "observation",
					metadata: {},
					source_fact_ids: sourceIds,
				},
			],
			source_facts: sourceFacts,
			source_facts_truncated: false,
		};
		const omp = new Process(newSession(tempDir()), bank, appendConfig({ "hindsight.recallReferenceKeys": REF_KEYS }));

		const outcome = await omp.state.recallForContext("late observation");
		await omp.exit();

		expect(bank.recallRequests).toHaveLength(1);
		expect(bank.recallRequests[0]?.include?.source_facts?.max_tokens).toBe(-1);
		const bullets = memoryBullets(outcome.context ?? "");
		expect(bullets).toHaveLength(1);
		expectInOrder(bullets[0]!, ["ACME-9", "acme/late", "9999999999999999999999999999999999999999"]);
		expect(outcome.context).not.toContain("FILLER_SOURCE_BODY_");
		expect(outcome.context).not.toContain("TARGET_SOURCE_BODY_MUST_NOT_APPEAR");
	});

	it("the recall tool shows the same references as the first-turn recall", async () => {
		const bank = new FakeBank();
		bank.recallResponse = referencedAnswer();
		const settings = appendSettings({ "hindsight.recallReferenceKeys": REF_KEYS });
		const omp = new Process(newSession(tempDir()), bank, loadHindsightConfig(settings), { settings });
		const toolSession = {
			cwd: omp.sessionManager.getCwd(),
			settings,
			getHindsightSessionState: () => omp.state,
		} as unknown as ToolSession;

		const tool = MemoryRecallTool.createIf(toolSession);
		expect(tool).not.toBeNull();
		const result = await tool!.execute("call-recall", { query: "Acme widget" });
		await omp.exit();

		expect(bank.recallRequests).toHaveLength(1);
		expect(bank.recallRequests[0]?.include?.source_facts?.max_tokens).toBe(-1);
		const text = result.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map(part => part.text)
			.join("\n");
		const bullets = memoryBullets(text);
		expect(bullets).toHaveLength(3);
		expectInOrder(bullets[0]!, ["ACME-1", "acme/demo", "1111111111111111111111111111111111111111"]);
		expectInOrder(bullets[1]!, ["ACME-2", "acme/runner", "2222222222222222222222222222222222222222"]);
		expect(text).not.toContain("PRIVATE_SOURCE_FACT_TEXT_MUST_NOT_APPEAR");
		expect(bullets[2]).not.toContain("ACME-1");
		expect(bullets[2]).not.toContain("ACME-2");
		expect(bullets[2]).not.toContain("acme/demo");
		expect(bullets[2]).not.toContain("acme/runner");
	});
});
