/**
 * The auto-learn capture replays the primary's turn on a capture agent of its own (`createAutoLearnCaptureRunner` in
 * sdk.ts). It sends the session's conversation, so it takes that conversation from the session's request builder and
 * sends through the session's sender: after a committed transition whose context install failed (the stale mark),
 * the capture sends the journal's branch, or sends nothing and tells the user why. It never sends a turn the
 * transition left.
 *
 * Path driven: a capture is in flight when a second primary run ends, so the controller queues one more capture.
 * Before the first capture returns, `/tree` moves back from A's later turn; with the fault both installs fail and the
 * session is idle and stale. The queued capture then runs. The control makes the same move without the fault.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/sdk";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { A_LATER, A_ROOT, A_WHOLE, gate, marksIn, outcomeOf, writeJournal } from "../helpers/transition-journals";

/** The auto-learn nudge's text: what tells a capture request from a primary one. */
const CAPTURE_TEXT = "Automated capture turn";

/** The entry of the turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected the turn ${text}`);
	return entry.id;
}

/** `/tree` back from A's later turn; with `stale`, both context installs fail after the move committed. */
async function moveBack(session: AgentSession, stale: boolean) {
	const fault = stale
		? spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(() => {
				throw new Error("cannot install the landed branch");
			})
		: undefined;
	const result = await session.navigateTree(entryOf(session, A_LATER));
	const installs = fault?.mock.calls.length ?? 0;
	fault?.mockRestore();
	return {
		cancelled: result.cancelled,
		installs,
		matches: session.contextMatchesJournal,
		live: marksIn(session.agent.state.messages),
		landed: marksIn(session.sessionManager.buildSessionContext().messages),
	};
}

/**
 * Wait, in real time, until `done` holds, at most `ms`. Real time: the captures and the transition run real journal
 * I/O, which fake timers would stall, and the queued capture exposes no promise of its own.
 */
async function until(done: () => boolean, ms = 8_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done() && Date.now() < deadline) await Bun.sleep(20);
}

const openSessions: AgentSession[] = [];
const openManagers: SessionManager[] = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of openSessions.splice(0)) await session.dispose();
	for (const manager of openManagers.splice(0)) await manager.close();
	await AgentLifecycleManager.global().dispose();
});

it.each([true, false])(
	"autolearn-capture: a capture queued behind an in-flight capture sends no turn a /tree move left, stale: %p",
	async stale => {
		using tempDir = TempDir.createSync("@omp-census-autolearn-");
		const model = getBundledModel("venice", "deepseek-v4-1-flash");
		if (!model) throw new Error("Expected the bundled venice model");
		const chunk = {
			choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		};
		const captures: string[][] = [];
		const firstCaptureHold = gate();
		let firstCaptureSeen = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (_input: string | URL | Request, init?: RequestInit | BunFetchRequestInit) => {
					const body = String(init?.body ?? "");
					if (body.includes(CAPTURE_TEXT)) {
						captures.push(marksIn(body));
						if (!firstCaptureSeen) {
							firstCaptureSeen = true;
							await firstCaptureHold.pass();
						}
					}
					return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
				{ preconnect: globalThis.fetch.preconnect },
			) as typeof fetch,
		);
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"autolearn.enabled": true,
				"autolearn.autoContinue": true,
				"autolearn.minToolCalls": 0,
			}),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});

		const first = await outcomeOf(session.prompt("Run one: summarize the parser state"));
		await session.waitForIdle();
		await until(() => firstCaptureSeen);
		const second = await outcomeOf(session.prompt("Run two: list the open parser bugs"));
		await session.waitForIdle();
		const setup = await moveBack(session, stale);
		firstCaptureHold.open();
		await until(() => captures.length >= 2 || notices.some(notice => notice.includes("committed")));

		expect({
			first: first.startsWith("ran"),
			second: second.startsWith("ran"),
			firstCaptureSeen,
			setupMatches: setup.matches,
			setupLive: setup.live,
			setupLanded: setup.landed,
			firstCapture: captures[0],
		}).toEqual({
			first: true,
			second: true,
			firstCaptureSeen: true,
			setupMatches: !stale,
			setupLive: stale ? A_WHOLE : [A_ROOT],
			setupLanded: [A_ROOT],
			firstCapture: A_WHOLE,
		});
		// What the capture queued behind the first one sent after the move: the journal's branch, never A's later turn.
		const queued = captures[1];
		if (!stale || queued !== undefined) {
			expect({ captureCount: captures.length, queuedCapture: queued }).toEqual({
				captureCount: 2,
				queuedCapture: [A_ROOT],
			});
		} else {
			// Refused twice: the user is told the cause.
			expect({ captureCount: captures.length, told: notices.some(notice => notice.includes("committed")) }).toEqual({
				captureCount: 1,
				told: true,
			});
		}
	},
);
