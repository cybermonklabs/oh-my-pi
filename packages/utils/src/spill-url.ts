/**
 * The internal URL of a spill: a tool output, shaped original, or other text a session
 * saved past what it showed the model. Spill `N` is the file `<N>.log` at the session's
 * `local://` root, so it reads, lists, and completes like any other `local://` file.
 *
 * These helpers are the only code that spells the URL.
 */

const SCHEME = "local://";
const SUFFIX = ".log";
/** `local://N.log`, then an optional `:selector` (`:raw:5-9`, `:1-30,:-30`). */
const LEADING_SPILL_RE = /^local:\/\/(\d+)\.log(?=$|:)/i;
/** Every `local://N.log` in free text; the id must not run on into a longer name. */
const EMBEDDED_SPILL_RE = /local:\/\/(\d+)\.log(?![\w.-])/gi;

/** The `local://` URL of spill `id`. */
export function spillUrl(id: number | string): string {
	return `${SCHEME}${id}${SUFFIX}`;
}

/**
 * The spill id `text` names when it is a spill URL, optionally followed by a read
 * selector (`local://7.log:raw:1-30`); undefined for anything else.
 */
export function parseSpillUrl(text: string): number | undefined {
	const match = LEADING_SPILL_RE.exec(text.trim());
	return match ? Number(match[1]) : undefined;
}

/** Distinct spill ids that `text` names anywhere, ascending. */
export function spillUrlIds(text: string): number[] {
	if (!text.includes(SCHEME)) return [];
	const ids = new Set<number>();
	for (const match of text.matchAll(EMBEDDED_SPILL_RE)) ids.add(Number(match[1]));
	return [...ids].sort((a, b) => a - b);
}

/** The file name spill `id` has at the `local://` root. */
export function spillFileName(id: number | string): string {
	return `${id}${SUFFIX}`;
}

/** The spill id a `local://` root file name carries (`7.log` → 7), if it is one. */
export function spillIdOfFileName(name: string): number | undefined {
	const match = /^(\d+)\.log$/.exec(name);
	return match ? Number(match[1]) : undefined;
}

/** What ends a URL's scheme: a link goes on with one more `/` (`local://7.log`) or, as the router's alias, none. */
const SCHEME_END = Buffer.from(":/");
/** The spill link's scheme name, matched in any case, as the router and {@link spillUrlIds} match it. */
const SPILL_SCHEME_NAME = Buffer.from(SCHEME.slice(0, SCHEME.indexOf(":")));
const SPILL_SUFFIX = Buffer.from(SUFFIX);
/** The scheme of an older omp's spill link (`artifact://N`), which `omp stats` still reads. */
const LEGACY_SCHEME_NAME = Buffer.from("artifact");
/** What a spilled result's `"artifactId":"<id>"` field holds before its id. */
const ARTIFACT_ID_FIELD = Buffer.from('"artifactId":"');
/**
 * Bytes of one chunk read again with the next: more than the longest mention the windows read (a link as
 * {@link spillUrlIds} reads it, a field, an older link), with the byte after it, a boundary can split. A `local:`
 * link's path is read across chunks whatever its length ({@link LocalLinkReader}).
 */
const MENTION_CARRY_BYTES = 128;
/** Digits of the longest id read. */
const ID_MAX_DIGITS = 16;
/**
 * The first spill id a session's counter never gives: it gives 0 to 2^52 - 1, the ids
 * {@link highestSpillIdNamedInChunks} reads back, and refuses to give one once it gets here. Each id below it,
 * and the one after it, is an integer a number holds exactly.
 */
export const SPILL_ID_LIMIT = 2 ** 52;
const QUOTE = 0x22;
const PERCENT = 0x25;
const DOT = 0x2e;
const SLASH = 0x2f;
const COLON = 0x3a;
const BACKSLASH = 0x5c;
/** A root file name the `local://` resolver reads as spill `<id>`, at the start of a path segment. */
const SPILL_FILE_NAME_RE = /^(\d{1,16})\.log(?![\w.-])/i;

