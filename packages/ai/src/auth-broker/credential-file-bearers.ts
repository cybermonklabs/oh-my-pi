import * as fs from "node:fs";
import * as path from "node:path";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";

export const AUTH_BROKER_TOKEN_FILE_ENV = "OMP_AUTH_BROKER_TOKEN_FILE";
export const AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES = 1024 * 1024;
/**
 * The shortest bearer a credential file may hold. The coding agent's maskers (session store,
 * provider obfuscator, stream redactor) hold no value shorter than this.
 */
export const AUTH_BROKER_BEARER_MIN_LENGTH = 8;
/**
 * A bearer a credential file may hold, as discovery accepts it: {@link AUTH_BROKER_BEARER_MIN_LENGTH} or more
 * printable ASCII characters (`!` to `~`), no space. So every held bearer is a run of at least that many such
 * characters, which no mask holds ({@link AUTH_BROKER_BEARER_REDACTION}).
 */
const MASKABLE_BEARER = /^[!-~]{8,}$/;
/**
 * What an observed file bearer becomes in a provider request, and a bearer in a broker client error. It holds no run
 * of {@link AUTH_BROKER_BEARER_MIN_LENGTH} printable ASCII characters and starts and ends with a character outside
 * that set, as every alias does ({@link authBrokerFileBearerAlias}): no held bearer fits in a mask or forms across a
 * mask and the text beside it.
 */
export const AUTH_BROKER_BEARER_REDACTION = "\u00abauth broker token masked\u00bb";
/** How many aliases the broker client tries for a mask that holds none of the bearers it sent. */
const CLIENT_MASK_CANDIDATES = 64;

// Discovery and the outbound maskers can see different rotations. Keep the
// values for each credential path in memory for the life of the process.
const observed = new Map<string, Set<string>>();
/** Every observed bearer, longest first, so a bearer that contains another is replaced whole. */
let redactionOrder: readonly string[] = [];
/** Whether `value` is a bearer a credential file may hold ({@link MASKABLE_BEARER}). */
export function isAuthBrokerFileBearerShape(value: string): boolean {
	return MASKABLE_BEARER.test(value);
}

/** Remember `bearer` as one the credential file `file` has held. A value no credential file may hold is ignored. */
export function observeAuthBrokerFileBearer(file: string, bearer: string): void {
	if (!isAuthBrokerFileBearerShape(bearer)) return;
	const key = path.resolve(file);
	let bearers = observed.get(key);
	if (bearers === undefined) {
		bearers = new Set();
		observed.set(key, bearers);
	}
	if (bearers.has(bearer)) return;
	bearers.add(bearer);
	if (!redactionOrder.includes(bearer)) {
		redactionOrder = [...redactionOrder, bearer].sort((a, b) => b.length - a.length);
	}
}

export function observedAuthBrokerFileBearers(file: string): Iterable<string> {
	return observed.get(path.resolve(file)) ?? [];
}

/** The bearer of a credential file's `text`, when it holds one discovery accepts ({@link isAuthBrokerFileBearerShape}). */
export function authBrokerFileBearer(text: string): string | undefined {
	try {
		const config: unknown = JSON.parse(text);
		if (config && typeof config === "object" && "token" in config && typeof config.token === "string") {
			return isAuthBrokerFileBearerShape(config.token) ? config.token : undefined;
		}
	} catch {
		// A parser error can quote the credential. Never preserve it.
	}
	return undefined;
}

/**
 * Reads the credential file `OMP_AUTH_BROKER_TOKEN_FILE` names, remembers its bearer, and returns
 * every bearer that file has held. Called at each outbound boundary: a broker can rewrite the file
 * in place and keep its stat. A failed read keeps the bearers already observed.
 */
