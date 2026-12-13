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
	turn,
	UUID_RE,
} from "./hindsight-retain-harness";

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

	it("an operation id the bank answers 409 for makes the client send the document whole as a replace under a new operation id", async () => {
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

		const repair = bank.requests.find(req => req.seq > conflictReq.seq && req.updateMode === "replace");
		expect(repair).toBeDefined();
		expect(repair?.documentId).toBe(docId);
		expect(repair?.async).toBe(true);
		expect(expectUuid(repair?.operationId)).not.toBe(conflictOpId);
		const repairMessages = messageTexts(repair?.content ?? "");
		expect(repairMessages).toContain("question one");
		expect(repairMessages).toContain("question two");
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("an append whose operation failed is read after its replay, and the client sends the document whole before its next window", async () => {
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

		// Second resume: resends (replay answer), reads getOperation (failed), then replaces whole under a new id.
		const fromReq = bank.requests.length;
		const fromOps = bank.operationReads.length;
		const third = new Process(await reopen(dir, file), bank, appendConfig());
		await third.endTurn();
		await third.exit();

		const finalReqs = bank.requests.slice(fromReq);
		const resend = finalReqs[0];
		const replace = finalReqs.find(req => req.updateMode === "replace");
		expect(resend?.documentId).toBe(docId);
		expect(resend?.operationId).toBe(failedOpId);
		expect(replace).toBeDefined();
		expect(replace?.documentId).toBe(docId);
		expect(replace?.async).toBe(true);
		expect(expectUuid(replace?.operationId)).not.toBe(failedOpId);

		const failedRead = bank.operationReads
			.slice(fromOps)
			.find(read => read.operationId === failedOpId && read.status === "failed");
		expect(failedRead).toBeDefined();
		expect(failedRead!.seq).toBeGreaterThan(resend!.seq);
		expect(failedRead!.seq).toBeLessThan(replace!.seq);

		// No new append was sent before the repair replace.
		const newAppendBeforeReplace = finalReqs.find(
			req => req.seq > resend!.seq && req.seq < replace!.seq && req.updateMode === "append",
		);
		expect(newAppendBeforeReplace).toBeUndefined();
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
	});

	it("an append answered and later failed, with no replay, is read before the next window and the document is sent whole", async () => {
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
		expect(nextReqs.length).toBeGreaterThanOrEqual(1);
		const replace = nextReqs[0]!;
		expect(replace.documentId).toBe(docId);
		expect(replace.updateMode).toBe("replace");
		expect(replace.async).toBe(true);
		expect(expectUuid(replace.operationId)).not.toBe(failedOpId);

		const failedRead = bank.operationReads
			.slice(fromOps)
			.find(read => read.operationId === failedOpId && read.status === "failed");
		expect(failedRead).toBeDefined();
		expect(failedRead!.seq).toBeLessThan(replace.seq);
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("three")]);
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

	it("two repairs with the same text after two failures get different operation ids, and each resend keeps its own", async () => {
		const dir = tempDir();
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, appendConfig());
		const headerId = headerIdOf(first);
		first.userTurn("question one");
		await first.endTurn();
		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);

		const failQ2 = bank.next("fail-later");
		first.userTurn("question two");
		await first.endTurn();
		await arrival(failQ2, "the fail-later append of question two");
		bank.failOperation(expectUuid(heldRequest(failQ2).operationId));

		// First repair replace (holds text of q1 + q2): stored as fail-later and held so client stops before its marker.
		const repair1Hold = bank.next("fail-later", { hold: true });
		void first.enqueue();
		await arrival(repair1Hold, "the first repair replace");
		const repair1 = heldRequest(repair1Hold);
		expect(repair1.documentId).toBe(docId);
		expect(repair1.updateMode).toBe("replace");
		const repair1OpId = expectUuid(repair1.operationId);
		const file = sessionFileOf(first.sessionManager);
		await first.stop();
		bank.failOperation(repair1OpId);

		// Reopen: resends repair 1 under repair1OpId (replay), reads it failed, then sends repair 2 (same text, new id) held.
		const second = new Process(await reopen(dir, file), bank, appendConfig());
		const repair1Resend = bank.next("answer");
		const repair2Hold = bank.next("store-and-hold");
		second.emitEnd();
		await arrival(repair1Resend, "the resend of repair 1");
		expect(heldRequest(repair1Resend).operationId).toBe(repair1OpId);
		await arrival(repair2Hold, "the second repair replace");
		const repair2 = heldRequest(repair2Hold);
		expect(repair2.documentId).toBe(docId);
		expect(repair2.updateMode).toBe("replace");
		expect(repair2.content).toBe(repair1.content);
		const repair2OpId = expectUuid(repair2.operationId);
		expect(repair2OpId).not.toBe(repair1OpId);
		await second.stop();

		// Third process: resends repair 2 under repair2OpId.
		const fromThird = bank.requests.length;
		const third = new Process(await reopen(dir, file), bank, appendConfig());
		await third.endTurn();
		await third.exit();

		const repair2Resend = bank.requests[fromThird];
		expect(repair2Resend?.documentId).toBe(docId);
		expect(repair2Resend?.operationId).toBe(repair2OpId);
		expect(repair2Resend?.updateMode).toBe("replace");
		expect(bank.documents.size).toBe(1);
		expectEachOnce(bank, [...turn("one"), ...turn("two")]);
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

	it("a whole-file copy holding an unfinished append finishes it in the parent's document, also when its operation failed, then starts its own document", async () => {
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

		const parentRepair = childReqs.find(
			req => req.documentId === parentDocId && req.updateMode === "replace" && req.seq > failedRead!.seq,
		);
		expect(parentRepair).toBeDefined();
		expect(expectUuid(parentRepair?.operationId)).not.toBe(failedOpId);

		const childWrite = childReqs.find(req => req.documentId !== parentDocId);
		const childDocId = expectAppendDocumentId(childWrite?.documentId, childHeaderId);
		expect(childDocId).not.toBe(parentDocId);

		expect(bank.documents.size).toBe(2);
		expect(messageTexts(bank.documents.get(parentDocId) ?? "")).toEqual([...turn("one"), ...turn("two")]);
		expect(messageTexts(bank.documents.get(childDocId) ?? "")).toEqual(turn("in copy"));
		expectEachOnce(bank, [...turn("one"), ...turn("two"), ...turn("in copy")]);
	});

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

	const readA: ToolStep = { id: "call-read-a", name: "read", args: { path: "src/a.ts" }, resultText: "contents of a" };
	const editB = (dir: TempDir): ToolStep => ({
		id: "call-edit-b",
		name: "edit",
		args: { input: "[src/b.ts#ABCD]\nPUT 1-1:\n+export const b = 1;\n" },
		resultText: "ok",
		details: { path: path.join(dir.path(), "src/b.ts"), diff: "+export const b = 1;\n" },
	});
	const readC: ToolStep = { id: "call-read-c", name: "read", args: { path: "src/c.ts" }, resultText: "contents of c" };
	const readD: ToolStep = { id: "call-read-d", name: "read", args: { path: "src/d.ts" }, resultText: "contents of d" };
	const readE: ToolStep = { id: "call-read-e", name: "read", args: { path: "src/e.ts" }, resultText: "contents of e" };
	const readOf = (name: string): ToolStep => ({
		id: `call-read-${name}`,
		name: "read",
		args: { path: `src/${name}.ts` },
		resultText: `contents of ${name}`,
	});
	const issue = { text: "ACME-1", type: "issue" };
	const file = (text: string) => ({ text, type: "file" });

	it("each write names the issue and only the files of its own window, a /memory enqueue's replace the issue alone", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		const headerId = headerIdOf(omp);

		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();
		appendToolTurn(omp, "edit file b", "Edited b.", [editB(dir)]);
		await omp.endTurn();
		await omp.enqueue();
		await omp.exit();

		const docId = expectAppendDocumentId(bank.requests[0]?.documentId, headerId);
		expect(bank.requests.map(req => [req.updateMode, sortEntities(req.entities)])).toEqual([
			["replace", sortEntities([issue, file("src/a.ts")])],
			["append", sortEntities([issue, file("src/b.ts")])],
			["replace", [issue]],
		]);
		expect(bank.documentEntities.get(docId)).toEqual([issue]);
	});

	it("the resend of a stopped append names the issue and only the files of its own window", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const first = new Process(newSession(dir), bank, actionsConfig());
		appendToolTurn(first, "read file a", "Read a.", [readA]);
		await first.endTurn();
		const held = bank.next("store-and-hold");
		appendToolTurn(first, "edit file b", "Edited b.", [editB(dir)]);
		first.emitEnd();
		await arrival(held, "the append of the edit of b");
		const sessionFile = sessionFileOf(first.sessionManager);
		await first.stop();

		const fromReq = bank.requests.length;
		const second = new Process(await reopen(dir, sessionFile), bank, actionsConfig());
		appendToolTurn(second, "read file c", "Read c.", [readC]);
		await second.endTurn();
		await second.exit();

		const [resend, next] = bank.requests.slice(fromReq);
		expect(resend?.operationId).toBe(heldRequest(held).operationId);
		expect(sortEntities(heldRequest(held).entities)).toEqual(sortEntities([issue, file("src/b.ts")]));
		expect(sortEntities(resend?.entities)).toEqual(sortEntities([issue, file("src/b.ts")]));
		expect(next?.updateMode).toBe("append");
		expect(sortEntities(next?.entities)).toEqual(sortEntities([issue, file("src/c.ts")]));
	});

	it("the whole-document replace after a failed append names the issue, the failed window's files and its own, not a completed window's", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();
		const failLater = bank.next("fail-later");
		appendToolTurn(omp, "edit file b", "Edited b.", [editB(dir)]);
		await omp.endTurn();
		await arrival(failLater, "the fail-later append of the edit of b");
		bank.failOperation(expectUuid(heldRequest(failLater).operationId));

		const fromReq = bank.requests.length;
		appendToolTurn(omp, "read file c", "Read c.", [readC]);
		await omp.endTurn();
		await omp.exit();

		const after = bank.requests.slice(fromReq);
		expect(after.map(req => [req.updateMode, sortEntities(req.entities)])).toEqual([
			["replace", sortEntities([issue, file("src/b.ts"), file("src/c.ts")])],
		]);
		expect(messageTexts(after[0]?.content ?? "")).toContain("edit file b");
	});

	it("a completed replace secures every earlier window, so a later replace names only windows lost after it", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();
		const failB = bank.next("fail-later");
		appendToolTurn(omp, "edit file b", "Edited b.", [editB(dir)]);
		await omp.endTurn();
		await arrival(failB, "the fail-later append of the edit of b");
		bank.failOperation(expectUuid(heldRequest(failB).operationId));
		appendToolTurn(omp, "read file c", "Read c.", [readC]);
		await omp.endTurn();
		const failD = bank.next("fail-later");
		appendToolTurn(omp, "read file d", "Read d.", [readD]);
		await omp.endTurn();
		await arrival(failD, "the fail-later append of the read of d");
		bank.failOperation(expectUuid(heldRequest(failD).operationId));

		const fromReq = bank.requests.length;
		appendToolTurn(omp, "read file e", "Read e.", [readE]);
		await omp.endTurn();
		await omp.exit();

		const after = bank.requests.slice(fromReq);
		expect(after.map(req => [req.updateMode, sortEntities(req.entities)])).toEqual([
			["replace", sortEntities([issue, file("src/d.ts"), file("src/e.ts")])],
		]);
	});

	it("lost replaces in a row store each entity once, and the sixth names the failed window and every later one", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();
		const failB = bank.next("fail-later");
		appendToolTurn(omp, "edit file b", "Edited b.", [editB(dir)]);
		await omp.endTurn();
		await arrival(failB, "the fail-later append of the edit of b");
		bank.failOperation(expectUuid(heldRequest(failB).operationId));
		const later = ["c", "d", "e", "f", "g", "h"];
		let sixth: BankRequest | undefined;
		for (const name of later) {
			const fail = bank.next("fail-later");
			appendToolTurn(omp, `read file ${name}`, `Read ${name}.`, [readOf(name)]);
			await omp.endTurn();
			await arrival(fail, `the fail-later replace of the read of ${name}`);
			sixth = heldRequest(fail);
			expect(sixth.updateMode).toBe("replace");
			bank.failOperation(expectUuid(sixth.operationId));
		}
		const claims = omp.sessionManager.getEntries().flatMap(entry => {
			const data = customData(entry, APPEND_PENDING) as { entities: BankEntity[] } | undefined;
			return data ? [data] : [];
		});
		await omp.exit();

		expect(claims).toHaveLength(2 + later.length);
		for (const claim of claims) {
			expect(new Set(claim.entities.map(entity => `${entity.type}\n${entity.text}`)).size).toBe(
				claim.entities.length,
			);
		}
		expect(sortEntities(sixth?.entities)).toEqual(
			sortEntities([issue, file("src/b.ts"), ...later.map(name => file(`src/${name}.ts`))]),
		);
	});

	it("an append the bank answers 409 for wrote nothing, so the replace after it names that window's files", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();

		const fromReq = bank.requests.length;
		bank.next("status:409");
		appendToolTurn(omp, "edit file b", "Edited b.", [editB(dir)]);
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests.slice(fromReq).map(req => [req.updateMode, sortEntities(req.entities)])).toEqual([
			["append", sortEntities([issue, file("src/b.ts")])],
			["replace", sortEntities([issue, file("src/b.ts")])],
		]);
	});

	it("a replace the bank answers 409 for leaves the windows it carried unsecured, so the next replace names them", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();
		const failB = bank.next("fail-later");
		appendToolTurn(omp, "edit file b", "Edited b.", [editB(dir)]);
		await omp.endTurn();
		await arrival(failB, "the fail-later append of the edit of b");
		bank.failOperation(expectUuid(heldRequest(failB).operationId));

		const fromReq = bank.requests.length;
		bank.next("status:409");
		appendToolTurn(omp, "read file c", "Read c.", [readC]);
		await omp.endTurn();
		await omp.exit();

		const named = sortEntities([issue, file("src/b.ts"), file("src/c.ts")]);
		expect(bank.requests.slice(fromReq).map(req => [req.updateMode, sortEntities(req.entities)])).toEqual([
			["replace", named],
			["replace", named],
		]);
	});

	it("a whole-file copy's replace that repairs its parent's document names the issue and the failed window's files, not the completed window's", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const parent = new Process(newSession(dir), bank, actionsConfig());
		const parentHeaderId = headerIdOf(parent);
		appendToolTurn(parent, "read file a", "Read a.", [readA]);
		await parent.endTurn();
		const writeA = expectUuid(bank.requests.at(-1)?.operationId);
		const held = bank.next("fail-later", { hold: true });
		appendToolTurn(parent, "edit file b", "Edited b.", [editB(dir)]);
		parent.emitEnd();
		await arrival(held, "the parent's fail-later append of the edit of b");
		const parentDocId = expectAppendDocumentId(heldRequest(held).documentId, parentHeaderId);
		bank.failOperation(expectUuid(heldRequest(held).operationId));
		expect(bank.operationReads.filter(read => read.operationId === writeA).map(read => read.status)).toEqual([
			"completed",
		]);
		const forked = await parent.sessionManager.fork();
		if (!forked) throw new Error("fork made no file");
		await parent.stop();

		const fromReq = bank.requests.length;
		const child = new Process(await reopen(dir, forked.newSessionFile), bank, actionsConfig());
		appendToolTurn(child, "read file c", "Read c.", [readC]);
		await child.endTurn();
		await child.exit();

		const childReqs = bank.requests.slice(fromReq);
		const repair = childReqs.find(req => req.documentId === parentDocId && req.updateMode === "replace");
		expect(repair).toBeDefined();
		expect(sortEntities(repair?.entities)).toEqual(sortEntities([issue, file("src/b.ts")]));
		const childWrite = childReqs.find(req => req.documentId !== parentDocId);
		expect(sortEntities(childWrite?.entities)).toEqual(sortEntities([issue, file("src/c.ts")]));
	});

	it("a window keeps every file entity beyond twenty and does not resend earlier files", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(newSession(dir), bank, actionsConfig());
		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();

		const files = Array.from({ length: 30 }, (_, index) => `src/current-${index}.ts`);
		appendToolTurn(
			omp,
			"read the current files",
			"Read the current files.",
			[...files, files[0]!].map((target, index) => ({
				id: `call-current-${index}`,
				name: "read",
				args: { path: target },
				resultText: "contents",
			})),
		);
		await omp.endTurn();
		await omp.exit();

		expect(sortEntities(bank.requests[1]?.entities)).toEqual(sortEntities([issue, ...files.map(file)]));
	});

	it("a write names each entity of its own window once, when a configured key repeats", async () => {
		const dir = tempDir();
		await initGitRepo(dir);
		const bank = new FakeBank();
		const omp = new Process(
			newSession(dir),
			bank,
			actionsConfig({ "hindsight.retainEntityKeys": ["issue", "issue"] }),
		);
		appendToolTurn(omp, "read file a", "Read a.", [readA]);
		await omp.endTurn();
		await omp.exit();

		expect(bank.requests[0]?.entities).toEqual([issue, file("src/a.ts")]);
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
