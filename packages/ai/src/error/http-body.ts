import { isRecord } from "@oh-my-pi/pi-utils";
import { isCyberPolicyRefusal, namesRetryableServerError } from "./flags";

/** A provider HTTP error message whose whole body is one JSON object. */
export interface HttpErrorBody {
	status: number;
	body: Record<string, unknown>;
}

const HTTP_STATUS_BODY_PATTERN = /^(\d{3}) ([\s\S]+)$/;

/**
 * The JSON body of a provider HTTP error message, `<status> <body>`. Callers
 * that already hold the HTTP status may pass it for a raw body without the
 * prefix.
 *
 * Pass the provider's own text (`errorMessage`), never omp's display text
 * (`errorDisplayMessage`): the whole body after the status must be one JSON
 * object, and nothing is removed to make it parse. Text after the object,
 * even text shaped like omp's retry hint or request-dump line, is part of the
 * body, so such a body has no structured form.
 */
export function parseHttpErrorBody(errorMessage: string, status?: number): HttpErrorBody | undefined {
	const match = HTTP_STATUS_BODY_PATTERN.exec(errorMessage);
	const messageStatus = match ? Number(match[1]) : undefined;
	if (status !== undefined && messageStatus !== undefined && status !== messageStatus) return undefined;
	const responseStatus = status ?? messageStatus;
	if (responseStatus === undefined) return undefined;
	let body: unknown;
	try {
		body = JSON.parse(match ? match[2]! : errorMessage);
	} catch {
		return undefined;
	}
	return isRecord(body) ? { status: responseStatus, body } : undefined;
}

/**
 * The reason a provider HTTP failure gives, for one-line displays: `<status>
 * <error.message>` when the provider's text (`errorMessage`) is a JSON error
 * object with a message, else that text unchanged. A short preview of the raw
 * `<status> <JSON body>` holds only envelope keys (`400 {"type":"error",…`).
 */
export function httpErrorReason(errorMessage: string): string {
	const parsed = parseHttpErrorBody(errorMessage);
	const error = parsed?.body.error;
	const message = isRecord(error) ? error.message : undefined;
	return typeof message === "string" && message.trim() ? `${parsed!.status} ${message}` : errorMessage;
}

/** What a provider response body says about a failure. */
export interface ResponseFailure {
	/** Its machine code (`cyber_policy`, say), absent when the body names none. */
	code: string | undefined;
}