export function readAuthBrokerFileBearers(): Iterable<string> {
	const file = process.env[AUTH_BROKER_TOKEN_FILE_ENV];
	if (!file || !path.isAbsolute(file)) return [];
	try {
		const text = readCredentialFileText(file);
		const bearer = text === undefined ? undefined : authBrokerFileBearer(text);
		if (bearer !== undefined) observeAuthBrokerFileBearer(file, bearer);
	} catch {
		// A failed read can contain the path and does not discard observed bearers.
	}
	return observedAuthBrokerFileBearers(file);
}

/**
 * The text of the regular file at `file`, following links, or nothing for a path that is not a
 * regular file, one replaced before its open, one over the size bound, or one that grew while it
 * was read: the read asks for one byte past the reported size, and a file that fills it grew after
 * its stat. A FIFO is never opened: its close would leave a writer waiting in its own open with no
 * reader.
 */
function readCredentialFileText(file: string): string | undefined {
	const stat = fs.statSync(file, { bigint: true });
	if (!stat.isFile()) return undefined;
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return undefined;
		if (opened.size > BigInt(AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES)) return undefined;
		const buffer = Buffer.allocUnsafe(Number(opened.size) + 1);
		let length = 0;
		while (length < buffer.length) {
			const read = fs.readSync(fd, buffer, length, buffer.length - length, length);
			if (read === 0) break;
			length += read;
		}
		return length === buffer.length ? undefined : new TextDecoder().decode(buffer.subarray(0, length));
	} finally {
		fs.closeSync(fd);
	}
}

/** Whether any credential-file bearer has been observed in this process. */
export function hasObservedAuthBrokerFileBearers(): boolean {
	return redactionOrder.length > 0;
}

/** Whether one of `texts` holds `part`. */
function holdsBearer(texts: readonly string[], part: string): boolean {
	return texts.some(text => text.includes(part));
}

/**
 * A reading of a text through one or more layers of escapes: `text` is what it reads as, and `rawRange` gives the
 * part of the original text that the characters of `text` from `start` to `end` stand for.
 */
interface DecodedView {
	readonly text: string;
	rawRange(start: number, end: number): [start: number, end: number];
}

/** What a decoded escape stands for when it is no ASCII character: no bearer holds it. */
const OPAQUE = "\u0000";
/** How many layers of escapes a text is read through, in every order of the kinds of escape. */
const ESCAPE_LAYERS = 3;
/** The escapes of a JSON string that stand for one character each, by the character after the backslash. */
const JSON_SHORT_ESCAPES: Record<string, string> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: OPAQUE,
	f: OPAQUE,
	n: OPAQUE,
	r: OPAQUE,
	t: OPAQUE,
};

/**
 * One kind of escape: `pattern` finds each escape from left to right, as a parser of its syntax reads them;
 * `printable` tells whether a text holds one that stands for a printable ASCII character (without one, reading the
 * text through this kind reveals no bearer); `decode` gives the character an escape stands for.
 */
interface EscapeKind {
	readonly pattern: RegExp;
	readonly printable: RegExp;
	decode(escape: string): string;
}

/** The character with code `code`, or {@link OPAQUE} when it is no ASCII character. */
function asciiChar(code: number): string {
	return code < 0x80 ? String.fromCharCode(code) : OPAQUE;
}

/**
 * The kinds of escape a text is read through: a JSON string's (`\"`, `\\`, `\/`, `\uXXXX` and the control escapes), a
 * percent-encoded URI's (`%XX`, either case), and a JSON Pointer token's (`~1` for `/`, `~0` for `~`).
 */
const ESCAPE_KINDS: readonly EscapeKind[] = [
	{
		pattern: /\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4})/g,
		printable: /\\(?:["\\/]|u00[2-7][0-9A-Fa-f])/,
		decode: escape =>
			escape.length === 2 ? JSON_SHORT_ESCAPES[escape[1]] : asciiChar(Number.parseInt(escape.slice(2), 16)),
	},
	{
		pattern: /%[0-9A-Fa-f]{2}/g,
		printable: /%[2-7][0-9A-Fa-f]/,
		decode: escape => asciiChar(Number.parseInt(escape.slice(1), 16)),
	},
	{
		pattern: /~[01]/g,
		printable: /~[01]/,
		decode: escape => (escape === "~1" ? "/" : "~"),
	},
];

