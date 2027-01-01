/**
 * Contract: the composer's cold-resume chip speaks of the next user turn. While the viewed session's run is open,
 * the composer does not ask for it (each ask can plan a whole trim of the branch); once the run has closed it asks
 * again, so after a break the chip is there as before, also after a run that ended without a reply.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	cfgCompactionIdleEnabled,
	cfgCompactionIdleMethodOrder,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionSpotlightTargetTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { type } from "@oh-my-pi/omptype";
import { appendTrimmableTurn } from "../helpers/agent-session-8";
import { nativeShell } from "../helpers/native-shell";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

describe("the cold-resume chip around an open run", () => {
	let h: ModeHarness;
	let respond: (request: number, signal: AbortSignal | undefined) => MockResponse;
	/** Per ask for the preview: whether the viewed session's run was open then. */
	let asks: boolean[];
	/** How many asks there were when the run closed. */
	let asksAtClose: number | undefined;

	beforeEach(async () => {
		asks = [];
		asksAtClose = undefined;
		let requests = 0;
		const live = createMockModel({ handler: (_context, options) => respond(requests++, options?.signal) });
		h = await createModeHarness({
			agent: { streamFn: live.stream, getApiKey: () => "test-key" },
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			terminal: { columns: 120, rows: 32 },
		});
		const { session, mode } = h;
		// A session back after a break (its last reply is from long ago), over the idle threshold.
		appendTrimmableTurn(session.sessionManager, 1);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		cfgCompactionIdleEnabled.set(session.settings, true);
		cfgCompactionIdleMethodOrder.set(session.settings, ["shake"]);
		cfgCompactionIdleThresholdTokens.set(session.settings, 1);
		cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
		cfgToolsApprovalMode.override(session.settings, "yolo");
		const step: AgentTool = {
			name: "step",
			label: "Step",
			description: "Takes one step",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "stepped" }] }),
		};
		session.agent.setTools([step]);
		const preview = session.getPendingColdCompaction.bind(session);
		vi.spyOn(session, "getPendingColdCompaction").mockImplementation(() => {
			asks.push(session.runStartedAt !== undefined);
			return preview();
		});
		// The run's close comes before its `agent_end`. From then on the session reads as back after a break again, so
		// the chip shows only if the composer asks once more after the close.
		session.subscribeRunState(state => {
			if (state !== "idle") return;
			asksAtClose = asks.length;
			setSystemTime(new Date(Date.now() + TWO_HOURS_MS));
		});
		mode.eventController.subscribeToAgent();
		mode.syncComposerState();
	});

	afterEach(async () => {
		setSystemTime();
		await h.dispose();
	});

	/**
	 * The chip as the meter shows it. The user then sends without the pass (Backspace at the start), so the trimmable
	 * turn stays and the chip can come back: the cancel holds only while the branch stays where it is.
	 */
	async function chipShownThenSkipped(): Promise<() => boolean> {
		const ui = await nativeShell(h.mode.shell);
		const shown = () => {
			const marks = ui.node("meter", "context").p.marks;
			return Array.isArray(marks) && marks.some(mark => mark?.act === "compaction.cancel");
		};
		expect(shown()).toBe(true);
		expect(h.session.cancelPendingColdCompaction()).toBe(true);
		h.mode.syncComposerState();
		expect(shown()).toBe(false);
		return shown;
	}

	it("is not asked for while a turn of several messages runs, and is back once the turn has ended", async () => {
		const shown = await chipShownThenSkipped();
		respond = request =>
			request === 0 ? { content: [{ type: "toolCall", name: "step", arguments: {} }] } : { content: ["Done."] };

		await h.session.prompt("next card");
		await h.term.waitFor(() => asksAtClose !== undefined && shown(), 20_000);

		expect(h.session.agent.state.messages.slice(-4).map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(asks.filter(open => open)).toEqual([]);
		expect(asks.length).toBeGreaterThan(asksAtClose!);
	}, 30_000);

	it("is back after a turn that was stopped before any reply", async () => {
		const shown = await chipShownThenSkipped();
		const requested = Promise.withResolvers<void>();
		respond = () => {
			requested.resolve();
			return { content: ["Too late."], delayMs: 60_000 };
		};

		const turn = h.session.prompt("next card");
		await requested.promise;
		expect(h.session.runStartedAt).toBeDefined();
		await h.session.abort();
		await turn.catch(() => {});
		await h.term.waitFor(() => asksAtClose !== undefined && shown(), 20_000);

		expect(h.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(asks.filter(open => open)).toEqual([]);
		expect(asks.length).toBeGreaterThan(asksAtClose!);
	}, 30_000);
});
