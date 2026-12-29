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

/** What a caller lets {@link responseFailure} read beyond its default rules. */
export interface ResponseFailureOptions {
	/**
	 * Read the body's own `code` as a refusal when it is exactly `cyber_policy`, case aside, even beside an error
	 * object that names another code. A Responses `response.failed` event carries the refusal there while its
	 * `response.error` reads as a transient outage, and only the handler of that event asks for this: every other
	 * caller keeps the default, where the first error object's code wins and only a refusal SENTENCE outranks it.
	 */
	flatRefusalCode?: boolean;
	/**
	 * Read the body as if it named no refusal: a refusal sentence decides nothing and a refusal token is passed over
	 * in the code selection, so the answer is the code the body would have named without it. The in-band status
	 * reader asks for this to find what the TRANSPORT said behind a refusal, which names a judgement and no status
	 * of its own. It is exclusive of {@link flatRefusalCode}, which it overrides.
	 */
	ignoreRefusals?: boolean;
}

/** A body's own code, when it is a usable string. */
function usableCode(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The errors a body or stream frame carries, in the order they are read: its `error`, then a Responses event's
 * `response.error` and `response.status_details.error`, each unwrapped from at most two more `error` wrappings (an
 * Azure-compatible gate double-wraps `{ error: { error: { code, message } } }`). Bounded, so a deep payload cannot
 * extend the read.
 */
function bodyErrors(parsed: Record<string, unknown>): unknown[] {
	const response = isRecord(parsed.response) ? parsed.response : undefined;
	const statusDetails = isRecord(response?.status_details) ? response.status_details : undefined;
	const errors: unknown[] = [];
	for (const candidate of [parsed.error, response?.error, statusDetails?.error]) {
		if (candidate === undefined || candidate === null) continue;
		let error: unknown = candidate;
		for (let depth = 0; depth < 2 && isRecord(error) && isRecord(error.error); depth++) error = error.error;
		errors.push(error);
	}
	return errors;
}

/**
 * What a provider response body says about a failure, whatever the HTTP status: a reply that failed at HTTP 200
 * (`status: "failed"`, or an `error` object) is one, with or without a code. `body` is the raw response text or
 * its parsed JSON, or a parsed stream frame. Every provider path that turns a response or a frame into an error
 * decides here, so none reads the body its own way (`scripts/error-code-census.ts` finds every site and
 * `test/error-code-census.test.ts` holds each to this reader): the code is the first error object's (`error.code`,
 * also nested, as {@link bodyErrors} reads it), else the body's own (`code`, as a flat frame carries it), and the
 * error carries it on so the shared classifiers (`isCyberPolicyRefusal`, `classify`) see it, `cyber_policy` included.
 * OpenAI can name its refusal by its sentence alone: the error's message is read by the shared message classifier,
 * and a refusal is `cyber_policy` whatever other code the body names. The message itself never leaves this reader.
 * `options` adds nothing to that default: {@link ResponseFailureOptions.flatRefusalCode} is the one caller-chosen
 * rule, and without it this reader answers exactly as it did before the option existed.
 */
export function responseFailure(body: unknown, options: ResponseFailureOptions = {}): ResponseFailure | undefined {
	let parsed: unknown = body;
	if (typeof body === "string") {
		try {
			parsed = JSON.parse(body);
		} catch {
			return undefined;
		}
	}
	if (!isRecord(parsed)) return undefined;
	const errors = bodyErrors(parsed);
	const error = errors[0];
	// A string error (`{ error: "boom", response: { error: { code } } }`) names no code; the first error object after it
	// does. Both messages are read, so a refusal sentence in either still wins over that code.
	const coded = errors.find(isRecord);
	const messages = [isRecord(error) ? error.message : (error ?? parsed.message), coded?.message];
	// The body's own `code`, exactly `cyber_policy`, is a refusal for a caller that asks for it ({@link
	// ResponseFailureOptions.flatRefusalCode}); by default only a refusal sentence names one. The flat code is read
	// only where it is needed, as the base's `??` read it, so no caller sees a member read it never caused.
	const refused =
		options.ignoreRefusals !== true &&
		(messages.some(message => typeof message === "string" && isCyberPolicyRefusal(message)) ||
			(options.flatRefusalCode === true && isCyberPolicyRefusal({ code: usableCode(parsed.code) })));
	// {@link ResponseFailureOptions.ignoreRefusals} passes over a refusal token in the selection as well, so the
	// answer is the code this body would have named without the refusal. Each candidate is read only where it
	// decides the answer, exactly as the base's `refused ? "cyber_policy" : (coded?.code ?? parsed.code)` read
	// them: a recognized refusal reads neither, so a body whose `code` throws still answers.
	const pick = (value: unknown): string | undefined => {
		const candidate = usableCode(value);
		return options.ignoreRefusals === true && candidate !== undefined && isCyberPolicyRefusal({ code: candidate })
			? undefined
			: candidate;
	};
	const code = refused ? "cyber_policy" : (pick(coded?.code) ?? pick(parsed.code));
	const failed = parsed.status === "failed" || error !== undefined;
	return failed || code ? { code } : undefined;
}

/** The machine code of a failed provider response body ({@link responseFailure}), for callers that need only it. */
export function responseErrorCode(body: unknown, options: ResponseFailureOptions = {}): string | undefined {
	return responseFailure(body, options)?.code;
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
