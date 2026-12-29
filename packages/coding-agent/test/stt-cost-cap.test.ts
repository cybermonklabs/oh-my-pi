/**
 * Cloud dictation posts the clip to a transcription endpoint and is billed inside the session
 * (`TranscriptionResult.usage`). The controller reads the session's cost gate before it sends, so a session past
 * `session.maxCost` transcribes nothing and the warning carries the cap's message, and what a transcription cost
 * goes on the session's spend.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { cfgSttSubmitTrigger } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

function usage(cost: number) {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function makeEditor() {
	return {
		insertText: vi.fn(),
		setVolatileText: vi.fn(),
		clearVolatileText: vi.fn(),
		commitVolatileText: vi.fn(),
		submit: vi.fn(),
		deleteBeforeCursor: vi.fn(),
	};
}

function makeOptions() {
	return { showWarning: vi.fn(), showStatus: vi.fn(), onStateChange: vi.fn() };
}

function registryFor(model: Model) {
	return {
		getError: () => undefined,
		getAvailable: () => [model],
		getAll: () => [model],
		resolver: vi.fn(() => vi.fn().mockResolvedValue("cloud-key")),
	};
}

describe("STTController and the session's cost cap", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttSubmitTrigger.set(settings, "never");
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		restoreSettingsTestState(state);
	});

	/** One dictation clip through the controller with `gate` as the session's gate. */
	async function dictate(gate: CostGate, result = { text: "cloud transcript", usage: usage(0.02) }) {
		const model = getBundledModel("openai", "whisper-1");
		settings.setModelRole("dictation", "openai/whisper-1");
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue(result);
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		controller = new STTController(
			callback => {
				onAudio = callback;
				return { stop: vi.fn() };
			},
			{ settings, registry: registryFor(model), getSessionId: () => "session-1", costGate: () => gate },
		);
		const editor = makeEditor();
		const options = makeOptions();

		await controller.toggle(editor, options);
		onAudio?.(null, new Float32Array([0.25]));
		await controller.toggle(editor, options);
		return { transcribe, editor, options };
	}

	it("a capped session transcribes nothing and warns with the cap's message", async () => {
		const capped = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 1.2, () => {});

		const { transcribe, editor, options } = await dictate(capped);

		expect(transcribe).not.toHaveBeenCalled();
		const warnings = options.showWarning.mock.calls.map(([message]) => String(message));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toStartWith("Cost cap reached:");
		expect(editor.commitVolatileText).not.toHaveBeenCalled();
		expect(capped.spent).toBe(1.2);
	});

	it("below the cap the clip is transcribed once", async () => {
		const below = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0.5, () => {});

		const { transcribe, editor, options } = await dictate(below);

		expect(transcribe).toHaveBeenCalledTimes(1);
		expect(options.showWarning).not.toHaveBeenCalled();
		expect(editor.commitVolatileText).toHaveBeenCalledWith("cloud transcript");
	});

	it("charges what the transcription cost to the session's gate", async () => {
		const below = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0.5, () => {});

		const { transcribe } = await dictate(below);

		expect(transcribe).toHaveBeenCalledTimes(1);
		expect(below.spent).toBeCloseTo(0.52, 10);
	});
});
