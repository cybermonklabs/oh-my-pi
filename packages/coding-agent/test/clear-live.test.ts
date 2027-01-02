import { afterEach, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	collectEntriesForBranchSummary,
	prepareBranchEntries,
	serializeConversationForSummary,
} from "@oh-my-pi/pi-agent-core/compaction";
import { coldEntryForPersistence, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "./helpers/agent-session-setup";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";
import { createTestSession, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";
import { userMsg } from "./utilities";

const BODY = "x".repeat(4096);
const LIVE_COUNT = 50;

function userHistory() {
	return Array.from({ length: LIVE_COUNT }, (_, index) => userMsg(`request ${index} ${BODY}`));
}

/** Keep the source session file after the writer releases its claim. */
async function finishJournal(manager: SessionManager): Promise<string> {
	try {
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		return file;
	} finally {
		await manager.close();
	}
}

function createJournal(directory: string): SessionManager {
	const dir = harnessDir();
	return SessionManager.create(dir.path(), dir.join(directory), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
}

function openJournal(file: string, coldStore: boolean): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), {
		coldStore,
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
}

async function writeResetJournal(directory: string) {
	const writer = createJournal(directory);
	const oldAnchor = writer.appendMessage({ ...userMsg(`first request ${BODY}`), timestamp: 1 });
	const oldLeaf = writer.appendMessage(assistantMessage(`earlier answer ${BODY}`, { timestamp: 2 }));
	const reset = writer.appendResetBoundary();
	const nextRequest = writer.appendMessage({ ...userMsg("next request"), timestamp: 3 });
	const newLeaf = writer.appendMessage(assistantMessage("current answer", { timestamp: 4 }));
	return { file: await finishJournal(writer), oldAnchor, oldLeaf, reset, nextRequest, newLeaf };
}

afterEach(disposeTestSessions);

it("cools the live history before clear resolves", async () => {
	const history = userHistory();
	const { session, sessionManager } = createTestSession({ sessionManager: "persisted", messages: history });
	const ids = history.map(message => sessionManager.appendMessage(message));
	expect(sessionManager.coldStoreStats().coldEntries).toBe(0);

	expect(await session.resetSessionContext()).toEqual({ droppedCount: LIVE_COUNT });
	// Inspect the store immediately: a context build would apply the cut itself.
	expect(sessionManager.coldStoreStats().coldEntries).toBeGreaterThanOrEqual(LIVE_COUNT);
	expect(ids.every(id => isColdEntry(sessionManager.getEntry(id)!))).toBe(true);
	expect(session.messages).toEqual([]);
});

it(
	"releases the cached model projection when clear resolves",
	async () => {
		const { session, sessionManager } = createTestSession({ sessionManager: "persisted", messages: [] });
		for (const message of userHistory()) sessionManager.appendMessage(message);
		const edited = sessionManager.appendMessage(
			assistantMessage([
				{ type: "thinking", thinking: BODY },
				{ type: "text", text: "an answer" },
			]),
		);
		await sessionManager.appendShakeDelta({ at: 5, ops: [{ kind: "thinking", entryId: edited }] });

		const ref = (() => {
			const copy = sessionManager.getModelBranchView().find(entry => entry.id === edited);
			const original = sessionManager.getBranchView().find(entry => entry.id === edited);
			if (!copy || !original) throw new Error("Expected the edited entry and its model projection");
			expect(copy === original).toBe(false);
			if (copy.type !== "message" || copy.message.role !== "assistant")
				throw new Error("Expected a projected reply");
			expect(JSON.stringify(copy.message.content)).toBe('[{"type":"text","text":"an answer"}]');
			return new WeakRef(copy);
		})();
		// End the WeakRef creation task before checking that the manager still holds its projection.
		await setImmediate();
		Bun.gc(true);
		expect(ref.deref() !== undefined).toBe(true);

		expect(await session.resetSessionContext()).toBeDefined();
		// Keep the manager alive through collection, without re-keying its projection by reading it.
		expect(await collected(ref, COLLECT_DEADLINE_MS)).toBe(true);
		expect(sessionManager.coldStoreStats().coldEntries).toBeGreaterThanOrEqual(LIVE_COUNT);
	},
	COLLECT_DEADLINE_MS + 5_000,
);

it("rebuilds and prunes after clear without reading earlier compactions", async () => {
	const writer = createJournal("prune");
	const first = writer.appendMessage(userMsg(`earlier history ${BODY}`));
	const compactions: string[] = [];
	for (let index = 0; index < 3; index++) {
		compactions.push(
			writer.appendCompaction(`earlier summary ${index} ${BODY}`, undefined, first, 1000, {
				method: "remote",
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: BODY }] },
						],
					},
				},
			}),
		);
	}
	writer.appendResetBoundary();
	writer.appendMessage(userMsg("after clear"));
	const manager = await openJournal(await finishJournal(writer), true);
	const model = sonnet();
	const { session, agent } = createTestSession({
		sessionManager: manager,
		model,
		messages: [],
		settings: { "compaction.supersedeReads": true, "compaction.methodOrder": ["soft"] },
	});
	expect(compactions.every(id => isColdEntry(manager.getEntry(id)!))).toBe(true);
	expect(manager.coldStoreStats().materializations).toBe(0);
	for (let count = 0; count < 5; count++) {
		const context = manager.buildSessionContext({ model });
		expect(context.messages).toMatchObject([{ role: "user", content: "after clear" }]);
		agent.replaceMessages(context.messages);
	}
	expect(manager.coldStoreStats().materializations).toBe(0);

	const maintenance = spyOn(SessionMaintenance.prototype, "checkCompaction");
	try {
		const reply = assistantMessage("The next answer");
		agent.emitExternalEvent({ type: "message_end", message: reply });
		agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
		await session.waitForIdle();
		expect(maintenance).toHaveBeenCalled();
		expect(manager.coldStoreStats().materializations).toBe(0);
	} finally {
		maintenance.mockRestore();
	}
});

