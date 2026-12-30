/**
 * The TUI and ACP start a session's extensions on their own, not through `initializeExtensions`: each has to ask them for
 * skill folders too, and to hold what a `session_start` handler sends until the session has those skills.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getAgentDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import type { AutocompleteProvider } from "../src/ui/composer/autocomplete";
import { initTheme } from "../src/ui/theme/service";
import { ExtensionSessionKit } from "./helpers/extension-session-kit";

const SKILL = "contributed-skill";
const SENDS_AT_START = `pi.on("session_start", () => { pi.sendUserMessage("extension started"); });`;

let kit: ExtensionSessionKit;

beforeAll(() => {
	initTheme();
});

beforeEach(async () => {
	kit = await ExtensionSessionKit.create();
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: kit.root, agentDir: getAgentDir() });
	await kit.writeSkill(kit.contributed, SKILL, "Contributed at startup.");
});

afterEach(async () => {
	await kit[Symbol.asyncDispose]();
	resetSettingsForTest();
});

describe("the TUI's startup", () => {
	it("offers a contributed skill as a command as soon as the extensions have started", async () => {
		const session = await kit.build(kit.returnsContributed);
		const mode = new InteractiveMode(session, "test");
		try {
			let provider: AutocompleteProvider | undefined;
			vi.spyOn(mode.composer, "setAutocomplete").mockImplementation(next => {
				provider = next;
			});
			const offered = async () => {
				const typed = `/skill:${SKILL.slice(0, 7)}`;
				const suggestions = await provider?.getSuggestions([typed], 0, typed.length);
				return suggestions?.items.map(item => item.value) ?? [];
			};
			// `init()` builds the commands before the extensions start, and listens for later changes only after.
			await mode.refreshSlashCommandState(kit.root, session.slashCommands);
			expect(mode.skillCommands.has(`skill:${SKILL}`)).toBe(false);
			expect(await offered()).not.toContain(`skill:${SKILL}`);

			await mode.initHooksAndCustomTools();

			expect(mode.skillCommands.has(`skill:${SKILL}`)).toBe(true);
			expect(await offered()).toContain(`skill:${SKILL}`);
		} finally {
			mode.stop();
		}
	});

	it("runs a turn a session_start handler sends with the contributed skills", async () => {
		const turn = kit.watchFor(SKILL);
		const session = await kit.build(`${SENDS_AT_START}\n${kit.returnsContributed}`, { respond: turn.respond });
		const mode = new InteractiveMode(session, "test");
		try {
			await mode.initHooksAndCustomTools();
			// Startup does not wait for that turn.
			await withTimeout(turn.called, 10_000, "the turn session_start sent did not call the model");
			expect(turn.seen).toEqual([true]);
		} finally {
			mode.stop();
		}
	});
});

describe("ACP's startup", () => {
	/** Opens `session` as a client's `session/new` does. */
	async function open(session: AgentSession) {
		const connection = {
			sessionUpdate: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, async () => session);
		const created = await withTimeout(
			agent.newSession({ cwd: kit.root, mcpServers: [] }),
			10_000,
			"session/new waited for the turn session_start sent",
		);
		return { agent, sessionId: created.sessionId };
	}

	it("runs a turn a session_start handler sends with the contributed skills", async () => {
		const turn = kit.watchFor(SKILL);
		const session = await kit.build(`${SENDS_AT_START}\n${kit.returnsContributed}`, { respond: turn.respond });
		await open(session);
		await withTimeout(turn.called, 10_000, "the turn session_start sent did not call the model");
		expect(turn.seen).toEqual([true]);
		expect(session.skills.map(skill => skill.name)).toContain(SKILL);
	});

	it("answers session/new while that turn still runs, and session/cancel stops it", async () => {
		const modelCalled = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const session = await kit.build(SENDS_AT_START, {
			respond: async () => {
				modelCalled.resolve();
				await release.promise;
				return { content: ["ack"] };
			},
		});
		try {
			const { agent, sessionId } = await open(session);
			await withTimeout(modelCalled.promise, 10_000, "the turn session_start sent did not start");
			expect(session.isStreaming).toBe(true);

			const cancelled = agent.cancel({ sessionId });
			release.resolve();
			await withTimeout(cancelled, 10_000, "session/cancel did not return");
			expect(session.isStreaming).toBe(false);
		} finally {
			release.resolve();
		}
	});
});
