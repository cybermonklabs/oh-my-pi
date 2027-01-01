import { promisify } from "node:util";
import * as zlib from "node:zlib";
import type { AssistantMessage, ProviderRequestCapture, WireRequestObserver } from "@oh-my-pi/pi-ai";
import rules from "./request-capture-patterns.json";
import {
	isRequestCaptureSessionId,
	parseRequestCaptureDestination,
	RequestCaptureObjects,
} from "./request-capture-objects";
import type { SessionStoreMask } from "../secrets/session-store-mask";
import type { SessionManager } from "./session-manager";

const MAX_SCREEN_BYTES = 64 * 1024 * 1024;
const gunzip = promisify(zlib.gunzip);
const unzstd = promisify(zlib.zstdDecompress);
const decoder = new TextDecoder("utf-8", { fatal: true });
const HEADER_ALLOWLIST = [
	"anthropic-beta",
	"anthropic-version",
	"content-encoding",
	"content-type",
	"openai-beta",
	"openai-version",
	"x-goog-api-version",
];
const secretPatterns = rules.patterns.map(([kind, source, flags]) => ({
	kind: kind!,
	pattern: new RegExp(source!, flags),
}));
const secretKey = new RegExp(rules.secretKey, "i");
const safeReference = new RegExp(rules.safeReference);
const folds: Record<string, string> = { ſ: "s", K: "k", İ: "i", ı: "i" };
const escapes: Record<string, string> = { t: "\t", n: "\n", r: "\r", f: "\f", b: "\b" };
const stores = new WeakMap<SessionManager, { key: string; store: RequestCaptureObjects }>();
const screens = new WeakMap<SessionManager, { sessionId: string; done: Promise<void> }>();
export const pendingRequestCaptures = new WeakMap<AssistantMessage, ProviderRequestCaptureTurn>();

type WireRequest = Parameters<WireRequestObserver>;
type Screen = { metadata: CaptureMetadata; bytes: Uint8Array } | { reason: string };
interface CaptureMetadata {
	version: number;
	provider: string;
	api: string;
	model: string;
	transport: "http" | "websocket";
	target: string;
	headers: Record<string, string>;
}

/** The longest the screen of a request body holds the event loop before it gives other work a turn. */
const SCREEN_SLICE_MS = 25;
/** A string of a parsed body this long gets turns between its patterns too, as the whole body does. */
const LONG_STRING_CHARS = 1 << 16;

/**
 * When the screen of one request last gave the event loop a turn. Its steps share it, so the work between two of them
 * (the mask test, the parse) counts against the same slice.
 */
interface ScreenTurns {
	sliceStart: number;
}

/** A clock for the screen of one request, started now. */
function screenTurns(): ScreenTurns {
	return { sliceStart: performance.now() };
}

/** Identify a credential without returning or storing the match itself. */
export function requestCaptureSecretKind(text: string, credentials: readonly string[] = []): string | undefined {
	return runToEnd(secretKindSteps(text, credentials));
}

/**
 * {@link requestCaptureSecretKind}, with turns for the event loop between two patterns and between two escape depths.
 * Each pattern still reads the whole text.
 */
export function requestCaptureSecretKindAsync(
	text: string,
	credentials: readonly string[] = [],
	turns: ScreenTurns = screenTurns(),
): Promise<string | undefined> {
	return runInTurns(secretKindSteps(text, credentials), turns);
}

/** Runs `steps` to their end at once. */
function runToEnd<T>(steps: Generator<void, T>): T {
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

/** Runs `steps`, and at a step gives the event loop a turn once {@link SCREEN_SLICE_MS} have passed since the last. */
async function runInTurns<T>(steps: Generator<void, T>, turns: ScreenTurns): Promise<T> {
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
		if (performance.now() - turns.sliceStart < SCREEN_SLICE_MS) continue;
		// An immediate, not `Bun.sleep(0)`: measured, back-to-back zero timers ran two slices without an immediate between.
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
		turns.sliceStart = performance.now();
	}
}