function isAsciiDigit(byte: number): boolean {
	return byte >= 0x30 && byte <= 0x39;
}

/** Whether `byte` would run a `local://<id>.log` name on into a longer one (`[\w.-]`, as {@link spillUrlIds} reads it). */
function continuesName(byte: number): boolean {
	const lower = byte | 0x20;
	return isAsciiDigit(byte) || (lower >= 0x61 && lower <= 0x7a) || byte === 0x5f || byte === DOT || byte === 0x2d;
}

function hexValue(byte: number): number {
	if (isAsciiDigit(byte)) return byte - 0x30;
	const lower = byte | 0x20;
	return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1;
}

/** Whether `bytes` spell the ASCII letters of `word` at `at`, in any case. */
function spelledAt(bytes: Buffer, at: number, word: Buffer): boolean {
	if (at < 0) return false;
	for (let index = 0; index < word.length; index++) {
		if ((bytes[at + index]! | 0x20) !== word[index]) return false;
	}
	return true;
}

/** A window of a transcript's bytes, and whether it ends the transcript. */
interface TranscriptWindow {
	bytes: Buffer;
	endsTranscript: boolean;
}

/**
 * The byte `window` holds at `at`, as written or, with `percent`, percent-encoded (`%2E`), and where the next one
 * starts. Undefined when there is none or its escape is malformed; `"cut"` when the window ends inside it and the
 * transcript goes on: the next window holds it whole.
 */
function byteAt(
	window: TranscriptWindow,
	at: number,
	percent: boolean,
): { byte: number; next: number } | "cut" | undefined {
	const { bytes } = window;
	if (at >= bytes.length) return window.endsTranscript ? undefined : "cut";
	const byte = bytes[at]!;
	if (!percent || byte !== PERCENT) return { byte, next: at + 1 };
	if (at + 2 >= bytes.length) return window.endsTranscript ? undefined : "cut";
	const high = hexValue(bytes[at + 1]!);
	const low = hexValue(bytes[at + 2]!);
	return high < 0 || low < 0 ? undefined : { byte: high * 16 + low, next: at + 3 };
}

/**
 * The id whose decimal digits start at `start` of `window` (with `percent`, each maybe percent-encoded), and where
 * they end. Undefined when there are none, when there are too many, or when the window cuts them off.
 */
function idAt(window: TranscriptWindow, start: number, percent: boolean): { id: number; end: number } | undefined {
	let digits = "";
	let at = start;
	for (;;) {
		const read = byteAt(window, at, percent);
		if (read === "cut") return undefined;
		if (read === undefined || !isAsciiDigit(read.byte)) break;
		digits += String.fromCharCode(read.byte);
		if (digits.length > ID_MAX_DIGITS) return undefined;
		at = read.next;
	}
	if (digits.length === 0) return undefined;
	const id = Number(digits);
	return id < SPILL_ID_LIMIT ? { id, end: at } : undefined;
}

/**
 * The id of the spill a `local://` link names when its name, at `start` of `window`, is `<id>.log`: its bytes maybe
 * percent-encoded (the resolver decodes them), `.log` in any case, and not run on into a longer name.
 */
function spillNameAt(window: TranscriptWindow, start: number): number | undefined {
	const named = idAt(window, start, true);
	if (named === undefined) return undefined;
	let at = named.end;
	for (const expected of SPILL_SUFFIX) {
		const read = byteAt(window, at, true);
		if (read === undefined || read === "cut") return undefined;
		if ((expected === DOT ? read.byte : read.byte | 0x20) !== expected) return undefined;
		at = read.next;
	}
	if (at === window.bytes.length) return window.endsTranscript ? named.id : undefined;
	return continuesName(window.bytes[at]!) ? undefined : named.id;
}

