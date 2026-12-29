/**
 * Cloud dictation goes through the send point (`sendTranscription`), whose fetch holds each POST while `/pause` is
 * engaged and then calls the controller's own fetch in the step that sends. The controller reads the session's cost
 * gate there, so a cap crossed while the POST waited out the pause holds it: nothing is sent and the warning carries
 * the cap's message. Below the cap the POST goes out after the resume and its cost is charged. The rows run with the
 * replay after a 401 too, which the pause can catch as well. Only the controller's gate is given (`costGate`), so the
 * read measured is the controller's, not the send point's own.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { cfgSttSubmitTrigger } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

let state: SettingsTestState | undefined;
let controller: STTController | undefined;

beforeEach(async () => {
	state = beginSettingsTest();
	await Settings.init({ inMemory: true });
	cfgSttSubmitTrigger.set(settings, "never");
	settings.setModelRole("dictation", "openai/whisper-1");
});

afterEach(() => {
	agentPauseGate.resume();
	controller?.dispose();
	controller = undefined;
	vi.restoreAllMocks();
	restoreSettingsTestState(state);
});

it.each([
	["the cap crossed during the pause", true, false],
	["the cap not crossed", false, false],
	["the cap crossed during the pause before the replay after a 401", true, true],
	["the cap not crossed before the replay after a 401", false, true],
] as const)("dictation reads the cap in the step that sends, after /pause (%s)", async (_label, crossCap, retry) => {
	const model = getBundledModel("openai", "whisper-1");
	const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0.5, () => {});
	const parked = Promise.withResolvers<void>();
	const wait = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
	vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
		parked.resolve();
		return wait(signal);
	});
	const sent: Array<string | null> = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: string | URL | Request, init?: RequestInit) => {
		sent.push(new Headers(init?.headers).get("authorization"));
		if (retry && sent.length === 1) {
			// The replay after this 401 waits out the pause the test engages now.
			agentPauseGate.pause();
			return Response.json({ error: { message: "bad key", code: "invalid_api_key" } }, { status: 401 });
		}
		return Response.json({ text: "dictated", usage: { cost: 0.02 } });
	}) as typeof fetch);
	const registry = {
		getError: () => undefined,
		getAvailable: () => [model],
		getAll: () => [model],
		resolver: () => (ctx: { error?: unknown }) => (ctx.error ? "fresh-key" : "first-key"),
	};
	let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
	controller = new STTController(
		callback => {
			onAudio = callback;
			return { stop: vi.fn() };
		},
		{ settings, registry, getSessionId: () => "session-1", costGate: () => costGate },
	);
	const editor = {
		insertText: vi.fn(),
		setVolatileText: vi.fn(),
		clearVolatileText: vi.fn(),
		commitVolatileText: vi.fn(),
		submit: vi.fn(),
		deleteBeforeCursor: vi.fn(),
	};
	const options = { showWarning: vi.fn(), showStatus: vi.fn(), onStateChange: vi.fn() };
	await controller.toggle(editor, options);
	expect(onAudio).toBeDefined();
	onAudio?.(null, new Float32Array([0.25]));
	if (!retry) agentPauseGate.pause();

	const stopped = controller.toggle(editor, options);
	expect(await Promise.race([parked.promise.then(() => "parked"), stopped.then(() => "not parked")])).toBe("parked");
	expect(agentPauseGate.paused).toBe(true);
	const before = retry ? ["Bearer first-key"] : [];
	expect(sent).toEqual(before);
	if (crossCap) costGate.record(0.75);
	agentPauseGate.resume();
	await stopped;

	if (crossCap) {
		expect(sent).toEqual(before);
		expect(options.showWarning.mock.calls[0]?.[0]).toStartWith("Cost cap reached:");
		expect(editor.commitVolatileText).not.toHaveBeenCalled();
		expect(costGate.spent).toBeCloseTo(1.25, 10);
	} else {
		expect(sent).toEqual([...before, retry ? "Bearer fresh-key" : "Bearer first-key"]);
		expect(options.showWarning).not.toHaveBeenCalled();
		expect(editor.commitVolatileText).toHaveBeenCalledWith("dictated");
		expect(costGate.spent).toBeCloseTo(0.52, 10);
	}
});
