/**
 * Cloud dictation posts the clip to a transcription endpoint and is billed inside the session
 * (`TranscriptionResult.usage`). The controller reads the session's cost gate in the fetch that sends each POST, after
 * the credential wait (a refresh after a 401 included), so a session past `session.maxCost` transcribes nothing and the
 * warning carries the cap's message. What a transcription cost goes on the gate that admitted it and in the session's
 * journal, Whisper's duration price included: from the reply's `usage.seconds`, else its `duration`, else the length
 * of the WAV clip sent. Each test runs the real transport against a stubbed `fetch`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { mintCommitPointWriter } from "@oh-my-pi/pi-coding-agent/config/selection-settings";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate, type CostLedger } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgSttSubmitTrigger } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

/** Model roles take a selection settings writer: the session commit point's (INFRA-3570). */
const selectionWriter = mintCommitPointWriter();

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

/** A session gate with a $1 cap that has spent `spent`. */
function gate(spent: number): CostGate {
	return new CostGate(Settings.isolated({ "session.maxCost": 1 }), spent, () => {});
}

/** The transcription endpoint behind the stubbed `fetch`: answers every POST with `reply`, and lists their paths. */
function transcriptionEndpoint(reply: unknown): string[] {
	const posts: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
		posts.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
		return Response.json(reply);
	}) as typeof fetch);
	return posts;
}

describe("STTController and the session's cost cap", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttSubmitTrigger.set(settings, "never");
		settings.setModelRole(selectionWriter, "dictation", "openai/whisper-1");
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
	});

	/** One Whisper dictation clip of `samples` through the controller, with `costGate` as the session's gate. */
	async function dictate(
		costGate: CostGate,
		{
			reply = { text: "cloud transcript", usage: { cost: 0.02 } },
			samples = new Float32Array([0.25]),
			ledger,
		}: { reply?: unknown; samples?: Float32Array; ledger?: CostLedger } = {},
	) {
		const posts = transcriptionEndpoint(reply);
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		controller = new STTController(
			callback => {
				onAudio = callback;
				return { stop: vi.fn() };
			},
			{
				settings,
				registry: registryFor(getBundledModel("openai", "whisper-1")),
				getSessionId: () => "session-1",
				costGate: () => costGate,
				ledger,
			},
		);
		const editor = makeEditor();
		const options = makeOptions();

		await controller.toggle(editor, options);
		expect(onAudio).toBeDefined();
		onAudio?.(null, samples);
		await controller.toggle(editor, options);
		return { posts, editor, options };
	}

	it("a capped session transcribes nothing and warns with the cap's message", async () => {
		const capped = gate(1.2);

		const { posts, editor, options } = await dictate(capped);

		expect(posts).toEqual([]);
		const warnings = options.showWarning.mock.calls.map(([message]) => String(message));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toStartWith("Cost cap reached:");
		expect(editor.commitVolatileText).not.toHaveBeenCalled();
		expect(capped.spent).toBe(1.2);
	});

	it("below the cap the clip is transcribed once", async () => {
		const { posts, editor, options } = await dictate(gate(0.5));

		expect(posts).toEqual(["/v1/audio/transcriptions"]);
		expect(options.showWarning).not.toHaveBeenCalled();
		expect(editor.commitVolatileText).toHaveBeenCalledWith("cloud transcript");
	});

	it("charges what the transcription cost to the session's gate", async () => {
		const below = gate(0.5);

		const { posts } = await dictate(below);

		expect(posts).toHaveLength(1);
		expect(below.spent).toBeCloseTo(0.52, 10);
	});

	it.each([
		["duration-only usage", { text: "cloud transcript", usage: { type: "duration", seconds: 60 } }],
		["a reported cost", { text: "cloud transcript", usage: { type: "duration", seconds: 60, cost: 0.006 } }],
		["a top-level duration and no usage", { text: "cloud transcript", duration: 60 }],
		["neither a usage block nor a duration", { text: "cloud transcript" }],
	])("a one-minute Whisper clip costs $0.006 with %s", async (_label, reply) => {
		const nearCap = gate(0.995);

		const { posts, editor } = await dictate(nearCap, { reply, samples: new Float32Array(60 * 16_000) });

		expect(posts).toEqual(["/v1/audio/transcriptions"]);
		expect(editor.commitVolatileText).toHaveBeenCalledWith("cloud transcript");
		expect(nearCap.spent).toBeCloseTo(1.001, 10);
		expect(nearCap.check()?.spent).toBeCloseTo(1.001, 10);
	});

	it.each([
		["usage.seconds", { text: "cloud transcript", usage: { type: "duration", seconds: 30 }, duration: 45 }],
		["top-level duration", { text: "cloud transcript", duration: 30 }],
	])("the reply's %s outweighs the clip's own length", async (_label, reply) => {
		const running = gate(0.5);

		await dictate(running, { reply, samples: new Float32Array(60 * 16_000) });

		expect(running.spent).toBeCloseTo(0.503, 10);
	});

	it("writes the charge to the session's journal, so a gate rebuilt from it keeps it", async () => {
		using dir = TempDir.createSync("@pi-stt-cost-cap-journal-");
		const manager = SessionManager.inMemory(dir.path());
		manager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
		const earlier = createAssistantMessage("earlier reply");
		earlier.usage.cost.total = 0.5;
		manager.appendMessage(earlier);
		const running = gate(manager.getUsageStatistics().cost);

		await dictate(running, { ledger: manager });

		expect(running.spent).toBeCloseTo(0.52, 10);
		expect(gate(manager.getUsageStatistics().cost).spent).toBeCloseTo(0.52, 10);
		const journaled = manager.getEntries().filter(entry => entry.type === "model_usage");
		expect(journaled).toMatchObject([{ purpose: "dictation", provider: "openai", model: "whisper-1" }]);
	});
});

