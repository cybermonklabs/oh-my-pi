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
 * The error object a body or stream frame carries: its `error`, else a Responses event's `response.error` (or
 * `response.status_details.error`), each unwrapped from at most two more `error` wrappings (an Azure-compatible gate
 * double-wraps `{ error: { error: { code, message } } }`). Bounded, so a deep payload cannot extend the read.
 *
 * An `error` that is not an object is a bare message, so it names no code and does not hide a nested error object:
 * the first candidate that is an object is the error, and a non-object stands only when no candidate is one.
 */
function bodyError(parsed: Record<string, unknown>): unknown {
	const response = isRecord(parsed.response) ? parsed.response : undefined;
	const statusDetails = isRecord(response?.status_details) ? response.status_details : undefined;
	const candidates = [parsed.error, response?.error, statusDetails?.error];
	let error: unknown = candidates.find(isRecord) ?? candidates.find(candidate => candidate != null);
	for (let depth = 0; depth < 2 && isRecord(error) && isRecord(error.error); depth++) error = error.error;
	return error;
}

/**
 * What a provider response body says about a failure, whatever the HTTP status: a reply that failed at HTTP 200
 * (`status: "failed"`, or an `error` object) is one, with or without a code. `body` is the raw response text or
 * its parsed JSON, or a parsed stream frame. Every provider path that turns a response or a frame into an error
 * decides here, so none reads the body its own way (`scripts/error-code-census.ts` finds every site and
 * `test/error-code-census.test.ts` holds each to this reader): the code is the error's (`error.code`, also nested
 * as {@link bodyError} reads it), else the body's own (`code`, as a flat frame carries it), and the error carries
 * it on so the shared classifiers (`isCyberPolicyRefusal`, `classify`) see it, `cyber_policy` included. OpenAI can
 * name its refusal by its sentence alone: a message the body carries is read by the shared message classifier, and
 * a refusal is `cyber_policy` whatever other code the body names — a bare `error` string included, which names no
 * code but is still what the body says. The message itself never leaves this reader.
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
	const error = bodyError(parsed);
	// A bare `error` string names no code, so {@link bodyError} prefers an object beside it; the string is still
	// what the body says. It is the message only while the error object names none of its own, and a refusal
	// sentence in it decides the code even when the object carries its own code and message.
	const bareErrorMessage = typeof parsed.error === "string" ? parsed.error : undefined;
	const message = isRecord(error)
		? (error.message ?? bareErrorMessage)
		: (bareErrorMessage ?? error ?? parsed.message);
	const refused = [message, bareErrorMessage].some(value => typeof value === "string" && isCyberPolicyRefusal(value));
	const code = refused
		? "cyber_policy"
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