/**
 * A text read through one more layer of escapes of one kind. It keeps only its escapes: the index in `text` of the
 * character each one decodes to, in order, and where each starts and ends in the text it was read from, the original
 * text or `parent`'s reading of it. So a layer costs one string and three numbers per escape, and a range maps back
 * by binary search.
 */
class DecodedLayer implements DecodedView {
	readonly text: string;
	readonly #parent: DecodedView | undefined;
	readonly #at: number[] = [];
	readonly #from: number[] = [];
	readonly #to: number[] = [];

	constructor(source: string, parent: DecodedView | undefined, kind: EscapeKind) {
		this.#parent = parent;
		const parts: string[] = [];
		let last = 0;
		let length = 0;
		for (const match of source.matchAll(kind.pattern)) {
			const start = match.index;
			const end = start + match[0].length;
			parts.push(source.slice(last, start), kind.decode(match[0]));
			length += start - last;
			this.#at.push(length);
			this.#from.push(start);
			this.#to.push(end);
			length += 1;
			last = end;
		}
		parts.push(source.slice(last));
		this.text = parts.join("");
	}

	/** Where the character at `index` of `text` starts and ends in the text this layer was read from. */
	#sourceRange(index: number): [start: number, end: number] {
		let low = 0;
		let high = this.#at.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (this.#at[middle] <= index) low = middle + 1;
			else high = middle;
		}
		const escape = low - 1;
		if (escape < 0) return [index, index + 1];
		if (this.#at[escape] === index) return [this.#from[escape], this.#to[escape]];
		const start = this.#to[escape] + index - this.#at[escape] - 1;
		return [start, start + 1];
	}

	rawRange(start: number, end: number): [start: number, end: number] {
		const sourceStart = this.#sourceRange(start)[0];
		const sourceEnd = this.#sourceRange(end - 1)[1];
		return this.#parent === undefined ? [sourceStart, sourceEnd] : this.#parent.rawRange(sourceStart, sourceEnd);
	}
}

/** The characters that start an escape of some kind: a text without one reads as it is written. */
const ESCAPE_STARTS = /[\\%~]/;

/**
 * Calls `visit` with each reading of `source` through one to {@link ESCAPE_LAYERS} layers of escapes, in every order
 * of the kinds, until `visit` returns true; returns whether it did. A layer is read only where its kind holds an escape
 * that stands for a printable ASCII character, so plain text costs one pattern test. A reading equal to one visited
 * before with as many layers or more left to read, as the same escapes read in another order give, is not visited
 * again: each bearer it holds, and each reading of it, was found there.
 */
function visitDecodedViews(source: string, visit: (view: DecodedView) => boolean): boolean {
	if (!ESCAPE_STARTS.test(source)) return false;
	const seen = new Map<string, number>();
	const visitLayers = (text: string, parent: DecodedView | undefined, layers: number): boolean => {
		if (layers === 0) return false;
		for (const kind of ESCAPE_KINDS) {
			if (!kind.printable.test(text)) continue;
			const view = new DecodedLayer(text, parent, kind);
			const left = layers - 1;
			if ((seen.get(view.text) ?? -1) >= left) continue;
			seen.set(view.text, left);
			if (visit(view) || visitLayers(view.text, view, left)) return true;
		}
		return false;
	};
	return visitLayers(source, undefined, ESCAPE_LAYERS);
}

/** What a {@link SecretMatch} matches: a held bearer, as written or encoded, a configured literal, or a regex. */
export type SecretMatchKind = "bearer" | "literal" | "regex";

