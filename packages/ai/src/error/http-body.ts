import { isRecord } from "@oh-my-pi/pi-utils";
import {
	isCyberPolicyRefusal,
	namesCyberPolicyCodeInText,
	namesRetryableServerError,
	retryableServerCodeInText,
	withOutcomeUnknownNote,
} from "./flags";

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
 * The keys under which a failed body repeats content instead of saying what failed: a Responses frame's partial
 * `output` (its text, its tool calls' `arguments`), a Chat Completions chunk's `choices` and `delta`, and a
 * gateway's copy of the request (`request`, `input`, `messages`, `prompt`, `instructions`, `tools`). That content
 * is what a model wrote or a user sent, which may quote a refusal code or its words, so the reader reads neither
 * there.
 */
const CONTENT_KEYS: Record<string, true> = {
	output: true,
	arguments: true,
	choices: true,
	delta: true,
	request: true,
	input: true,
	messages: true,
	prompt: true,
	instructions: true,
	tools: true,
};

/** How many times in all the reader decodes a relay's `metadata.raw`, a body encoded once included. */
const MAX_RELAY_DECODES = 4;

/** Text that opens as JSON that can hold another encoding: an object, an array or a string. */
const OPENS_AS_ENCODED_JSON = /^\s*[[{"]/;

/**
 * What an OpenRouter envelope relays in `metadata.raw` as JSON, as {@link relayedRaw} reads it: none of these for a
 * JSON scalar (`null`, `42`), which says nothing.
 */
interface RelayedRaw {
	/** The provider's body: an object or an array. */
	body?: object;
	/** The provider's text, when the JSON is a string: read decoded, as any other string of the body. */
	text?: string;
	/** The relay was still encoded after {@link MAX_RELAY_DECODES} decodings, so it was not read to its end. */
	unread?: true;
}

/**
 * What an OpenRouter envelope relays as JSON text in `metadata.raw`, decoded: the provider's body, an object or an
 * array alike, or the decoded text of a JSON string (`code\u003dcyber_policy` reads `code=cyber_policy`). A JSON
 * string that opens as JSON again (a body encoded more than once) is decoded again; the reader decodes `raw` at
 * most {@link MAX_RELAY_DECODES} times in all, and a relay still encoded after that is unread, never parsed
 * further. `undefined` means `raw` is no JSON: its text is then what the gateway said, read as any other string of
 * the body. A `raw` that is already an object is walked as any other value.
 */
function relayedRaw(error: Record<string, unknown>): RelayedRaw | undefined {
	const raw = isRecord(error.metadata) ? error.metadata.raw : undefined;
	if (typeof raw !== "string") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	for (let decodes = 1; typeof parsed === "string"; decodes++) {
		const text: string = parsed;
		if (!OPENS_AS_ENCODED_JSON.test(text)) return { text };
		if (decodes >= MAX_RELAY_DECODES) return { unread: true };
		try {
			parsed = JSON.parse(text);
		} catch {
			return { text };
		}
	}
	return parsed !== null && typeof parsed === "object" ? { body: parsed } : {};
}

/** A relay's `metadata` without its `raw`, which {@link relayedRaw} reads decoded. */
function withoutRaw(metadata: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== "raw"));
}

/**
 * Whether a body or a Responses event reports that the reply completed. The root `status` decides when the body
 * has one; a Responses event, which has none, reports completion by its `response.status`. An `error` or
 * `response.failed` event fails whatever its `response` says, since that may be a snapshot taken before the
 * failure.
 */
function reportsCompletion(parsed: Record<string, unknown>): boolean {
	if (parsed.type === "error" || parsed.type === "response.failed") return false;
	if (parsed.status !== undefined) return parsed.status === "completed";
	return isRecord(parsed.response) && parsed.response.status === "completed";
}

/** Whether an error position holds an error: a `null`, a `false`, a `0` or an empty string there says none. */
function holdsError(value: unknown): boolean {
	return typeof value === "string" ? value.trim() !== "" : Boolean(value);
}

/**
 * The failures a reply that reports completion still lists in its envelope: its `errors`, and a Responses
 * event's `response.errors`. Its content (the output, its items, the metadata) is never among them.
 */
function completionFailures(root: Record<string, unknown>): unknown[] {
	const response = isRecord(root.response) ? root.response : undefined;
	return [root.errors, response?.errors].filter(value => value !== undefined);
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
	/** The first retryable server-error code a string names in a code position of its own words. */
	serverCodeInText: string | undefined;
	/**
	 * What the body says: every string of it, whatever its key, at any depth, and each relayed JSON string, but the
	 * content it repeats ({@link CONTENT_KEYS}).
	 */
	messages: string[];
	/** Whether the body nests deeper than {@link MAX_BODY_DEPTH}, so part of it was not read. */
	unread: boolean;
}

/**
 * The body walked once to {@link MAX_BODY_DEPTH}: the root, every value of every object whatever its key
 * (`errors`, an `error` array, `innererror`, a root `upstream`), every element of every array, and each provider
 * body an OpenRouter envelope relays in `metadata.raw`, a JSON array, an object or a string, read decoded in place
 * of its encoded text. Content the body only repeats ({@link CONTENT_KEYS}: a partial output, a request's copy)
 * is not walked. It reads a refusal or server-error code in the `code` and `type` fields of every object, a
 * refusal or server-error code in a code position of every string (`code=cyber_policy`, `code=server_error`),
 * and keeps every string as a message, for the words. A walk the bound stops is reported unread, never as read
 * in full.
 */
function bodyFacts(root: unknown): BodyFacts {
	const facts: BodyFacts = {
		refusalCode: undefined,
		codeInText: false,
		serverCode: undefined,
		serverCodeInText: undefined,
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
			// Every string is what the provider said, under whatever key it stands: a code in a code position names
			// that code, and the words are read by the shared classifier.
			if (!facts.codeInText && namesCyberPolicyCodeInText(value)) facts.codeInText = true;
			facts.serverCodeInText ??= retryableServerCodeInText(value);
			facts.messages.push(value);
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
			: Object.entries(value).filter(([childKey]) => !Object.hasOwn(CONTENT_KEYS, childKey));
		if (isRecord(value)) {
			facts.refusalCode ??= refusalCodeOf(value);
			const code = usableCode(value.code);
			if (facts.serverCode === undefined && code !== undefined && namesRetryableServerError(code)) {
				facts.serverCode = code;
			}
			const relayed = relayedRaw(value);
			if (relayed !== undefined) {
				// A relay that is JSON is read decoded and nowhere else: its encoded text in `raw` is no string of the
				// failure, so a code that a request copy inside it names, or a relay past the decode bound, decides
				// nothing.
				for (const child of children) {
					if (child[0] === "metadata" && isRecord(child[1])) child[1] = withoutRaw(child[1]);
				}
			}
			if (relayed?.body !== undefined) children.push([undefined, relayed.body]);
			if (relayed?.text !== undefined) children.push([undefined, relayed.text]);
			if (relayed?.unread) facts.unread = true;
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
	const error = errors.find(isRecord) ?? errors.find(holdsError);
	// A reply that reports completion and carries no error is no failure by its own content: the codes and words
	// of a search result's metadata or an MCP call item describe that content, not the reply. Only the failures
	// its envelope still lists are read.
	const completed = reportsCompletion(root) && error === undefined;
	const facts = bodyFacts(completed ? completionFailures(root) : parsed);
	// 1. A refusal code anywhere: a `code` or `type` field on any object, or the code in any string's text.
	const refusalCode = facts.refusalCode ?? (facts.codeInText ? "cyber_policy" : undefined);
	// 2. A retryable server-error code anywhere, the provider's verdict on the failure: a wrapper's own code
	// (`upstream_error`, a gateway's status) beside it is no verdict and leaves it standing. A `code` field's code
	// is reported before one a string names.
	const serverCode = facts.serverCode ?? facts.serverCodeInText;
	// 3. The words, where neither names the failure.
	const refused =
		refusalCode !== undefined ||
		(serverCode === undefined && facts.messages.some(message => isCyberPolicyRefusal(message)));
	// The code the body reports where no verdict stands: the first an error names, wrappers first, else the root's.
	// A completion names none: its content's codes describe that content.
	const firstCode =
		errors.map(candidate => (isRecord(candidate) ? usableCode(candidate.code) : undefined)).find(Boolean) ??
		usableCode(root.code);
	const namedCode = completed ? undefined : firstCode;
	const code = refused ? (refusalCode ?? "cyber_policy") : (serverCode ?? namedCode);
	const failed = root.status === "failed" || error !== undefined;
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
 * A reply that reports completion (its root `status: "completed"`, or a Responses event's `response.status` where
 * the root has no `status`, in a frame that is no `error` or `response.failed` event) and carries no error (a
 * `null`, `false`, `0` or empty `error` is none) is no failure by its own content, whatever codes or words that
 * content holds: only the failures its envelope lists in `errors` are read. Otherwise one order decides, over the
 * whole body ({@link bodyFacts}): every object, array and string at any depth, whatever its key, but the content
 * the body only repeats ({@link CONTENT_KEYS}), and each body relayed in `metadata.raw`, read decoded and never as
 * its encoded text ({@link relayedRaw}):
 *
 * 1. a refusal code anywhere is the refusal: a `code` or `type` field (`CYBER_POLICY` is that refusal), or the
 *    exact code in a code position of any string (`code=cyber_policy`, not `cyber_policy-v2`). The provider
 *    named it;
 * 2. otherwise a retryable server-error code anywhere ({@link namesRetryableServerError}) is that server error,
 *    in a `code` field or in a code position of any string's own words (`code=server_error`), whatever a
 *    diagnostic says, and whatever other code a wrapper puts beside it;
 * 3. otherwise the words decide: any string that says the refusal in its own words is the refusal. A gateway's
 *    HTTP status in `code` (a string or a number), `bad_request`, `upstream_error` and an unknown code hide
 *    nothing. The shared classifier decides what a string says: a phrase a longer diagnostic only quotes reports
 *    another failure about the refusal, not the refusal itself.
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

/** What stands in a failure's text for a part of the body the reader did not read. */
const UNREAD_PART = "[unread]";

/**
 * The body as this reader reads it, for the text of an error built from it: every object, array and string to
 * {@link MAX_BODY_DEPTH}, without the content the body only repeats ({@link CONTENT_KEYS}), with each relay in
 * `metadata.raw` decoded in place of its encoded text ({@link relayedRaw}), and with a relay past the decode bound
 * or a level past the depth bound left out. `changed` says whether any of that changed the body.
 */
function readableBody(root: unknown): { value: unknown; changed: boolean } {
	let changed = false;
	const seen = new Set<object>();
	const copy = (value: unknown, depth: number): unknown => {
		if (value === null || typeof value !== "object") return value;
		if (depth > MAX_BODY_DEPTH || seen.has(value)) {
			changed = true;
			return UNREAD_PART;
		}
		seen.add(value);
		if (Array.isArray(value)) return value.map(item => copy(item, depth + 1));
		const record = value as Record<string, unknown>;
		const relayed = relayedRaw(record);
		const out: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(record)) {
			if (Object.hasOwn(CONTENT_KEYS, key)) {
				changed = true;
			} else if (key === "metadata" && relayed !== undefined && isRecord(child)) {
				changed = true;
				const metadata = copy(withoutRaw(child), depth + 1);
				// Past the depth bound the copy is the unread mark itself, which stands for the relay too. Otherwise the
				// relay decoded, its text, or the mark of a relay past the decode bound; a JSON scalar says nothing and
				// stands as it is.
				if (isRecord(metadata)) {
					if (relayed.body !== undefined) metadata.raw = copy(relayed.body, depth + 1);
					else metadata.raw = relayed.text ?? (relayed.unread ? UNREAD_PART : child.raw);
				}
				out[key] = metadata;
			} else {
				out[key] = copy(child, depth + 1);
			}
		}
		return out;
	};
	const value = copy(root, 0);
	return { value, changed };
}

/**
 * A failed response body's text for the error a client builds from it: the body itself when this reader reads all
 * of it as it stands, else the JSON of the part it reads ({@link readableBody}), so the content a body only repeats
 * (a request copy, a partial output) and a relay's encoded text never reach an error's message, where a classifier
 * would read them. A body that is no JSON is what the gateway said, kept as it stands.
 */
export function failureBodyText(text: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return text;
	}
	if (parsed === null || typeof parsed !== "object") return text;
	const { value, changed } = readableBody(parsed);
	return changed ? JSON.stringify(value) : text;
}

/**
 * A parsed failure frame's text for an error's message: the JSON of the part this reader reads
 * ({@link readableBody}).
 */
export function failureEventText(event: object): string {
	return JSON.stringify(readableBody(event).value);
}

/**
 * `detail`, with the note that no layer sends the request again ({@link withOutcomeUnknownNote}) when the body's
 * refusal is unknown ({@link bodyRefusalVerdict}): the transports hold that body, and the note tells the user, who
 * decides.
 */
export function noteUnknownOutcome(detail: string, body: unknown): string {
	return bodyRefusalVerdict(body) === "unknown" ? withOutcomeUnknownNote(detail) : detail;
}

/**
 * A failed provider response body's one-line reason and code, for the error a client builds from it: the reason is
 * the error's `message`, or the error itself when it is a string, else the body's text as this reader reads it
 * ({@link failureBodyText}), with the note of an unknown outcome ({@link noteUnknownOutcome}); the code is the shared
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
	const detail =
		typeof error === "string"
			? error
			: typeof envelope?.message === "string"
				? envelope.message
				: failureBodyText(text);
	const code =
		responseErrorCode(parsed) ??
		(typeof envelope?.code === "number" ? String(envelope.code) : undefined) ??
		(typeof envelope?.type === "string" ? envelope.type : undefined);
	return { detail: noteUnknownOutcome(detail, parsed), code };
}