/** A body's own code, when it is a usable string. */
function usableCode(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The keys under which a gateway nests the error it relays, read after the error that carries them. */
const NESTED_ERROR_KEYS = ["error", "detail", "upstream"] as const;
/** At most this many errors are read from one body, so a deep payload cannot extend the read. */
const MAX_ERROR_CANDIDATES = 12;

/**
 * The errors a body or stream frame carries, in the order a reader prefers them: its `error` and `detail`, a
 * Responses event's `response.error` and `response.detail`, then `response.status_details.error`, each followed
 * by the errors it nests under `error`, `detail` or `upstream` (an Azure-compatible gate double-wraps
 * `{ error: { error: { code, message } } }`; a gateway relays the upstream's error under `detail` or `upstream`
 * beside its own code) and by the provider body an OpenRouter envelope carries as text in `metadata.raw`.
 *
 * A wrapper is read before what it wraps, so a code the wrapper names is the body's own and a code the inner
 * error names stands where the wrapper names none. Bounded by {@link MAX_ERROR_CANDIDATES}. A body carries more
 * than one of these at once, and each is read: a refusal in any of them is the body's refusal.
 */
function bodyErrorCandidates(parsed: Record<string, unknown>): unknown[] {
	const response = isRecord(parsed.response) ? parsed.response : undefined;
	const statusDetails = isRecord(response?.status_details) ? response.status_details : undefined;
	const queue = [parsed.error, parsed.detail, response?.error, response?.detail, statusDetails?.error];
	const candidates: unknown[] = [];
	const seen = new Set<object>();
	while (queue.length > 0 && candidates.length < MAX_ERROR_CANDIDATES) {
		const candidate = queue.shift();
		if (candidate === undefined) continue;
		candidates.push(candidate);
		if (!isRecord(candidate) || seen.has(candidate)) continue;
		seen.add(candidate);
		for (const key of NESTED_ERROR_KEYS) if (candidate[key] !== undefined) queue.push(candidate[key]);
		const raw = isRecord(candidate.metadata) ? candidate.metadata.raw : undefined;
		if (typeof raw === "string") {
			try {
				const body = JSON.parse(raw);
				if (isRecord(body)) queue.push(body.error ?? body);
			} catch {
				// A relayed body that is no JSON carries no error of its own to read.
			}
		}
	}
	return candidates;
}

/**
 * A refusal code an error names in a `code` or `type` field, as the provider spells it. The shared classifier
 * decides, so `CYBER_POLICY` is the same refusal as `cyber_policy`, and every reader of the code compares it the
 * same way.
 */
function refusalCodeOf(candidate: unknown): string | undefined {
	if (!isRecord(candidate)) return undefined;
	return [candidate.code, candidate.type]
		.map(usableCode)
		.find(value => value !== undefined && isCyberPolicyRefusal({ code: value }));
}

/**
 * What a provider response body says about a failure, whatever the HTTP status: a reply that failed at HTTP 200
 * (`status: "failed"`, or an `error` object) is one, with or without a code. `body` is the raw response text or
 * its parsed JSON, or a parsed stream frame. Every provider path that turns a response or a frame into an error
 * decides here, so none reads the body its own way (`scripts/error-code-census.ts` finds every site and
 * `test/error-code-census.test.ts` holds each to this reader): the code is the error's (`error.code`, also nested
 * as {@link bodyErrorCandidates} reads it), else the body's own (`code`, as a flat frame carries it), and the
 * error carries it on so the shared classifiers (`isCyberPolicyRefusal`, `classify`) see it, `cyber_policy`
 * included. A code the body names is handed on as the body spells it, so every reader compares it as the shared
 * classifier does, without case.
 *
 * OpenAI's refusal is final, so the body's own words decide the code where the body names none. The body names
 * the refusal two ways:
 *
 * - with a refusal code or type on any error it carries, in whatever case (`CYBER_POLICY` is that refusal). This
 *   is the provider naming it, so it decides over every other code the body carries;
 * - with a message that says the refusal in its own words — a bare `error` string included — but only where the
 *   body names no machine code at all. A code is the provider's own verdict about the failure, so a structured
 *   `server_error` stays a retryable server error whatever its diagnostic talks about, quoted or not, and a
 *   diagnostic cannot turn one failure into another. The shared classifier decides what a message says: a phrase
 *   a longer diagnostic only quotes reports another failure about the refusal, not the refusal itself.
 *
 * An error's `type` is no machine code — the reader reports only a `code` — so a `type` that is not the refusal
 * leaves the body's words to decide.
 *
 * The message itself never leaves this reader.
 */
export function responseFailure(body: unknown): ResponseFailure | undefined {
	let parsed: unknown = body;
	if (typeof body === "string") {
		try {
			parsed = JSON.parse(body);
		} catch {
			return undefined;
		}
	}
	if (!isRecord(parsed)) return undefined;
	const candidates = bodyErrorCandidates(parsed);
	// A bare `error` string names no code, so an error object beside it is the error the body reports; the string
	// is still what the body says, and it is the message only while that object names no message of its own.
	const error = candidates.find(isRecord) ?? candidates.find(candidate => candidate != null);
	const bareErrorMessage = candidates.find(candidate => typeof candidate === "string");
	const message = isRecord(error)
		? (error.message ?? bareErrorMessage)
		: (bareErrorMessage ?? error ?? parsed.message);
	// Every error the body carries is read for the refusal, not only the one the body reports: a refusal in
	// `response.error` is the body's refusal beside a `response.status_details.error` object, and so is one a
	// gateway relays under `detail`, `upstream` or an OpenRouter envelope's `metadata.raw`.
	const refusalCode = candidates.map(refusalCodeOf).find(found => found !== undefined);
	// The machine code the body names, from the first error that names one: a codeless wrapper leaves the code
	// the error under it carries, and that code is still the body's.
	const namedCode =
		candidates.map(candidate => (isRecord(candidate) ? usableCode(candidate.code) : undefined)).find(Boolean) ??
		usableCode(parsed.code);
	// A retryable server-error code is the provider's verdict on the failure, so its diagnostic describes that
	// failure and names no refusal. Every other code leaves the words to decide: a gateway's HTTP status in
	// `code` (LiteLLM sends `"400"`), `bad_request` and an unknown code hide no refusal, as a numeric code
	// already does not.
	const codeDecides = namedCode !== undefined && namesRetryableServerError(namedCode);
	const refused =
		refusalCode !== undefined ||
		(!codeDecides &&
			[message, ...candidates.map(candidate => (isRecord(candidate) ? candidate.message : candidate))].some(
				value => typeof value === "string" && isCyberPolicyRefusal(value),
			));
	const code = refused ? (refusalCode ?? "cyber_policy") : namedCode;
	const failed = parsed.status === "failed" || (error !== undefined && error !== null);
	return failed || code ? { code } : undefined;
}

/** The machine code of a failed provider response body ({@link responseFailure}), for callers that need only it. */
export function responseErrorCode(body: unknown): string | undefined {
	return responseFailure(body)?.code;
}

/**
 * Whether a response body names OpenAI's `cyber_policy` refusal, for a transport deciding whether to send the
 * request again. The body is read through {@link responseFailure}, so the refusal is judged on the error's own
 * `code` and on the `message` value the body carries, never on the raw JSON text: a JSON message stands between
 * quotation marks, and a classifier reading the whole text takes it for a phrase the body quotes and reads a
 * genuine refusal as an ordinary failure. A body that is no JSON envelope carries no message of its own, so its
 * whole text is what the provider said and the shared classifier reads it as it stands.
 */
export function bodyNamesCyberPolicyRefusal(body: unknown): boolean {
	const code = responseFailure(body)?.code;
	if (code !== undefined) return isCyberPolicyRefusal({ code });
	if (typeof body !== "string") return false;
	try {
		JSON.parse(body);
	} catch {
		return isCyberPolicyRefusal(body);
	}
	return false;
}

/**
 * A failed provider response body's one-line reason and code, for the error a client builds from it: the reason is
 * the error's `message`, or the error itself when it is a string, else the whole text; the code is the shared
 * reader's ({@link responseErrorCode}, so OpenAI's refusal is `cyber_policy` whenever its code or its sentence says
 * so), else a numeric `error.code`, else the error's `type`.
 */
export function responseErrorDetail(text: string): { detail: string; code: string | undefined } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { detail: text, code: undefined };
	}
	const error = isRecord(parsed) ? parsed.error : undefined;
	const envelope = isRecord(error) ? error : undefined;
	const detail = typeof error === "string" ? error : typeof envelope?.message === "string" ? envelope.message : text;
	const code =
		responseErrorCode(parsed) ??
		(typeof envelope?.code === "number" ? String(envelope.code) : undefined) ??
		(typeof envelope?.type === "string" ? envelope.type : undefined);
	return { detail, code };
}
