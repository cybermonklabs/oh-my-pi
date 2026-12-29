import { isRecord } from "@oh-my-pi/pi-utils";
import { isCyberPolicyRefusal } from "./flags";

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

/**
 * The errors a body or stream frame carries, in the order a reader prefers them: its `error`, a Responses event's
 * `response.error`, then `response.status_details.error`, each unwrapped from at most two more `error` wrappings
 * (an Azure-compatible gate double-wraps `{ error: { error: { code, message } } }`). Bounded, so a deep payload
 * cannot extend the read. A body carries more than one of them at once, and each is read: a refusal in any of
 * them is the body's refusal, whichever one names the code the body reports.
 */
function bodyErrorCandidates(parsed: Record<string, unknown>): unknown[] {
	const response = isRecord(parsed.response) ? parsed.response : undefined;
	const statusDetails = isRecord(response?.status_details) ? response.status_details : undefined;
	return [parsed.error, response?.error, statusDetails?.error].map(candidate => {
		let error = candidate;
		for (let depth = 0; depth < 2 && isRecord(error) && isRecord(error.error); depth++) error = error.error;
		return error;
	});
}

/** A pair of quotation marks and the words between them. */
const QUOTED_SPAN = /["“”«»`][^"“”«»`]*["“”«»`]/g;
/** OpenAI's refusal code, wherever a message writes it. */
const REFUSAL_CODE_WORD = /cyber_policy/i;

/**
 * Whether a message field says OpenAI's refusal in its own words. A diagnostic that quotes the refusal phrase
 * (`Server error while loading the "flagged for possible cybersecurity risk" check.`) reports another failure
 * about the refusal rather than refusing, so what a message quotes is dropped before the shared classifier reads
 * it. A span that quotes the refusal code itself stands: that code is the provider's, however it is written.
 */
function messageNamesRefusal(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const said = value.replace(QUOTED_SPAN, span => (REFUSAL_CODE_WORD.test(span) ? span : " "));
	return isCyberPolicyRefusal(said);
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
 * OpenAI's refusal is final, so it decides the code over any other the body names. The body names it either way:
 *
 * - with a refusal code or type on any error it carries, in whatever case (`CYBER_POLICY` is that refusal);
 * - with a message that says the refusal in its own words — a bare `error` string included, which names no code
 *   but is still what the body says. A message that quotes the refusal phrase inside a longer diagnostic reports
 *   another failure about the refusal ({@link messageNamesRefusal}), and the code it carries stands.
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
	// `response.error` is the body's refusal beside a `response.status_details.error` object.
	const refusalCode = candidates.map(refusalCodeOf).find(found => found !== undefined);
	const refused =
		refusalCode !== undefined ||
		[message, ...candidates.map(candidate => (isRecord(candidate) ? candidate.message : candidate))].some(
			messageNamesRefusal,
		);
	const code = refused
		? (refusalCode ?? "cyber_policy")
		: ((isRecord(error) ? usableCode(error.code) : undefined) ?? usableCode(parsed.code));
	const failed = parsed.status === "failed" || (error !== undefined && error !== null);
	return failed || code ? { code } : undefined;
}

/** The machine code of a failed provider response body ({@link responseFailure}), for callers that need only it. */
export function responseErrorCode(body: unknown): string | undefined {
	return responseFailure(body)?.code;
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