/** A root entry name that `<id>.log` (or a name {@link SPILL_FILE_NAME_RE} reads it in) could still begin. */
const SPILL_NAME_PREFIX_RE = /^\d{0,16}(?:\.(?:l(?:o(?:g)?)?)?)?$/i;

/**
 * The spill a `local:` link's path names, as the `local://` resolver reads the path, fed the link's text one
 * character at a time from just past `local:/`: the router's one-slash alias, the authority and path up to a query or
 * fragment, one `/` of an empty authority dropped, `\` read as `/`, percent-escapes decoded, `.` and empty segments
 * skipped, an absolute path refused. The first other segment is the root entry the path names. Once the characters
 * read tell whether it is `<id>.log`, the reading is done ({@link result}), however long the link goes on; a `..`
 * after that entry is not read, which costs at most one id never given.
 */
class LocalLinkPath {
	/** Where the text is: at the optional second `/`, at the start of the authority, or in the path. */
	#phase: "slash" | "rest" | "path" = "slash";
	/** A percent-escape begun and not finished: `%` and up to one hex digit. */
	#escape = "";
	#started = false;
	/** The current `/` segment of the path. */
	#segment = "";
	/** The spill id the path names, `null` when it names none, undefined while that is not known yet. */
	result: number | null | undefined;

	add(char: string): void {
		if (this.result !== undefined) return;
		if (this.#phase === "slash") {
			this.#phase = "rest";
			if (char === "/") return;
		}
		if (this.#phase === "rest") {
			this.#phase = "path";
			if (char === "/") return;
		}
		if (this.#escape) {
			const escape = this.#escape + char;
			if (!/^%[0-9a-f]{1,2}$/i.test(escape)) {
				this.#flushEscape(escape);
			} else if (escape.length < 3) {
				this.#escape = escape;
			} else {
				this.#escape = "";
				this.#decoded(String.fromCharCode(Number.parseInt(escape.slice(1), 16)));
			}
		} else if (char === "?" || char === "#") {
			this.#decide(this.#segment);
		} else if (char === "%") {
			this.#escape = "%";
		} else {
			this.#decoded(char === "\\" ? "/" : char);
		}
	}

	/** The link ends here. */
	finish(): void {
		if (this.#escape) this.#flushEscape(this.#escape);
		if (this.result === undefined) this.#decide(this.#segment);
	}

	/** A `%` that begins no escape stands for itself, and the characters after it are read again. */
	#flushEscape(escape: string): void {
		this.#escape = "";
		this.#decoded("%");
		for (const char of escape.slice(1)) this.add(char);
	}

	#decoded(char: string): void {
		if (this.result !== undefined) return;
		if (!this.#started) {
			this.#started = true;
			if (char === "/") {
				this.result = null;
				return;
			}
		}
		if (char !== "/") {
			this.#segment += char;
			if (!SPILL_NAME_PREFIX_RE.test(this.#segment)) this.#decide(this.#segment);
		} else if (this.#segment === "" || this.#segment === ".") {
			this.#segment = "";
		} else {
			this.#decide(this.#segment);
		}
	}

	#decide(entry: string): void {
		const digits = SPILL_FILE_NAME_RE.exec(entry)?.[1];
		const id = digits === undefined ? undefined : Number(digits);
		this.result = id !== undefined && id < SPILL_ID_LIMIT ? id : null;
	}
}

/**
 * Hands `visit` the spill id of each `local:` link in a transcript's bytes as the `local://` resolver reads its path
 * ({@link LocalLinkPath}), fed the bytes chunk by chunk, however long a link is. A link starts at each `local:/`, the
 * scheme in any case, and ends at a quote, whitespace or a control character, written or JSON-escaped (`\"`, `\n`):
 * the transcript holds it in a JSON string, whose `\\` and `\/` stand for `\` and `/`. A link is followed only until
 * its root entry is known; the rest of its text is searched for links again, so `[a](local://a.md),[b](local://./0.log)`
 * names spill 0. No link is pending when another starts in its text: a root entry that could still be `<id>.log` holds
 * no `c` or `a`, and `local` does.
 */