/** A configured secret a text is searched for besides the held bearers, and how a match of it is masked. */
export interface SecretNeedle {
	/** A literal, found as written, or a regex with the global flag, whose non-empty matches count. */
	readonly pattern: string | RegExp;
	/** Whether a match is masked one way, as a replace-mode secret is: a run that holds one is one-way too. */
	readonly oneWay: boolean;
	/** The text the configuration gives a match, if it gives one. */
	readonly replacement?: string;
}

/** One match in the original text, `[start, end)`, and the bearer (`kind` "bearer") or needle at `index` it matches. */
export interface SecretMatch {
	readonly start: number;
	readonly end: number;
	readonly kind: SecretMatchKind;
	readonly index: number;
}

/** A part of the original text that matches which overlap cover together, `[start, end)`, and those matches in order. */
export interface SecretRun {
	readonly start: number;
	readonly end: number;
	readonly matches: readonly SecretMatch[];
}

/**
 * Each occurrence of `bearers` in `text`: as written, and in every reading of the text through up to
 * {@link ESCAPE_LAYERS} layers of JSON string escapes, percent escapes and JSON Pointer escapes, in any order, as the
 * part of `text` it is encoded as. So a bearer written in a JSON string (`JSON.stringify`), in a JSON document inside a
 * JSON string, percent-encoded by `encodeURIComponent` or `encodeURI` with upper or lower case hexadecimal digits, in a
 * JSON Pointer token, or with only some of its characters escaped, as `\/`, `\u0041` or `%41`, is found. With no
 * bearer held, no reading is made.
 */
function bearerMatches(text: string, bearers: readonly string[]): SecretMatch[] {
	const matches: SecretMatch[] = [];
	if (bearers.length === 0) return matches;
	bearers.forEach((bearer, index) => {
		for (let at = text.indexOf(bearer); at !== -1; at = text.indexOf(bearer, at + 1)) {
			matches.push({ start: at, end: at + bearer.length, kind: "bearer", index });
		}
	});
	visitDecodedViews(text, view => {
		bearers.forEach((bearer, index) => {
			for (let at = view.text.indexOf(bearer); at !== -1; at = view.text.indexOf(bearer, at + 1)) {
				const [start, end] = view.rawRange(at, at + bearer.length);
				matches.push({ start, end, kind: "bearer", index });
			}
		});
		return false;
	});
	return matches;
}

/** The non-empty matches of each of `needles` in `text`, as written: a literal by `indexOf`, a regex by `matchAll`. */
function needleMatches(text: string, needles: readonly SecretNeedle[]): SecretMatch[] {
	const matches: SecretMatch[] = [];
	needles.forEach(({ pattern }, index) => {
		if (typeof pattern === "string") {
			if (pattern.length === 0) return;
			for (let at = text.indexOf(pattern); at !== -1; at = text.indexOf(pattern, at + 1)) {
				matches.push({ start: at, end: at + pattern.length, kind: "literal", index });
			}
			return;
		}
		pattern.lastIndex = 0;
		for (const match of text.matchAll(pattern)) {
			if (match[0].length === 0) continue;
			matches.push({ start: match.index, end: match.index + match[0].length, kind: "regex", index });
		}
		pattern.lastIndex = 0;
	});
	return matches;
}

/**
 * The one range finder every masker of held bearers uses: each match in `text`, the original text, of `bearers`, as
 * written and encoded ({@link bearerMatches}), and of `needles`, the configured literals and regexes, each as its
 * configuration reads it, as parts of `text`. Matches that overlap, or where one holds another, make one run, from the
 * start of the first to the end of the last, so a rotated bearer that begins with the end of the one before it, a
 * regex match that takes the first character of an encoded bearer, or a literal inside an encoded bearer is in the
 * same run as the other. Matches that only touch make separate runs. Runs are in text order, and a masker replaces each
 * whole, once, in the original text: no part of a match stays in clear, and no masker reads another's output.
 */
