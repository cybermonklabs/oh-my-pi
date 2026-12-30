import { isRecord } from "@oh-my-pi/pi-utils";
import { isCyberPolicyRefusal, namesCyberPolicyCodeInText, namesRetryableServerError } from "./flags";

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
	/**
	 * Set when the body nests deeper than the reader follows it ({@link MAX_BODY_DEPTH}) and the part it read names
	 * no refusal code. What the rest says is unknown, so no caller may take the body for no refusal.
	 */
	unread?: true;
}

/** A body's own code, when it is a usable string. */
function usableCode(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * How many levels of objects and arrays the reader follows. It walks every object, array and relayed body of the
 * body down to this depth, however many there are; a body that nests deeper is unread past it, and the reader
 * says so ({@link ResponseFailure.unread}) instead of reporting no refusal.
 */
const MAX_BODY_DEPTH = 32;

/** The keys under which a gateway nests the error it relays, read after the error that carries them. */
const NESTED_ERROR_KEYS = ["error", "detail", "upstream"] as const;

/**
 * The keys whose string values say what failed, at any depth: the reader reads the refusal in words only there
 * (and in a relayed body that is no JSON, {@link relayedRaw}), since any other string may echo content the
 * request sent.
 */
const MESSAGE_KEYS: Record<string, true> = { message: true, error: true, detail: true, errors: true };

/** What an OpenRouter envelope relays in `metadata.raw`, as {@link relayedRaw} reads it. */
interface RelayedRaw {
	/** The provider's body, when the text is JSON: an object or an array. */
	body?: object;
	/** The provider's own text, when the text is no JSON container: it is read as a message. */
	text?: string;
}

/**
 * What an OpenRouter envelope relays as text in `metadata.raw`: the provider's body when the text is JSON, an
 * object or an array alike, else the provider's own words, read as a message. A `raw` that is already an object
 * is walked as any other value of the body.
 */
function relayedRaw(error: Record<string, unknown>): RelayedRaw | undefined {
	const raw = isRecord(error.metadata) ? error.metadata.raw : undefined;
	if (typeof raw !== "string") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// A relayed body that is no JSON is what the provider said, as a top-level body that is no JSON is.
		return { text: raw };
	}
	if (typeof parsed === "string") return { text: parsed };
	return parsed !== null && typeof parsed === "object" ? { body: parsed } : undefined;
}

/** Whether a body or a Responses event reports that the reply completed. */
function reportsCompletion(parsed: Record<string, unknown>): boolean {
	return parsed.status === "completed" || (isRecord(parsed.response) && parsed.response.status === "completed");
}

/**
 * The errors a body or stream frame reports, in the order a reader prefers them: its `error` and `detail`, a
 * Responses event's `response.error` and `response.detail`, then `response.status_details.error`, each followed
 * by the errors it nests under `error`, `detail` or `upstream` and by the JSON object an OpenRouter envelope
 * relays in `metadata.raw`. These say whether the body is a failure and which code it reports where no verdict
 * stands ({@link responseFailure}); the verdict itself reads the whole body ({@link bodyFacts}).
 *
 * A `detail` is an error only as an object, and only beside a body that does not report completion: a completed
 * reply that carries a `detail` field is no failure.
 */
function bodyErrors(parsed: Record<string, unknown>): unknown[] {
	const response = isRecord(parsed.response) ? parsed.response : undefined;
	const statusDetails = isRecord(response?.status_details) ? response.status_details : undefined;
	const completed = reportsCompletion(parsed);
	const detail = (value: unknown) => (!completed && isRecord(value) ? value : undefined);
	const queue = [parsed.error, detail(parsed.detail), response?.error, detail(response?.detail), statusDetails?.error];
	// Each position's level from the body's root, so this walk stops where the whole-body walk does.
	const depths = [1, 1, 2, 2, 3];
	const errors: unknown[] = [];
	const seen = new Set<object>([parsed]);
	// An index walk, not `shift`, so each error costs one step however many the body carries.
	for (let index = 0; index < queue.length; index++) {
		const value = queue[index];
		if (value === undefined) continue;
		errors.push(value);
		if (!isRecord(value) || seen.has(value) || depths[index]! >= MAX_BODY_DEPTH) continue;
		seen.add(value);
		const nested: unknown[] = NESTED_ERROR_KEYS.map(key => value[key]).filter(child => child !== undefined);
		const relayed = relayedRaw(value)?.body;
		if (isRecord(relayed)) nested.push(relayed);
		for (const child of nested) {
			queue.push(child);
			depths.push(depths[index]! + 1);
		}
	}
	return errors;
}

/**
 * A refusal code an object names in a `code` or `type` field, as the provider spells it. The shared classifier
 * decides, so `CYBER_POLICY` is the same refusal as `cyber_policy`, and every reader of the code compares it the
 * same way.
 */
function refusalCodeOf(candidate: Record<string, unknown>): string | undefined {
	return [candidate.code, candidate.type]
		.map(usableCode)
		.find(value => value !== undefined && isCyberPolicyRefusal({ code: value }));
}

