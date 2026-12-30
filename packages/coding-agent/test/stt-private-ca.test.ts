/**
 * Cloud dictation sends through the fetch that reads the session's cost cap, and that fetch sends each POST with the
 * transport's own fetch. So a transcription endpoint `OPENAI_BASE_URL` redirects away from OpenAI gets the
 * `NODE_EXTRA_CA_CERTS` CA through dictation as it does through a direct transcription, and OpenAI's own endpoint gets
 * neither. The stubbed `fetch` reads the TLS options a POST carries; no socket opens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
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

/** A synthetic PEM: the stub compares the text, nothing parses it. */
const CA = "-----BEGIN CERTIFICATE-----\nVEVTVENB\n-----END CERTIFICATE-----\n";
const REDIRECT = "https://transcription.example.test/v1";

type Post = { method: string | undefined; url: string; carriesCa: boolean };

/** The transcription endpoint behind the stubbed `fetch`: lists each request with whether its TLS options hold `CA`. */
function transcriptionEndpoint(): Post[] {
	const posts: Post[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const ca = (init as (RequestInit & { tls?: { ca?: string | string[] } }) | undefined)?.tls?.ca;
		posts.push({ method: init?.method, url: String(input), carriesCa: ca?.includes(CA) ?? false });
		return Response.json({ text: "dictated", usage: { cost: 0.02 } });
	}) as typeof fetch);
	return posts;
}

describe("cloud dictation and the extra CA of a redirected transcription endpoint", () => {
	let state: SettingsTestState | undefined;
	let scratch: TempDir | undefined;
	let controller: STTController | undefined;
	const saved = { baseUrl: Bun.env.OPENAI_BASE_URL, extraCa: Bun.env.NODE_EXTRA_CA_CERTS };

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttSubmitTrigger.set(settings, "never");
		settings.setModelRole(selectionWriter, "dictation", "openai/whisper-1");
		scratch = TempDir.createSync("stt-private-ca-");
		const caPath = scratch.join("private-ca.pem");
		await Bun.write(caPath, CA);
		__resetExtraCaCache();
		Bun.env.NODE_EXTRA_CA_CERTS = caPath;
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.restoreAllMocks();
		if (saved.baseUrl === undefined) delete Bun.env.OPENAI_BASE_URL;
		else Bun.env.OPENAI_BASE_URL = saved.baseUrl;
		if (saved.extraCa === undefined) delete Bun.env.NODE_EXTRA_CA_CERTS;
		else Bun.env.NODE_EXTRA_CA_CERTS = saved.extraCa;
		__resetExtraCaCache();
		scratch?.removeSync();
		scratch = undefined;
		restoreSettingsTestState(state);
	});

	it.each([
		["a redirected endpoint gets the CA through dictation, as through a direct transcription", true],
		["OpenAI's own endpoint gets the CA neither way (control)", false],
	] as const)("%s", async (_label, redirected) => {
		if (redirected) Bun.env.OPENAI_BASE_URL = REDIRECT;
		else delete Bun.env.OPENAI_BASE_URL;
		const posts = transcriptionEndpoint();
		const model = getBundledModel("openai", "whisper-1");
		const expected: Post = {
			method: "POST",
			url: `${redirected ? "https://transcription.example.test" : "https://api.openai.com"}/v1/audio/transcriptions`,
			carriesCa: redirected,
		};

		await transcribeAudio(
			model,
			{ audio: Uint8Array.of(1), mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "cloud-key" },
		);
		expect(posts).toEqual([expected]);

		const gate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0.5, () => {});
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
					resolver: () => () => "cloud-key",
				},
				getSessionId: () => "session-1",
				costGate: () => gate,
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
		await controller.toggle(editor, options);

		expect(options.showWarning).not.toHaveBeenCalled();
		expect(editor.commitVolatileText).toHaveBeenCalledWith("dictated");
		expect(posts).toEqual([expected, expected]);
		// The cap was read on the dictation POST, and its cost charged to the session's gate.
		expect(gate.spent).toBeCloseTo(0.52, 10);
	});
});