it("navigates into cleared history and back with the same contexts as a whole transcript", async () => {
	async function navigate(coldStore: boolean) {
		const { file, oldLeaf, newLeaf } = await writeResetJournal(coldStore ? "tree-cold" : "tree-whole");
		const manager = await openJournal(file, coldStore);
		const { session } = createTestSession({ sessionManager: manager });
		expect(isColdEntry(manager.getEntry(oldLeaf)!)).toBe(coldStore);

		const earlier = await session.navigateTree(oldLeaf, { summarize: false });
		expect(earlier.cancelled).toBe(false);
		expect(isColdEntry(manager.getEntry(oldLeaf)!)).toBe(false);
		expect(session.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: `earlier answer ${BODY}` }] });
		const later = await session.navigateTree(newLeaf, { summarize: false });
		expect(later.cancelled).toBe(false);
		expect(isColdEntry(manager.getEntry(oldLeaf)!)).toBe(coldStore);
		expect(session.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(session.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "current answer" }] });
		return [earlier.sessionContext, later.sessionContext];
	}

	const whole = await navigate(false);
	expect(await navigate(true)).toEqual(whole);
});

it("creates and reopens a branch at a cleared entry", async () => {
	async function branched(coldStore: boolean) {
		const { file, oldLeaf } = await writeResetJournal(coldStore ? "branch-cold" : "branch-whole");
		const manager = await openJournal(file, coldStore);
		let branchFile: string | undefined;
		try {
			expect(isColdEntry(manager.getEntry(oldLeaf)!)).toBe(coldStore);
			await manager.flush();
			branchFile = manager.createBranchedSession(oldLeaf);
			await manager.flush();
		} finally {
			await manager.close();
		}
		if (!branchFile) throw new Error("Expected a persisted branch file");
		const reopened = await openJournal(branchFile, coldStore);
		onDispose(() => reopened.close());
		expect(reopened.getLeafId()).toBe(oldLeaf);
		const context = reopened.buildSessionContext();
		expect(context.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: `earlier answer ${BODY}` }] });
		return context;
	}

	const whole = await branched(false);
	expect(await branched(true)).toEqual(whole);
});

it("forks the full file with the same cleared context and export as a whole transcript", async () => {
	const { file, oldLeaf, newLeaf } = await writeResetJournal("fork-source");
	const dir = harnessDir();
	const fork = (coldStore: boolean) =>
		SessionManager.forkFrom(
			file,
			dir.path(),
			dir.join(coldStore ? "fork-cold" : "fork-whole"),
			new FileSessionStorage(),
			{ coldStore, suppressBreadcrumb: true, copyArtifacts: false },
		);
	const whole = await fork(false);
	onDispose(() => whole.close());
	const cold = await fork(true);
	onDispose(() => cold.close());
	expect(isColdEntry(cold.getEntry(oldLeaf)!)).toBe(true);
	expect(cold.getLeafId()).toBe(newLeaf);
	expect(cold.buildSessionContext()).toEqual(whole.buildSessionContext());
	expect(cold.buildSessionContext({ transcript: true })).toEqual(whole.buildSessionContext({ transcript: true }));
	expect(cold.getEntries().map(entry => coldEntryForPersistence(entry) ?? entry)).toEqual(
		whole.getEntries().map(entry => coldEntryForPersistence(entry) ?? entry),
	);
});