/** The checks of {@link requestCaptureSecretKind} in their order. Each `yield` is a point where the screen may pause. */
function* secretKindSteps(text: string, credentials: readonly string[]): Generator<void, string | undefined> {
	for (let depth = 0; depth <= rules.maxEscapeDepth; depth++) {
		const folded = text.replace(/[ſKİı]/g, character => folds[character]!);
		for (const { kind, pattern } of secretPatterns) {
			yield;
			if (pattern.test(folded)) return kind;
		}
		if (credentials.some(value => value && text.includes(value))) return "request-credential";
		const next = text.replace(
			/\\(?:u([\da-fA-F]{4})|x([\da-fA-F]{2})|(["\\/])|([tnrfb]))|(?:%[\da-fA-F]{2})+/g,
			(
				match: string,
				unicode: string | undefined,
				hex: string | undefined,
				punctuation: string | undefined,
				control: string | undefined,
			) => {
				if (unicode || hex) return String.fromCharCode(Number.parseInt(unicode ?? hex!, 16));
				if (punctuation) return punctuation;
				if (control) return escapes[control]!;
				try {
					return decodeURIComponent(match);
				} catch {
					return match.replace(/%([\da-fA-F]{2})/g, (_, byte: string) =>
						String.fromCharCode(Number.parseInt(byte, 16)),
					);
				}
			},
		);
		if (next === text) return undefined;
		text = next;
		yield;
	}
	return "nested-string-escape";
}

/**
 * Why a parsed request body is not stored: a credential, a value `masked` says the session store masks, or an opaque
 * attachment the screen cannot read.
 */
export function decodedCaptureRefusal(
	value: unknown,
	credentials: readonly string[],
	masked?: (value: string) => boolean,
): string | undefined {
	return runToEnd(captureRefusalSteps(value, credentials, masked));
}

/** {@link decodedCaptureRefusal}, with turns for the event loop between two values, and in a long string as in a body. */
export function decodedCaptureRefusalAsync(
	value: unknown,
	credentials: readonly string[],
	masked?: (value: string) => boolean,
	turns: ScreenTurns = screenTurns(),
): Promise<string | undefined> {
	return runInTurns(captureRefusalSteps(value, credentials, masked), turns);
}

/** The checks of {@link decodedCaptureRefusal} in their order. Each `yield` is a point where the screen may pause. */
function* captureRefusalSteps(
	value: unknown,
	credentials: readonly string[],
	masked?: (value: string) => boolean,
): Generator<void, string | undefined> {
	const pending = [value];
	let opaque = false;
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item === "string") {
			const kind =
				item.length < LONG_STRING_CHARS
					? requestCaptureSecretKind(item, credentials)
					: yield* secretKindSteps(item, credentials);
			if (kind) return `secret:${kind}`;
			if (masked?.(item)) return "secret:session-store-mask";
			if (/^data:(?!text\/)[^,]*;base64,/i.test(item)) opaque = true;
		} else if (item && typeof item === "object") {
			const block = item as Record<string, unknown>;
			const type = typeof block.type === "string" ? block.type : "";
			if (
				/^(?:input_|output_)?(?:image(?:_url)?|audio(?:_url)?|video(?:_url)?|file|document)$/.test(type) ||
				type === "base64" ||
				typeof block.inlineData === "object" ||
				typeof block.inline_data === "object" ||
				typeof block.fileData === "object" ||
				typeof block.bytes === "string" ||
				typeof block.file_data === "string" ||
				typeof block.file_data === "object"
			)
				opaque = true;
			for (const [key, child] of Object.entries(item)) {
				const kind = requestCaptureSecretKind(key, credentials);
				if (kind) return `secret:${kind}`;
				if (masked?.(key)) return "secret:session-store-mask";
				if (
					child !== null &&
					child !== "" &&
					secretKey.test(key.replace(/[ſKİı]/g, character => folds[character]!)) &&
					!(typeof child === "string" && safeReference.test(child))
				)
					return "secret:named_secret";
				pending.push(child);
			}
		}
		yield;
	}
	return opaque ? "opaque attachment" : undefined;
}

function requestCredentials(headers: Headers, url: URL | undefined): string[] {
	const credentials: string[] = [];
	if (url) {
		if (url.password) {
			try {
				credentials.push(decodeURIComponent(url.password));
			} catch {
				credentials.push(url.password);
			}
		}
		for (const [name, value] of url.searchParams)
			if (value && (secretKey.test(name) || /^(?:key|auth|access[_-]?key)$/i.test(name))) credentials.push(value);
	}
	for (const [name, value] of headers) {
		if (!value) continue;
		if (name === "cookie") {
			for (const pair of value.split(";")) {
				const equals = pair.indexOf("=");
				if (equals >= 0 && pair.length > equals + 1) credentials.push(pair.slice(equals + 1).trim());
			}
		} else if (/(?:^|-)authorization$/.test(name)) {
			const token = value.replace(/^\S+\s+/, "");
			credentials.push(token);
			if (/^Basic\s/i.test(value)) {
				const basic = Buffer.from(token, "base64").toString("utf8");
				const separator = basic.indexOf(":");
				if (separator >= 0) credentials.push(basic.slice(separator + 1));
			}
		} else if (/(?:^|-)(?:key|token|secret|password|credential)$/.test(name)) {
			credentials.push(value);
		}
	}
	return credentials;
}

async function screenRequest(
	[transport, model, input, inputHeaders, body]: WireRequest,
	storeMask: () => SessionStoreMask | null,
): Promise<Screen> {
	const wire = new Headers(inputHeaders ?? (input instanceof Request ? input.headers : undefined));
	const encoding = wire.get("content-encoding")?.trim().toLowerCase();
	if (encoding && !["identity", "gzip", "zstd"].includes(encoding)) return { reason: "unsupported-content-encoding" };
	const bytes = typeof body === "string" ? Buffer.from(body) : body instanceof Uint8Array ? body : undefined;
	if (!bytes) return { reason: "unsupported-body" };
	if (bytes.byteLength > MAX_SCREEN_BYTES) return { reason: "oversized-body" };
	let text: string;
	try {
		const options = { maxOutputLength: MAX_SCREEN_BYTES };
		text = decoder.decode(
			encoding === "gzip"
				? await gunzip(bytes, options)
				: encoding === "zstd"
					? await unzstd(bytes, options)
					: bytes,
		);
	} catch {
		return { reason: "unsupported-body" };
	}
	const url = input instanceof URL ? input : URL.parse(input instanceof Request ? input.url : input);
	const credentials = requestCredentials(wire, url ?? undefined);
	// The body gets turns for the event loop, on one clock for both of its walks; the route and headers below are short
	// and are read at once.
	const turns = screenTurns();
	const rawSecret = await requestCaptureSecretKindAsync(text, credentials, turns);
	if (rawSecret) return { reason: `secret:${rawSecret}` };
	// A value the session store masks (`secrets.maskSessionStore`) stays out of a capture too: no mask rewrites a capture.
	let masked: ((value: string) => boolean) | undefined;
	try {
		const mask = storeMask();
		if (mask) masked = value => mask.maskText(value) !== value;
	} catch {
		return { reason: "session-store-mask-unavailable" };
	}
	try {
		if (masked?.(text)) return { reason: "secret:session-store-mask" };
	} catch {
		return { reason: "session-store-mask-unavailable" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { reason: "unsupported-body" };
	}
	let refusal: string | undefined;
	try {
		refusal = await decodedCaptureRefusalAsync(parsed, credentials, masked, turns);
	} catch {
		return { reason: "session-store-mask-unavailable" };
	}
	if (refusal) return { reason: refusal };
	if (!url) return { reason: "unsupported-route" };
	const target = `${url.origin}${url.pathname}`;
	if ([target, model.provider, model.id, model.api].some(value => requestCaptureSecretKind(value, credentials)))
		return { reason: "secret:route" };
	const headers: Record<string, string> = {};
	for (const name of HEADER_ALLOWLIST) {
		const value = wire.get(name);
		if (value && !requestCaptureSecretKind(value, credentials)) headers[name] = value;
	}
	return {
		bytes,
		metadata: {
			version: rules.version,
			provider: model.provider,
			api: model.api,
			model: model.id,
			transport,
			target,
			headers,
		},
	};
}

export class ProviderRequestCaptureTurn {
	readonly #sessionId: string;
	readonly #turnId = crypto.randomUUID();
	#latest?: Promise<Screen>;
	#secretReason?: string;
	#finished = false;
	#settled?: Promise<ProviderRequestCapture>;

	constructor(
		private readonly session: SessionManager,
		private readonly destination: string,
	) {
		this.#sessionId = session.getSessionId();
	}

	readonly observe: WireRequestObserver = (...request) => {
		if (this.#finished || this.session.getHeader()?.requestCaptureStop) return;
		const previous = screens.get(this.session);
		const ready = previous?.sessionId === this.#sessionId ? previous.done : Promise.resolve();
		this.#latest = ready
			.then(async () => {
				if (this.session.getSessionId() !== this.#sessionId) return { reason: "no-session-store" };
				const stopped = this.session.getHeader()?.requestCaptureStop;
				if (stopped) return { reason: stopped };
				const screened = await screenRequest(request, () => this.session.storeMask());
				if ("reason" in screened && screened.reason.startsWith("secret:")) {
					this.#secretReason = screened.reason;
					await this.session.stopRequestCapture(this.#sessionId, "credential-match");
				}
				return screened;
			})
			.catch(() => ({ reason: "capture-store-unavailable" }));
		screens.set(this.session, { sessionId: this.#sessionId, done: this.#latest.then(() => {}) });
	};

	beginAttempt(): void {
		this.#latest = undefined;
	}

	finish(): Promise<ProviderRequestCapture> {
		return (this.#settled ??= this.#persist());
	}

	async #persist(): Promise<ProviderRequestCapture> {
		this.#finished = true;
		const uncaptured = (reason: string): ProviderRequestCapture => ({ status: "UNCAPTURED", reason });
		const request = await this.#latest;
		this.#latest = undefined;
		const pending = screens.get(this.session);
		if (pending?.sessionId === this.#sessionId) await pending.done;
		if (!this.session.getSessionFile() || this.session.getSessionId() !== this.#sessionId)
			return uncaptured("no-session-store");
		if (!isRequestCaptureSessionId(this.#sessionId)) return uncaptured("invalid-capture-session-id");
		const stopped = this.#secretReason ?? this.session.getHeader()?.requestCaptureStop;
		if (stopped) return uncaptured(stopped);
		if (!request || "reason" in request) return uncaptured(request?.reason ?? "no-wire-request");
		try {
			const destination = parseRequestCaptureDestination(this.destination);
			if (!destination) return uncaptured("capture-destination-unavailable");
			if (
				!(await this.session.pinRequestCaptureDestination(
					this.#sessionId,
					`${destination.bucket}/${destination.prefix}`,
				))
			) {
				return uncaptured("capture destination changed or writer lease unavailable");
			}
			const key = `${this.destination}\0${this.#sessionId}`;
			let shared = stores.get(this.session);
			if (shared?.key !== key) {
				shared = { key, store: new RequestCaptureObjects(destination, this.#sessionId) };
				stores.set(this.session, shared);
			}
			const result = await shared.store.write(request.metadata, this.#turnId, request.bytes, () =>
				this.session.holdsRequestCaptureLease(this.#sessionId),
			);
			if ("manifest" in result) return { status: "CAPTURED", turnId: this.#turnId, manifest: result.manifest };
			if (result.reason === "capture-write-uncertain")
				await this.session.stopRequestCapture(this.#sessionId, result.reason);
			return uncaptured(result.reason);
		} catch {
			return uncaptured("capture-store-unavailable");
		}
	}
}

export async function settleRequestCapture(message: AssistantMessage): Promise<void> {
	const capture = pendingRequestCaptures.get(message);
	if (!capture) return;
	pendingRequestCaptures.delete(message);
	message.requestCapture = await capture.finish();
}