export function findSecretRuns(
	text: string,
	bearers: readonly string[],
	needles: readonly SecretNeedle[] = [],
): SecretRun[] {
	const matches = bearerMatches(text, bearers);
	if (needles.length > 0) matches.push(...needleMatches(text, needles));
	matches.sort((a, b) => a.start - b.start || b.end - a.end || a.kind.localeCompare(b.kind) || a.index - b.index);
	const runs: Array<{ start: number; end: number; matches: SecretMatch[] }> = [];
	for (const match of matches) {
		const last = runs.at(-1);
		if (last !== undefined && match.start < last.end) {
			const previous = last.matches[last.matches.length - 1];
			const repeated =
				previous.start === match.start &&
				previous.end === match.end &&
				previous.kind === match.kind &&
				previous.index === match.index;
			if (repeated) continue;
			last.end = Math.max(last.end, match.end);
			last.matches.push(match);
		} else {
			runs.push({ start: match.start, end: match.end, matches: [match] });
		}
	}
	return runs;
}

/**
 * The parts of `text` that occurrences of `bearers`, as written or encoded, cover ({@link findSecretRuns}), as
 * `[start, end)`: for a masker of its own, such as a terminal stream's, that masks these parts of the text too.
 */
export function authBrokerBearerOccurrences(
	text: string,
	bearers: readonly string[],
): Array<[start: number, end: number]> {
	return findSecretRuns(text, bearers).map(({ start, end }): [number, number] => [start, end]);
}

/** Whether `text` holds one of `bearers`, as written or encoded ({@link bearerMatches}); stops at the first. */
export function holdsAuthBrokerBearer(text: string, bearers: readonly string[]): boolean {
	if (bearers.length === 0) return false;
	if (bearers.some(bearer => text.includes(bearer))) return true;
	return visitDecodedViews(text, view => bearers.some(bearer => view.text.includes(bearer)));
}

/** The shortest text whose scan {@link holdsObservedAuthBrokerFileBearer} remembers. */
const CLEAN_TEXT_MIN_LENGTH = 4096;
/**
 * Long texts that hold no observed bearer in any form, each with the bearers it was scanned for. Every request masks
 * the whole history again, and reading a long text through its escapes costs far more than finding it here; a text
 * is scanned again once another bearer is observed. Bounded by the characters it keeps.
 */
const cleanTexts = new LRUCache<string, readonly string[]>({
	maxSize: 64 * 1024 * 1024,
	sizeCalculation: (_bearers, text) => text.length,
});

/** Whether `text` holds a credential-file bearer this process has observed, as written or encoded. */
export function holdsObservedAuthBrokerFileBearer(text: string): boolean {
	if (text.length < CLEAN_TEXT_MIN_LENGTH) return holdsAuthBrokerBearer(text, redactionOrder);
	if (cleanTexts.get(text) === redactionOrder) return false;
	const holds = holdsAuthBrokerBearer(text, redactionOrder);
	if (!holds) cleanTexts.set(text, redactionOrder);
	return holds;
}

/** The parts of `text` that observed credential-file bearers cover, as written or encoded ({@link findSecretRuns}). */
export function observedAuthBrokerFileBearerRuns(text: string): SecretRun[] {
	return findSecretRuns(text, redactionOrder);
}

/**
 * The `n`th alias (from 1): {@link AUTH_BROKER_BEARER_REDACTION} (`«auth broker token masked»`), then
 * `«auth broker token masked 2»` and so on. Each starts with its only `«` and ends with its only `»`, neither of them
 * ASCII, holds no escape character (`\`, `%`, `~`) and has no run of {@link AUTH_BROKER_BEARER_MIN_LENGTH} printable
 * ASCII characters: no held bearer fits in one, none forms across one and the text beside it, and no reading of the
 * text through escapes changes one or joins it to its neighbours.
 */