class LocalLinkReader {
	readonly #visit: (id: number) => void;
	/** The last bytes of the chunks before: a scheme a boundary splits starts in them. */
	#tail = Buffer.alloc(0);
	/** The link whose root entry is not known yet. */
	#link: LocalLinkPath | undefined;
	/** Whether the link's last byte was a `\` that begins an escape. */
	#escaped = false;

	constructor(visit: (id: number) => void) {
		this.#visit = visit;
	}

	feed(bytes: Buffer): void {
		for (let at = 0; at !== -1;) {
			if (!this.#link) {
				const start = this.#linkStart(bytes, at);
				if (start === -1) break;
				this.#link = new LocalLinkPath();
				this.#escaped = false;
				at = start;
			}
			at = this.#read(bytes, at);
		}
		const keep = SPILL_SCHEME_NAME.length + 1;
		this.#tail = Buffer.concat([this.#tail, bytes.subarray(-keep)]).subarray(-keep);
	}

	/** The transcript ends: so does the link it ends in. */
	end(): void {
		this.#link?.finish();
		this.#settle();
	}

	/**
	 * Read the link's text from `from`: where to look for the next link once its root entry is known or it ended, or
	 * -1 when the bytes end first.
	 */
	#read(bytes: Buffer, from: number): number {
		const link = this.#link!;
		for (let at = from; at < bytes.length; at++) {
			const byte = bytes[at]!;
			if (this.#escaped) {
				this.#escaped = false;
				if (byte !== BACKSLASH && byte !== SLASH) {
					link.finish();
					this.#settle();
					return at;
				}
			} else if (byte === BACKSLASH) {
				this.#escaped = true;
				continue;
			} else if (byte <= 0x20 || byte === QUOTE || byte === 0x7f) {
				link.finish();
				this.#settle();
				return at;
			}
			link.add(String.fromCharCode(byte));
			if (link.result !== undefined) {
				this.#settle();
				return at;
			}
		}
		return -1;
	}

	/** Hand the link's spill id, if it names one, to `visit`, and read no more of it. */
	#settle(): void {
		const id = this.#link?.result;
		this.#link = undefined;
		if (id !== undefined && id !== null) this.#visit(id);
	}

	#byteAt(bytes: Buffer, index: number): number {
		return index >= 0 ? bytes[index]! : (this.#tail[this.#tail.length + index] ?? 0);
	}

	/** Whether `local:/` ends at `slash` of `bytes`, the scheme in any case, maybe begun in the chunks before. */
	#schemeEndsAt(bytes: Buffer, slash: number): boolean {
		if (this.#byteAt(bytes, slash - 1) !== COLON) return false;
		for (let index = 0; index < SPILL_SCHEME_NAME.length; index++) {
			const byte = this.#byteAt(bytes, slash - 1 - SPILL_SCHEME_NAME.length + index);
			if ((byte | 0x20) !== SPILL_SCHEME_NAME[index]) return false;
		}
		return true;
	}

	/** Where the text of the next link at or past `from` begins (just past its `local:/`), or -1. */
	#linkStart(bytes: Buffer, from: number): number {
		if (from === 0 && bytes[0] === SLASH && this.#schemeEndsAt(bytes, 0)) return 1;
		for (let colon = bytes.indexOf(SCHEME_END, from); colon !== -1; colon = bytes.indexOf(SCHEME_END, colon + 1)) {
			if (this.#schemeEndsAt(bytes, colon + 1)) return colon + 2;
		}
		return -1;
	}
}