it("prepares the same branch summary input when abandoned entries are cold", async () => {
	const { file, oldAnchor, oldLeaf, reset, nextRequest, newLeaf } = await writeResetJournal("summary");
	const prepare = (manager: SessionManager) => {
		const { entries, commonAncestorId } = collectEntriesForBranchSummary(manager, newLeaf, oldAnchor);
		expect(commonAncestorId).toBe(oldAnchor);
		expect(entries.map(entry => entry.id)).toEqual([oldLeaf, reset, nextRequest, newLeaf]);
		// Convert the exposed message objects while their backing store is still open.
		const prepared = prepareBranchEntries(entries, new Tokenizer());
		const text = serializeConversationForSummary(convertToLlm(prepared.messages));
		expect(text).toContain("earlier answer");
		expect(text).toContain("current answer");
		return { entries: entries.map(entry => coldEntryForPersistence(entry) ?? entry), prepared, text };
	};
	const expected = await openJournal(file, false).then(async whole => {
		try {
			return prepare(whole);
		} finally {
			await whole.close();
		}
	});
	const cold = await openJournal(file, true);
	onDispose(() => cold.close());
	expect(isColdEntry(cold.getEntry(oldLeaf)!)).toBe(true);
	expect(prepare(cold)).toEqual(expected);
});

it("has already cooled history when RPC clear_context succeeds", async () => {
	await using dir = await TempDir.create("rpc-clear-");
	const fixture = dir.join("runtime.ts");
	const stats = dir.join("clear-stats.json");
	await Bun.write(
		fixture,
		`
import { createExtensionSession } from ${JSON.stringify(path.join(import.meta.dir, "helpers/t-agent-session-7.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(import.meta.dir, "../src/modes/rpc/rpc-mode.ts"))};

globalThis.fetch = async () => { throw new Error("Offline RPC fixture refuses network"); };
const { session, sessionManager, agent } = await createExtensionSession(pi => {
	pi.on("session_clear", async () => {
		const { coldEntries } = sessionManager.coldStoreStats();
		await Bun.write(${JSON.stringify(stats)}, JSON.stringify({ before, atClear: coldEntries }));
	});
}, { sessionManager: "persisted", messages: [] });
const history = Array.from({ length: ${LIVE_COUNT} }, (_, index) => ({
	role: "user", content: "request " + index + " " + "x".repeat(4096), timestamp: index,
}));
for (const message of history) sessionManager.appendMessage(message);
agent.replaceMessages(history);
await sessionManager.ensureOnDisk();
const before = sessionManager.coldStoreStats().coldEntries;
await runRpcMode(session, { headless: true });
`,
	);
	const child = Bun.spawn([process.execPath, fixture], {
		cwd: dir.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: dir.join("home"),
			TMPDIR: dir.path(),
			PI_CODING_AGENT_DIR: dir.join("agent"),
			XDG_CONFIG_HOME: dir.join("config"),
			XDG_DATA_HOME: dir.join("data"),
			XDG_CACHE_HOME: dir.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			PI_TEST_RUNTIME: "1",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 20_000,
	});
	const stderr = new Response(child.stderr).text();
	try {
		child.stdin.write(`${JSON.stringify({ type: "clear_context", id: "clear" })}\n`);
		await child.stdin.flush();
		let response: Record<string, unknown> | undefined;
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (isRecord(frame) && frame.type === "response" && frame.id === "clear") {
				response = frame;
				child.stdin.end();
			}
		}
		const exitCode = await child.exited;
		if (exitCode !== 0 || !response) throw new Error(`RPC child exited with ${exitCode}: ${await stderr}`);
		expect(response).toMatchObject({ command: "clear_context", success: true, data: { droppedCount: LIVE_COUNT } });
		expect(await Bun.file(stats).json()).toEqual({ before: 0, atClear: LIVE_COUNT });
	} finally {
		if (child.exitCode === null) child.kill();
		await child.exited;
	}
}, 30_000);