export function authBrokerFileBearerAlias(n: number): string {
	return n === 1 ? AUTH_BROKER_BEARER_REDACTION : `\u00abauth broker token masked ${n}\u00bb`;
}

/** `text` with each of `spans` replaced by `aliasOf` of the text it covers. */
function spliced(
	text: string,
	spans: ReadonlyArray<readonly [start: number, end: number]>,
	aliasOf: (part: string) => string,
): string {
	const parts: string[] = [];
	let from = 0;
	for (const [start, end] of spans) {
		parts.push(text.slice(from, start), aliasOf(text.slice(start, end)));
		from = end;
	}
	parts.push(text.slice(from));
	return parts.join("");
}

/**
 * `text` with each part that occurrences of `bearers` cover ({@link findSecretRuns}) replaced by `aliasOf(part)`, where
 * `part` is the covered text, until no occurrence is left: replacing a part can join the escapes beside it into a new
 * reading of the text, so the scan runs again on its own result. So no character of any occurrence stays, and no
 * reading of the result through escapes holds one of `bearers`.
 *
 * For `bearers` that are bearer-shaped ({@link isAuthBrokerFileBearerShape}) and aliases like
 * {@link authBrokerFileBearerAlias}, every occurrence is a run of {@link AUTH_BROKER_BEARER_MIN_LENGTH} or more
 * printable ASCII characters in a reading that keeps each alias as it is, so no occurrence holds a character of an
 * alias: each scan replaces at least that many characters outside aliases, and the scans end. The parts each scan
 * finds depend on where the aliases are, not on their text.
 */
function replaceBearers(text: string, bearers: readonly string[], aliasOf: (part: string) => string): string {
	let current = text;
	for (
		let spans = authBrokerBearerOccurrences(current, bearers);
		spans.length > 0;
		spans = authBrokerBearerOccurrences(current, bearers)
	) {
		current = spliced(current, spans, aliasOf);
	}
	return current;
}

/**
 * `text` with each of `bearers`, as written or encoded, replaced by `mask` ({@link replaceBearers}), for a store that
 * masks every bearer alike; bearers that overlap become one mask. `bearers` must be bearer-shaped
 * ({@link isAuthBrokerFileBearerShape}) and `mask` hold no escape character and no run of
 * {@link AUTH_BROKER_BEARER_MIN_LENGTH} printable ASCII characters and start and end outside that set, as
 * {@link AUTH_BROKER_BEARER_REDACTION} does: then the result holds none of them in any form.
 */
export function maskAuthBrokerBearers(text: string, bearers: readonly string[], mask: string): string {
	return holdsAuthBrokerBearer(text, bearers) ? replaceBearers(text, bearers, () => mask) : text;
}

/**
 * `text` with each of `bearers`, such as the bearers an auth broker client has sent, replaced by one mask, as written
 * or encoded, bearers that overlap by one mask: {@link AUTH_BROKER_BEARER_REDACTION}, or for a bearer that is not
 * bearer-shaped ({@link isAuthBrokerFileBearerShape}) and fits in it, the first alias that holds none of `bearers`.
 * Bearer-shaped bearers are masked until none is left ({@link replaceBearers}); otherwise one scan runs, and a text
 * that still holds one of `bearers` is returned empty: the result never holds one of `bearers` in any form.
 */
export function redactAuthBrokerBearers(text: string, bearers: readonly string[]): string {
	if (!holdsAuthBrokerBearer(text, bearers)) return text;
	if (bearers.every(isAuthBrokerFileBearerShape)) {
		return replaceBearers(text, bearers, () => AUTH_BROKER_BEARER_REDACTION);
	}
	let mask = "";
	for (let n = 1; n <= CLIENT_MASK_CANDIDATES; n++) {
		const candidate = authBrokerFileBearerAlias(n);
		if (!holdsAuthBrokerBearer(candidate, bearers)) {
			mask = candidate;
			break;
		}
	}
	const result = spliced(text, authBrokerBearerOccurrences(text, bearers), () => mask);
	return holdsAuthBrokerBearer(result, bearers) ? "" : result;
}