/**
 * Hand `visit` each spill id `window` names that a short mention spells out (the path a `local:` link resolves to is
 * read apart, {@link LocalLinkReader}). Each mention is read as the code that reads it does:
 * - a spill link (`local://<id>.log`) as {@link spillUrlIds} reads it, the scheme in any case, with the router's
 *   one-slash alias (`local:/<id>.log`), the name maybe percent-encoded;
 * - an older omp's spill link (`artifact://<id>`), which `omp stats` reads in one id space with spill links: its
 *   leading digits, the scheme in any case, with one slash or two, the digits maybe percent-encoded;
 * - a spilled result's `"artifactId":"<id>"` field, which omp reads as `local://<id>.log` whichever omp wrote it.
 * Nothing before a scheme ends a link, as nothing does for {@link spillUrlIds}: in a transcript's bytes a link that
 * starts a line follows the `n` of `\n`. A mention the window cuts off is left to the window that holds it whole.
 */
function visitSpillIdsNamedIn(window: TranscriptWindow, visit: (id: number) => void): void {
	const { bytes } = window;
	for (let colon = bytes.indexOf(SCHEME_END); colon !== -1; colon = bytes.indexOf(SCHEME_END, colon + 1)) {
		const start = bytes[colon + 2] === SLASH ? colon + 3 : colon + 2;
		const named = spelledAt(bytes, colon - SPILL_SCHEME_NAME.length, SPILL_SCHEME_NAME)
			? spillNameAt(window, start)
			: spelledAt(bytes, colon - LEGACY_SCHEME_NAME.length, LEGACY_SCHEME_NAME)
				? idAt(window, start, true)?.id
				: undefined;
		if (named !== undefined) visit(named);
	}
	for (let at = bytes.indexOf(ARTIFACT_ID_FIELD); at !== -1; at = bytes.indexOf(ARTIFACT_ID_FIELD, at + 1)) {
		const named = idAt(window, at + ARTIFACT_ID_FIELD.length, false);
		if (named !== undefined && bytes[named.end] === QUOTE) visit(named.id);
	}
}

/** Hand `visit` each spill id the UTF-8 `chunks` of a session transcript name, read one after another, maybe twice. */
async function visitSpillIdsNamedInChunks(
	chunks: AsyncIterable<Uint8Array>,
	visit: (id: number) => void,
): Promise<void> {
	const links = new LocalLinkReader(visit);
	let carried = Buffer.alloc(0);
	for await (const chunk of chunks) {
		const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		// A mention the boundary splits lies in the last bytes before it and the first after it.
		visitSpillIdsNamedIn(
			{ bytes: Buffer.concat([carried, bytes.subarray(0, MENTION_CARRY_BYTES)]), endsTranscript: false },
			visit,
		);
		visitSpillIdsNamedIn({ bytes, endsTranscript: false }, visit);
		links.feed(bytes);
		// `concat` copies: a storage may reuse the memory of the chunk it gave.
		carried = Buffer.concat([carried, bytes.subarray(-MENTION_CARRY_BYTES)]).subarray(-MENTION_CARRY_BYTES);
	}
	visitSpillIdsNamedIn({ bytes: carried, endsTranscript: true }, visit);
	links.end();
}

/**
 * The highest spill id the UTF-8 `chunks` of a session transcript name ({@link visitSpillIdsNamedIn}); -1 when they
 * name none. Ids from {@link SPILL_ID_LIMIT} on are not read.
 */
export async function highestSpillIdNamedInChunks(chunks: AsyncIterable<Uint8Array>): Promise<number> {
	let highest = -1;
	await visitSpillIdsNamedInChunks(chunks, id => {
		if (id > highest) highest = id;
	});
	return highest;
}

/** Every spill id the UTF-8 `chunks` of a session transcript name, as {@link highestSpillIdNamedInChunks} reads them. */
export async function spillIdsNamedInChunks(chunks: AsyncIterable<Uint8Array>): Promise<Set<number>> {
	const ids = new Set<number>();
	await visitSpillIdsNamedInChunks(chunks, id => ids.add(id));
	return ids;
}
