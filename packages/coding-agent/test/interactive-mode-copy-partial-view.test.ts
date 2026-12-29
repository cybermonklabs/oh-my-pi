/**
 * `/copy` right after a subagent's view opens, while that session, read from its newest compaction on, still reads its
 * older entries for the replay. The picker lists the session on screen, so it waits for that session's entries, not for
 * the main one's: its walk of the branch would otherwise meet the partial-history fence, and no picker would open.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as copySelectorModule from "../src/ui/overlays/pickers/copy-selector";
import { waitFor } from "./helpers/t-coding-agen-34";
import { useModeHarness } from "./helpers/tcodingagen19";
import {
	deterministic,
	generateEveryKindSession,
	type OpenedSession,
	openAgentSession,
} from "./session/resume-tail-fixture";

const h = useModeHarness({
	session: () => ({
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		agentId: MAIN_AGENT_ID,
	}),
});
let worker: OpenedSession;
let pickers: copySelectorModule.CopySelectorProps[];
/** Lets the worker's reads of its older entries go on. */
let release: () => void;
/** The change of view to the worker, which waits for its replay. */
let focused: Promise<void>;

beforeEach(async () => {
	const dir = path.join(h.dir, "worker");
	const undo = deterministic();
	const fixture = await generateEveryKindSession(dir);
	undo();
	worker = await openAgentSession(fixture.file, dir, new FileSessionStorage(), { agentId: "Worker" });
	AgentRegistry.global().register({
		id: "Worker",
		displayName: "task",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: worker.session,
		status: "idle",
	});
	pickers = [];
	vi.spyOn(copySelectorModule, "CopySelector").mockImplementation(props => {
		pickers.push(props);
		return [];
	});
	// The main session has something to copy too, so a picker of the wrong session would open.
	h.session.sessionManager.appendMessage({ role: "user", content: "asked in the main session", timestamp: 1 });
	await h.mode.init({ suppressWelcomeIntro: true });

	const load = worker.manager.loadHistory.bind(worker.manager);
	const reading = Promise.withResolvers<void>();
	const read = Promise.withResolvers<void>();
	release = read.resolve;
	vi.spyOn(worker.manager, "loadHistory").mockImplementation(async () => {
		reading.resolve();
		await read.promise;
		await load();
	});
	focused = h.mode.focusAgentSession("Worker");
	await reading.promise;
	expect(h.mode.viewSession).toBe(worker.session);
	expect(worker.manager.isHistoryLoaded()).toBe(false);
}, 120_000);

afterEach(async () => {
	release();
	await focused;
	vi.restoreAllMocks();
	await worker.close();
	AgentRegistry.resetGlobalForTests();
});

it("lists the whole transcript of the subagent on screen", async () => {
	const shown = h.mode.showCopySelector();
	release();
	await shown;

	expect(pickers).toHaveLength(1);
	const branch = worker.manager.getBranch().map(entry => entry.id);
	const listed = pickers[0]!.entries.map(entry => entry.id);
	expect(branch).toEqual(expect.arrayContaining(listed));
	expect(listed[0]).toBe(worker.manager.getBranch().find(entry => entry.type === "message")!.id);
}, 120_000);

it("opens no picker when the view changed while the older entries were read", async () => {
	const shown = h.mode.showCopySelector();
	const back = h.mode.unfocusSession();
	await waitFor(() => h.mode.viewSession === h.session);
	release();
	await shown;
	await back;

	expect(pickers).toHaveLength(0);
}, 120_000);