/** What the whole body says about a refusal, as {@link bodyFacts} reads it. */
interface BodyFacts {
	/** The first refusal code a `code` or `type` field names, on any object. */
	refusalCode: string | undefined;
	/** Whether any string of the body names the refusal code in a code position (`code=cyber_policy`). */
	codeInText: boolean;
	/** The first retryable server-error code a `code` field names, on any object. */
	serverCode: string | undefined;
	/**
	 * What the body says: every string under a `message`, `error`, `detail` or `errors` key, at any depth, and the
	 * text of each relayed body that is no JSON.
	 */
	messages: string[];
	/** Whether the body nests deeper than {@link MAX_BODY_DEPTH}, so part of it was not read. */
	unread: boolean;
}

/**
 * The body walked once to {@link MAX_BODY_DEPTH}: the root, every value of every object whatever its key
 * (`errors`, an `error` array, `innererror`, a root `upstream`), every element of every array, and each provider
 * body an OpenRouter envelope relays in `metadata.raw`, a JSON array as well as an object. It reads a refusal or
 * server-error code in the `code` and `type` fields of every object, the refusal code in a code position of every
 * string (`code=cyber_policy`), and keeps as messages, for the words, the strings under the message keys
 * ({@link MESSAGE_KEYS}) and the text of a relayed body that is no JSON. A walk the bound stops is reported
 * unread, never as read in full.
 */
function bodyFacts(root: unknown): BodyFacts {
	const facts: BodyFacts = {
		refusalCode: undefined,
		codeInText: false,
		serverCode: undefined,
		messages: [],
		unread: false,
	};
	const queue: unknown[] = [root];
	const keys: (string | undefined)[] = [undefined];
	const depths = [0];
	const seen = new Set<object>();
	for (let index = 0; index < queue.length; index++) {
		const value = queue[index];
		const key = keys[index];
		if (typeof value === "string") {
			// The refusal code in a code position is the provider naming it, under whatever key it stands.
			if (!facts.codeInText && namesCyberPolicyCodeInText(value)) facts.codeInText = true;
			if (key !== undefined && Object.hasOwn(MESSAGE_KEYS, key)) facts.messages.push(value);
			continue;
		}
		if (value === null || typeof value !== "object" || seen.has(value)) continue;
		if (depths[index]! > MAX_BODY_DEPTH) {
			facts.unread = true;
			continue;
		}
		seen.add(value);
		const children: [string | undefined, unknown][] = Array.isArray(value)
			? value.map((item): [string | undefined, unknown] => [key, item])
			: Object.entries(value);
		if (isRecord(value)) {
			facts.refusalCode ??= refusalCodeOf(value);
			const code = usableCode(value.code);
			if (facts.serverCode === undefined && code !== undefined && namesRetryableServerError(code)) {
				facts.serverCode = code;
			}
			const relayed = relayedRaw(value);
			if (relayed?.body !== undefined) children.push([undefined, relayed.body]);
			if (relayed?.text !== undefined) facts.messages.push(relayed.text);
		}
		for (const [childKey, child] of children) {
			queue.push(child);
			keys.push(childKey);
			depths.push(depths[index]! + 1);
		}
	}
	return facts;
}

/** A body's reading: the failure it reports, and whether the walk stopped at its depth bound first. */
interface BodyReading {
	failure: ResponseFailure | undefined;
	/** The walk stopped at {@link MAX_BODY_DEPTH} before it found a refusal code. */
	unread: boolean;
}

/** {@link responseFailure}'s reading of a body that parses to a JSON object or array, else `undefined`. */
function readBody(body: unknown): BodyReading | undefined {
	let parsed: unknown = body;
	if (typeof body === "string") {
		try {
			parsed = JSON.parse(body);
		} catch {
			return undefined;
		}
	}
	if (!isRecord(parsed) && !Array.isArray(parsed)) return undefined;
	const root: Record<string, unknown> = isRecord(parsed) ? parsed : {};
	const errors = bodyErrors(root);
	// A bare `error` string names no code, so an error object beside it is the error the body reports.
	const error = errors.find(isRecord) ?? errors.find(candidate => candidate != null);
	// A reply that reports completion and carries no error is no failure: the codes and words of its own content
	// (a search result's metadata, an MCP call item's error) describe that content, not the reply.
	if (reportsCompletion(root) && error == null) return { failure: undefined, unread: false };
	const facts = bodyFacts(parsed);
	// 1. A refusal code anywhere: a `code` or `type` field on any object, or the code in any string's text.
	const refusalCode = facts.refusalCode ?? (facts.codeInText ? "cyber_policy" : undefined);
	// 2. A retryable server-error code anywhere, the provider's verdict on the failure: a wrapper's own code
	// (`upstream_error`, a gateway's status) beside it is no verdict and leaves it standing.
	const serverCode = facts.serverCode;
	// 3. The words, where neither names the failure.
	const refused =
		refusalCode !== undefined ||
		(serverCode === undefined && facts.messages.some(message => isCyberPolicyRefusal(message)));
	// The code the body reports where no verdict stands: the first an error names, wrappers first, else the root's.
	const namedCode =
		errors.map(candidate => (isRecord(candidate) ? usableCode(candidate.code) : undefined)).find(Boolean) ??
		usableCode(root.code);
	const code = refused ? (refusalCode ?? "cyber_policy") : (serverCode ?? namedCode);
	const failed = root.status === "failed" || (error !== undefined && error !== null);
	// A refusal code in the part read decides; past the depth bound anything else is unknown.
	const unread = facts.unread && refusalCode === undefined;
	if (!failed && !code) return { failure: undefined, unread };
	return { failure: unread ? { code, unread: true } : { code }, unread };
}

