import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import pragmaticPersonality from "../src/prompts/system/personalities/pragmatic.md" with { type: "text" };
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, noticeDeadline, setClock } from "./helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	mockGatewayFetch,
	textOf,
	withoutCacheControl,
} from "./helpers/anthropic-gateway";

/** One-hour cache entries. */
const LONG_ENTRIES = "providers:\n  cacheRetention: long\n";

/** The first line the `pragmatic` personality renders into the system prompt. */
const PRAGMATIC_TEXT = pragmaticPersonality.split("\n", 1)[0] ?? "";

/** The longest a held settings change may wait while requests keep the cache warm. */
const HOLD_BOUND_MS = 5 * 60_000;

// `personality` renders into the system prompt only (it moves no tool definition). Its change starts one held
// rebuild; a later rebuild that would change nothing of its own (a memory backend's periodic refresh, a reload that
// finds nothing new) must not send it ahead of the hold.
describe("a configuration reload of a setting only the system prompt renders, on a bound prompt", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the system prompt through a rebuild that changes nothing of its own", async () => {
		using tempDir = TempDir.createSync("@pi-declhold-unheld-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, LONG_ENTRIES);
		const settings = await Settings.loadIsolated({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			configFiles: [overlay],
		});
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.join("sessions")),
			authStorage,
			modelRegistry,
			settings,
			model,
			toolNames: ["read", "task"],
			contextFiles: [],
			skills: [],
		});
		try {
			await session.prompt("first");
			await session.refreshBaseSystemPrompt();
			await session.prompt("second");
			const spies = (["refreshBaseSystemPrompt", "holdToolDeclarationChange"] as const).map(call =>
				vi.spyOn(session, call),
			);
			await Bun.write(overlay, `${LONG_ENTRIES}personality: pragmatic\n`);
			await settings.reloadFromDisk();
			await Promise.resolve();
			await Promise.all(spies.flatMap(spy => spy.mock.results.map(result => result.value)));
			for (const spy of spies) spy.mockRestore();
			await session.refreshBaseSystemPrompt();
			await session.prompt("third");
		} finally {
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}

		const [first, second, third] = gateway.requests;
		if (!first || !second || !third) throw new Error("Expected three requests");
		// Precondition: the rebuild alone changes nothing.
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		// The change would rewrite the whole cached prompt a moment after its last write, where a held change waits for
		// a lapse, a cut or five minutes.
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(third.system)).not.toContain(PRAGMATIC_TEXT);
	}, 60_000);

	// `task.peerMessaging` renders into a subagent's system prompt (its `agent://` messaging guidance) and, with `read`
	// and `write` its only tools, into no tool definition. No prompt-input listener rebuilds the prompt for it; the
	// hold a bound prompt gives a change of any setting its build read is what takes the change. The case checks that
	// premise first: a listener that rebuilt the prompt for the setting would make it the case above.
	it("keeps the system prompt through a rebuild for a change only the generic hold takes, until its deadline", async () => {
		using tempDir = TempDir.createSync("@pi-declhold-unheld-prompt-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const overlay = tempDir.join("overlay.yml");
		await Bun.write(overlay, `${LONG_ENTRIES}task:\n  peerMessaging: true\n`);
		const settings = await Settings.loadIsolated({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			configFiles: [overlay],
		});
		// When each request was made, by the clock the session reads.
		const sentAt: number[] = [];
		const gateway = mockGatewayFetch(turn => {
			sentAt.push(Date.now());
			return answer(turn, { cacheWriteTokens: 100 });
		});
		const authStorage = createInMemoryAuthStorage();
		let session: AgentSession | undefined;
		try {
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const model = modelRegistry.find("anthropic", "claude-opus-5-5");
			if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
			session = (
				await createAgentSession({
					...gatewaySessionOptions(tempDir),
					sessionManager: SessionManager.create(tempDir.path(), tempDir.join("sessions")),
					authStorage,
					modelRegistry,
					settings,
					model,
					toolNames: ["read", "write"],
					restrictToolNames: true,
					contextFiles: [],
					skills: [],
					// A task subagent, in a registry of its own.
					agentRegistry: new AgentRegistry(),
					agentId: "0-Sub",
					parentTaskPrefix: "0-Sub",
					parentAgentId: "Main",
					taskDepth: 1,
				})
			).session;
			await session.prompt("first");
			await session.refreshBaseSystemPrompt();
			await session.prompt("second");
			const refresh = vi.spyOn(session, "refreshBaseSystemPrompt");
			const hold = vi.spyOn(session, "holdToolDeclarationChange");
			await Bun.write(overlay, `${LONG_ENTRIES}task:\n  peerMessaging: false\n`);
			await settings.reloadFromDisk();
			// The settings listeners run in the microtask the reload queued for them.
			await Promise.resolve();
			await Promise.all([...refresh.mock.results, ...hold.mock.results].map(result => result.value));
			// Precondition: the generic hold took the change, and nothing rebuilt the prompt for it.
			const held = hold.mock.calls.flatMap(([settingsChange]) => settingsChange.map(change => change.setting.id));
			expect(held).toEqual(["task.peerMessaging"]);
			expect(refresh).not.toHaveBeenCalled();
			refresh.mockRestore();
			hold.mockRestore();
			await session.refreshBaseSystemPrompt();
			await session.prompt("third");
			// Five minutes on, the next request is past the deadline, whatever requests kept the cache entry warm.
			setClock(HOLD_BOUND_MS);
			await session.prompt("fourth");
		} finally {
			try {
				await session?.dispose();
			} finally {
				try {
					authStorage.close();
				} finally {
					gateway.restore();
				}
			}
		}

		const [first, second, third, fourth] = gateway.requests;
		const [, , thirdAt, fourthAt] = sentAt;
		if (!first || !second || !third || !fourth || thirdAt === undefined || fourthAt === undefined) {
			throw new Error("Expected four requests");
		}
		// Precondition: the rebuild alone changes nothing.
		expect(withoutCacheControl(second.system)).toBe(withoutCacheControl(first.system));
		// Before the deadline its notice gives, the held change leaves the prompt and the tools as the cache holds them.
		const notice = textOf(third.messages.slice(second.messages.length));
		expect(notice).toContain("task.peerMessaging");
		const deadline = noticeDeadline(notice);
		expect(thirdAt).toBeLessThan(deadline);
		expect(withoutCacheControl(third.system)).toBe(withoutCacheControl(first.system));
		expect(withoutCacheControl(third.tools)).toBe(withoutCacheControl(first.tools));
		// What it held goes out at the deadline: the prompt advertises `agent://` as to a subagent that cannot message,
		// reading outputs kept and messaging gone, and no tool declares otherwise.
		const quietAgentDoc = new AgentProtocolHandler().promptDoc({
			skillUriAccess: false,
			ruleCount: 0,
			securityEnabled: false,
			settingsApproval: false,
			outReplies: false,
			subagent: true,
			agentMessaging: false,
		});
		expect(fourthAt).toBeGreaterThanOrEqual(deadline);
		expect(textOf(first.system)).not.toContain(quietAgentDoc);
		expect(textOf(fourth.system)).toContain(quietAgentDoc);
		expect(withoutCacheControl(fourth.tools)).toBe(withoutCacheControl(first.tools));
	}, 60_000);
});
