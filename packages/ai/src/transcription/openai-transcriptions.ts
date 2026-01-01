import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { Api, FetchImpl, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { type } from "@oh-my-pi/omptype";
import { vendorRequestFetch } from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import { type ApiKey, withAuth } from "../auth-retry";
import * as AIError from "../error";
import { isRedirectedOpenAIModel, withOpenAIVendorBaseUrl } from "../providers/openai-vendor-model";
import { requestBaseUrl } from "../utils/request-base-url";
import type { TranscriptionRequest, TranscriptionResult, TranscriptionSegment, TranscriptionWord } from "./types";

export interface TranscriptionOptions {
	apiKey: ApiKey;
	/**
	 * Sends each POST, the replay after a 401 included, in place of this transport's own fetch. A caller that must
	 * read a guard in the step that sends (a session's cost cap) reads it here, in this function: it runs with the
	 * credential resolved, after every wait the request made, and a throw sends nothing and rejects the transcription
	 * with it. Such a caller then sends with the fetch this transport would use without one,
	 * `vendorRequestFetch(undefined, isRedirectedOpenAIModel(withOpenAIVendorBaseUrl(model)))`: a request
	 * `OPENAI_BASE_URL` redirects trusts the `NODE_EXTRA_CA_CERTS` CA only through it.
	 */
	fetch?: FetchImpl;
	signal?: AbortSignal;
}

/** Non-2xx response from an OpenAI-compatible transcription endpoint. */
export class TranscriptionApiError extends AIError.ProviderHttpError {
	override readonly name = "TranscriptionApiError";
}

const upstreamResponseSchema = type({
	text: "string",
	"language?": "string",
	"duration?": "number",
	"segments?": "object[]",
	"words?": "object[]",
	"usage?": "object",
});

interface UpstreamUsage {
	input_tokens?: unknown;
	output_tokens?: unknown;
	total_tokens?: unknown;
	cost?: unknown;
	seconds?: unknown;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * USD per second of billed audio for transcription models priced by duration, which a catalog token rate cannot
 * express. OpenAI's Whisper costs $0.006 a minute (https://developers.openai.com/api/docs/models/whisper-1). Its
 * reply carries no cost and reports the seconds only where it has a `usage` block (`usage: { type: "duration",
 * seconds }`), which the JSON response format marks optional, so the duration comes from the reply's own
 * `duration` or from the clip sent when `usage` has none. OpenRouter's duration-priced rows need no entry: their
 * replies always carry `usage.cost`.
 */
const DURATION_USD_PER_SECOND: Readonly<Record<string, number>> = {
	"openai/whisper-1": 0.006 / 60,
};

/** The four ASCII bytes at `offset` in `view`: a RIFF chunk's name. */
function fourCC(view: DataView, offset: number): string {
	let name = "";
	for (let index = 0; index < 4; index++) name += String.fromCharCode(view.getUint8(offset + index));
	return name;
}

/**
 * Seconds of audio in `audio` when it is a RIFF/WAVE clip with a readable `fmt ` byte rate and `data` chunk, else
 * undefined: what a duration-priced reply that reports no duration of its own is charged for. A clip in another
 * container (a caller that posts its own file) is not measured here.
 */
function wavSeconds(audio: Uint8Array): number | undefined {
	if (audio.byteLength < 44) return undefined;
	const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
	if (fourCC(view, 0) !== "RIFF" || fourCC(view, 8) !== "WAVE") return undefined;
	let byteRate: number | undefined;
	let offset = 12;
	while (offset + 8 <= view.byteLength) {
		const name = fourCC(view, offset);
		const size = view.getUint32(offset + 4, true);
		const body = offset + 8;
		if (name === "fmt " && size >= 16 && body + 16 <= view.byteLength) {
			byteRate = view.getUint32(body + 8, true);
		} else if (name === "data") {
			// A streamed clip can carry a 0 or 0xFFFFFFFF size: measure what the file actually holds.
			const bytes = size > 0 && body + size <= view.byteLength ? size : view.byteLength - body;
			if (byteRate === undefined || byteRate <= 0 || bytes <= 0) return undefined;
			return bytes / byteRate;
		}
		// Chunks are padded to an even length.
		offset = body + size + (size % 2);
	}
	return undefined;
}

/**
 * The usage of one reply: what the provider reported, with a duration-priced model's own tariff added when it
 * reported no cost. `billedSeconds` is the duration this request is charged for when the reply reports none of its
 * own ({@link wavSeconds} of the clip sent): a clip that was sent is never charged nothing.
 */
function decodeUsage(
	model: Model<Api>,
	raw: unknown,
	reportedDuration: number | undefined,
	billedSeconds: number | undefined,
): { usage: Usage; seconds?: number } {
	const upstream = raw && typeof raw === "object" ? (raw as UpstreamUsage) : {};
	const input = finiteNumber(upstream.input_tokens) ?? 0;
	const output = finiteNumber(upstream.output_tokens) ?? 0;
	const reportedTotal = finiteNumber(upstream.total_tokens);
	const reportedCost = finiteNumber(upstream.cost);
	const seconds = finiteNumber(upstream.seconds);
	const usage: Usage = {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: reportedTotal ?? input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: reportedCost ?? 0 },
	};
	if (reportedCost === undefined) {
		calculateCost(model, usage);
		const perSecond = DURATION_USD_PER_SECOND[`${model.provider}/${model.id}`];
		// The reply's own seconds, else the duration it reports, else the clip's own length.
		const billed = seconds ?? finiteNumber(reportedDuration) ?? billedSeconds;
		if (perSecond !== undefined && billed !== undefined) usage.cost.total += perSecond * billed;
	}
	return { usage, seconds };
}

async function responseError(response: Response, model: Model<Api>): Promise<TranscriptionApiError> {
	const { detail, code } = AIError.responseErrorDetail(await response.text());
	return new TranscriptionApiError(
		`${model.provider}/${model.id} transcription API error (${response.status}): ${detail || response.statusText}`,
		response.status,
		{ headers: response.headers, code },
	);
}

/** Call an OpenAI/OpenRouter-compatible multipart transcription endpoint. */
export async function transcribeOpenAI(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	model = withOpenAIVendorBaseUrl(model);
	const form = new FormData();
	const fileName = request.fileName?.trim() || "audio";
	form.append("file", new File([request.audio], fileName, { type: request.mimeType }));
	form.append("model", model.requestModelId ?? model.id);
	form.append("response_format", request.responseFormat);
	if (request.language !== undefined) form.append("language", request.language);
	if (request.prompt !== undefined) form.append("prompt", request.prompt);
	if (request.temperature !== undefined) form.append("temperature", String(request.temperature));
	for (const granularity of request.timestampGranularities ?? []) {
		form.append("timestamp_granularities[]", granularity);
	}

	const fetchImpl = vendorRequestFetch(options.fetch, isRedirectedOpenAIModel(model));
	const url = `${requestBaseUrl(model)}/audio/transcriptions`;
	const response = await withAuth(
		options.apiKey,
		async key => {
			const attempt = await fetchImpl(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
				body: form,
				signal: options.signal,
			});
			if (!attempt.ok) throw await responseError(attempt, model);
			return attempt;
		},
		{ signal: options.signal },
	);

	const body: unknown = await response.json();
	const parsed = upstreamResponseSchema(body);
	if (parsed instanceof type.errors) {
		throw new AIError.ProviderResponseError(
			`${model.provider}/${model.id} transcription response is malformed: ${parsed.summary}`,
			{ provider: model.provider, kind: "envelope" },
		);
	}
	const clip = request.audio instanceof Uint8Array ? request.audio : new Uint8Array(await request.audio.arrayBuffer());
	const decoded = decodeUsage(model, parsed.usage, parsed.duration, wavSeconds(clip));
	return {
		text: parsed.text,
		...(parsed.language !== undefined && { language: parsed.language }),
		...(parsed.duration !== undefined && { duration: parsed.duration }),
		...(parsed.segments !== undefined && { segments: parsed.segments as TranscriptionSegment[] }),
		...(parsed.words !== undefined && { words: parsed.words as TranscriptionWord[] }),
		...(decoded.seconds !== undefined && { seconds: decoded.seconds }),
		usage: decoded.usage,
	};
}