/**
 * `text` with every observed credential-file bearer, as written or encoded, replaced by
 * {@link AUTH_BROKER_BEARER_REDACTION} ({@link replaceBearers}), bearers that overlap by one mask: the result holds no
 * observed bearer in any form and no character of an occurrence of one.
 */
export function redactObservedAuthBrokerFileBearers(text: string): string {
	if (!holdsObservedAuthBrokerFileBearer(text)) return text;
	return replaceBearers(text, redactionOrder, () => AUTH_BROKER_BEARER_REDACTION);
}

/**
 * Masks a set of strings that name each other, such as a tool schema's property names and the `required` lists,
 * `$ref` pointers and `const` values that repeat them, with one alias for each part that observed bearers cover
 * ({@link findSecretRuns}): one bearer as written, an encoded form of one, or bearers that overlap.
 *
 * The parts of `texts` take aliases when the table is made: parts that are one bearer as written first, in the order
 * the bearers are held in (longest first, then first observed), then the other parts, in code unit order, whatever
 * the order of `texts`. A part found later, in a text made from them, takes the next free alias then. A part's alias
 * is the first {@link authBrokerFileBearerAlias} that no other part took and that no string of `texts` holds.
 *
 * So {@link replaceAuthBrokerFileBearers} maps equal strings to equal strings and distinct strings to distinct
 * strings, field names and values alike. Each alias starts with its only `«` and ends with its only `»`, and no string
 * of `texts` holds an alias. So in a masked string, an alias found cannot start in the original text: it would hold
 * the original text up to the `«` of an inserted alias, or lie wholly in the original text, which holds none. It
 * cannot start inside an inserted alias either, which holds no `«` after its first character. So the aliases found
 * are those put there, each stands for one part, and the original can be read back. A name that held a bearer now
 * holds an alias, which no other string holds: none becomes empty, and none takes the name of a field already in the
 * object. A lone bearer gets {@link AUTH_BROKER_BEARER_REDACTION} unless a string of `texts` holds it.
 */
export class AuthBrokerBearerAliases {
	readonly #aliases = new Map<string, string>();
	readonly #texts: readonly string[];
	#next = 1;

	constructor(texts: readonly string[]) {
		this.#texts = texts;
		const parts = new Set<string>();
		for (const text of texts) {
			if (!holdsObservedAuthBrokerFileBearer(text)) continue;
			replaceBearers(text, redactionOrder, part => {
				parts.add(part);
				return AUTH_BROKER_BEARER_REDACTION;
			});
		}
		const bearers = redactionOrder.filter(bearer => parts.has(bearer));
		const others = [...parts].filter(part => !redactionOrder.includes(part)).sort();
		for (const part of [...bearers, ...others]) this.aliasOf(part);
	}

	/** The alias of `part`, a text that observed bearers cover, taking the next free alias the first time. */
	aliasOf(part: string): string {
		let alias = this.#aliases.get(part);
		if (alias === undefined) {
			while (holdsBearer(this.#texts, authBrokerFileBearerAlias(this.#next))) this.#next++;
			alias = authBrokerFileBearerAlias(this.#next++);
			this.#aliases.set(part, alias);
		}
		return alias;
	}
}

/**
 * `text` with each part that observed bearers cover, as written or encoded ({@link findSecretRuns}), replaced by its alias
 * in `aliases` ({@link AuthBrokerBearerAliases}), until none is left ({@link replaceBearers}): the result holds no
 * observed bearer in any form and no character of an occurrence of one.
 */
export function replaceAuthBrokerFileBearers(text: string, aliases: AuthBrokerBearerAliases): string {
	if (!holdsObservedAuthBrokerFileBearer(text)) return text;
	return replaceBearers(text, redactionOrder, part => aliases.aliasOf(part));
}
