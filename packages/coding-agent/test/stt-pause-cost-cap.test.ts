/**
 * Cloud dictation goes through the send point (`sendTranscription`), whose fetch holds each POST while `/pause` is
 * engaged and then calls the controller's own fetch in the step that sends. The controller reads the session's cost
 * gate there, so a cap crossed while the POST waited out the pause holds it: nothing is sent and the warning carries
 * the cap's message. Below the cap the POST goes out after the resume and its cost is charged. The rows run with the
 * replay after a 401 too, which the pause can catch as well. Only the controller's gate is given (`costGate`), so the
 * read measured is the controller's, not the send point's own. The cap's fetch sends with the fetch the send point
 * would use without it, so an endpoint `OPENAI_BASE_URL` redirects keeps the `NODE_EXTRA_CA_CERTS` CA after the pause.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { mintCommitPointWriter } from "@oh-my-pi/pi-coding-agent/config/selection-settings";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { cfgSttSubmitTrigger } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { __resetExtraCaCache, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

/** Model roles take a selection settings writer: the session commit point's (INFRA-3570). */
const selectionWriter = mintCommitPointWriter();

let state: SettingsTestState | undefined;
let controller: STTController | undefined;

beforeEach(async () => {
	state = beginSettingsTest();
	await Settings.init({ inMemory: true });
	cfgSttSubmitTrigger.set(settings, "never");
	settings.setModelRole(selectionWriter, "dictation", "openai/whisper-1");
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

/** A synthetic PEM: the stub compares the text, nothing parses it. */
const CA = "-----BEGIN CERTIFICATE-----\nVEVTVENB\n-----END CERTIFICATE-----\n";

// The cap's fetch adds its read and sends with the fetch the send point would use without it, so the POST the
// ticket's fetch lets out after `/pause` still carries the `NODE_EXTRA_CA_CERTS` CA a redirected endpoint needs.
it.each([
	["an endpoint OPENAI_BASE_URL redirects gets the CA", true],
	["OpenAI's own endpoint gets no CA (control)", false],
] as const)("dictation after /pause keeps the transport's extra CA: %s", async (_label, redirected) => {
	const saved = { baseUrl: Bun.env.OPENAI_BASE_URL, extraCa: Bun.env.NODE_EXTRA_CA_CERTS };
	using scratch = TempDir.createSync("stt-pause-ca-");
	const caPath = scratch.join("private-ca.pem");
	await Bun.write(caPath, CA);
	__resetExtraCaCache();
	Bun.env.NODE_EXTRA_CA_CERTS = caPath;
	if (redirected) Bun.env.OPENAI_BASE_URL = "https://transcription.example.test/v1";
	else delete Bun.env.OPENAI_BASE_URL;
	try {
		const model = getBundledModel("openai", "whisper-1");
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0.5, () => {});
		const parked = Promise.withResolvers<void>();
		const wait = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
		vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
			parked.resolve();
			return wait(signal);
		});
		const posts: Array<{ url: string; carriesCa: boolean }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			const ca = (init as (RequestInit & { tls?: { ca?: string | string[] } }) | undefined)?.tls?.ca;
			posts.push({ url: String(input), carriesCa: ca?.includes(CA) ?? false });
			return Response.json({ text: "dictated", usage: { cost: 0.02 } });
		}) as typeof fetch);
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		controller = new STTController(
			callback => {
				onAudio = callback;
				return { stop: vi.fn() };
			},
			{
				settings,
				registry: {
					getError: () => undefined,
					getAvailable: () => [model],
					getAll: () => [model],
					resolver: () => () => "first-key",
				},
				getSessionId: () => "session-1",
				costGate: () => costGate,
				getCostGate: () => costGate,
			},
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
		agentPauseGate.pause();

		const stopped = controller.toggle(editor, options);
		const first = await Promise.race([parked.promise.then(() => "parked"), stopped.then(() => "not parked")]);
		expect(first).toBe("parked");
		expect(posts).toEqual([]);
		agentPauseGate.resume();
		await stopped;

		expect(options.showWarning).not.toHaveBeenCalled();
		expect(editor.commitVolatileText).toHaveBeenCalledWith("dictated");
		const host = redirected ? "https://transcription.example.test" : "https://api.openai.com";
		expect(posts).toEqual([{ url: `${host}/v1/audio/transcriptions`, carriesCa: redirected }]);
		expect(costGate.spent).toBeCloseTo(0.52, 10);
	} finally {
		if (saved.baseUrl === undefined) delete Bun.env.OPENAI_BASE_URL;
		else Bun.env.OPENAI_BASE_URL = saved.baseUrl;
		if (saved.extraCa === undefined) delete Bun.env.NODE_EXTRA_CA_CERTS;
		else Bun.env.NODE_EXTRA_CA_CERTS = saved.extraCa;
		__resetExtraCaCache();
	}
});