describe("dictation admission at each transcription POST", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttSubmitTrigger.set(settings, "never");
		settings.setModelRole(selectionWriter, "dictation", "openai/whisper-1");
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
	});

	/**
	 * A dictation whose credential lookup waits until the test releases it: the first lookup at once with `retry`
	 * (that key is refused with a 401, and the replay waits), else the first. The cap is crossed during the wait when
	 * `crossCap`.
	 */
	async function exercise(crossCap: boolean, retry: boolean) {
		const costGate = gate(0.5);
		const credentials = Promise.withResolvers<string>();
		const resolving = Promise.withResolvers<void>();
		const registry = {
			...registryFor(getBundledModel("openai", "whisper-1")),
			resolver: () => (ctx: { error?: unknown }) => {
				if (retry && ctx.error === undefined) return "first-key";
				resolving.resolve();
				return credentials.promise;
			},
		};
		const requests: Array<{ path: string; authorization: string | null }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			requests.push({ path: url.pathname, authorization: new Headers(init?.headers).get("authorization") });
			if (retry && requests.length === 1) {
				return Response.json({ error: { message: "bad key", code: "invalid_api_key" } }, { status: 401 });
			}
			return Response.json({ text: "cloud transcript", usage: { cost: 0.02 } });
		}) as typeof fetch);
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		controller = new STTController(
			callback => {
				onAudio = callback;
				return { stop: vi.fn() };
			},
			{ settings, registry, getSessionId: () => "session-1", costGate: () => costGate },
		);
		const editor = makeEditor();
		const options = makeOptions();
		await controller.toggle(editor, options);
		expect(onAudio).toBeDefined();
		onAudio?.(null, new Float32Array([0.25]));
		const stopped = controller.toggle(editor, options);
		expect(await Promise.race([resolving.promise.then(() => "resolving"), stopped.then(() => "not resolving")])).toBe(
			"resolving",
		);
		expect(requests.map(request => request.authorization)).toEqual(retry ? ["Bearer first-key"] : []);
		if (crossCap) costGate.record(0.75);
		credentials.resolve("new-key");
		await stopped;
		return { requests, options, editor, spent: costGate.spent };
	}

	it.each([false, true])(
		"below the cap, the POST goes out after the credential wait (401 replay: %s)",
		async retry => {
			const { requests, options, editor, spent } = await exercise(false, retry);

			expect(requests.map(request => request.authorization)).toEqual(
				retry ? ["Bearer first-key", "Bearer new-key"] : ["Bearer new-key"],
			);
			expect(requests.every(request => request.path.endsWith("/audio/transcriptions"))).toBe(true);
			expect(editor.commitVolatileText).toHaveBeenCalledWith("cloud transcript");
			expect(options.showWarning).not.toHaveBeenCalled();
			expect(spent).toBeCloseTo(0.52, 10);
		},
	);

	it.each([false, true])("a cap crossed during the credential wait holds the POST (401 replay: %s)", async retry => {
		const { requests, options, editor } = await exercise(true, retry);

		expect(requests.map(request => request.authorization)).toEqual(retry ? ["Bearer first-key"] : []);
		expect(options.showWarning.mock.calls[0]?.[0]).toStartWith("Cost cap reached:");
		expect(editor.commitVolatileText).not.toHaveBeenCalled();
	});
});