/**
 * What a provider response body says about a failure, whatever the HTTP status: a reply that failed at HTTP 200
 * (`status: "failed"`, or an `error` object) is one, with or without a code. `body` is the raw response text or
 * its parsed JSON, or a parsed stream frame. Every provider path that turns a response or a frame into an error
 * decides here, so none reads the body its own way (`scripts/error-code-census.ts` finds every site and
 * `test/error-code-census.test.ts` holds each to this reader), and the error carries the code on so the shared
 * classifiers (`isCyberPolicyRefusal`, `classify`) see it, `cyber_policy` included. A code the body names is handed
 * on as the body spells it, so every reader compares it as the shared classifier does, without case.
 *
 * A reply that reports completion (`status: "completed"`, or a Responses event's `response.status`) and carries
 * no error is no failure, whatever codes or words its own content holds. Otherwise one order decides, over the
 * whole body ({@link bodyFacts}): every object and array at any depth, whatever its key, and each body relayed in
 * `metadata.raw`:
 *
 * 1. a refusal code anywhere is the refusal: a `code` or `type` field (`CYBER_POLICY` is that refusal), or the
 *    code in a code position of any string (`code=cyber_policy`). The provider named it;
 * 2. otherwise a retryable server-error code anywhere ({@link namesRetryableServerError}) is that server error,
 *    whatever a diagnostic says, and whatever other code a wrapper puts beside it;
 * 3. otherwise the words decide: a message (a string under a `message`, `error`, `detail` or `errors` key, a
 *    bare `error` string included, or a relayed body that is no JSON) that says the refusal in its own words is
 *    the refusal. A gateway's HTTP status in `code` (a string or a number), `bad_request`, `upstream_error` and
 *    an unknown code hide nothing. The shared classifier decides what a message says: a phrase a longer
 *    diagnostic only quotes reports another failure about the refusal, not the refusal itself.
 *
 * Where none of these names the failure, the code is the first an error names ({@link bodyErrors}), wrappers
 * first, else the root's. An error's `type` is no machine code, so a `type` that is not the refusal leaves the
 * words to decide. A body that nests deeper than the reader follows and names no refusal code in the part read is
 * reported unread ({@link ResponseFailure.unread}).
 *
 * The message itself never leaves this reader.
 */
export function responseFailure(body: unknown): ResponseFailure | undefined {
	return readBody(body)?.failure;
}

/** The machine code of a failed provider response body ({@link responseFailure}), for callers that need only it. */
export function responseErrorCode(body: unknown): string | undefined {
	return responseFailure(body)?.code;
}

/**
 * What a response body says about OpenAI's `cyber_policy` refusal: `refusal`, `none`, or `unknown` for a body
 * that nests deeper than the reader follows and names no refusal code in the part it read. The body is read
 * through {@link responseFailure}, so the refusal is judged on the codes and the messages the body carries, never
 * on the raw JSON text: a JSON message stands between quotation marks, and a classifier reading the whole text
 * takes it for a phrase the body quotes and reads a genuine refusal as an ordinary failure. A body that is no JSON
 * carries no message of its own, so its whole text is what the provider said and the shared classifier reads it
 * as it stands.
 */
export function bodyRefusalVerdict(body: unknown): "refusal" | "unknown" | "none" {
	const reading = readBody(body);
	const code = reading?.failure?.code;
	if (code !== undefined && isCyberPolicyRefusal({ code })) return "refusal";
	if (reading?.unread) return "unknown";
	if (reading !== undefined || typeof body !== "string") return "none";
	try {
		JSON.parse(body);
	} catch {
		return isCyberPolicyRefusal(body) ? "refusal" : "none";
	}
	return "none";
}

/**
 * Whether a transport must not send a request again for this response body: the body names OpenAI's
 * `cyber_policy` refusal, or the reader could not read it to its end ({@link bodyRefusalVerdict} `unknown`). Every
 * copy of a refusal sent again adds one to the organization's record, so a body whose refusal is unknown is not
 * sent again either.
 */
export function bodyNamesCyberPolicyRefusal(body: unknown): boolean {
	return bodyRefusalVerdict(body) !== "none";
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
