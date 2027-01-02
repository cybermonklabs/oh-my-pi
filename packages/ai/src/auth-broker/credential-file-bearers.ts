import * as fs from "node:fs";
import * as path from "node:path";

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

/** Whether `text` holds one of `bearers`. */
function holdsAny(text: string, bearers: readonly string[]): boolean {
	return bearers.some(bearer => text.includes(bearer));
}

/** Whether one of `texts` holds `part`. */
function holdsBearer(texts: readonly string[], part: string): boolean {
	return texts.some(text => text.includes(part));
}

/** Whether `text` holds a credential-file bearer this process has observed. */
export function holdsObservedAuthBrokerFileBearer(text: string): boolean {
	return holdsAny(text, redactionOrder);
}

/**
 * The `n`th alias (from 1): {@link AUTH_BROKER_BEARER_REDACTION} (`«auth broker token masked»`), then
 * `«auth broker token masked 2»` and so on. Each starts with its only `«` and ends with its only `»`,
 * neither of them ASCII, and has no run of
 * {@link AUTH_BROKER_BEARER_MIN_LENGTH} printable ASCII characters: no held bearer fits in one, and none forms across
 * one and the text beside it.
 */
export function authBrokerFileBearerAlias(n: number): string {
	return n === 1 ? AUTH_BROKER_BEARER_REDACTION : `\u00abauth broker token masked ${n}\u00bb`;
}

/**
 * `text` with its bearers replaced in one scan from left to right: at each position, the longest of `bearers` that
 * starts there becomes `aliasOf(bearer)`, and the scan goes on after it. So the text between two replacements holds
 * no bearer: one that started in it would have been replaced. With aliases that hold no run of
 * {@link AUTH_BROKER_BEARER_MIN_LENGTH} printable ASCII characters and start and end outside that set, the result
 * holds none of `bearers` that are such runs ({@link isAuthBrokerFileBearerShape}), also none formed across an alias.
 */
function replaceBearers(text: string, bearers: readonly string[], aliasOf: (bearer: string) => string): string {
	const longest = new Map<number, string>();
	for (const bearer of bearers) {
		for (let at = text.indexOf(bearer); at !== -1; at = text.indexOf(bearer, at + 1)) {
			const known = longest.get(at);
			if (known === undefined || known.length < bearer.length) longest.set(at, bearer);
		}
	}
	if (longest.size === 0) return text;
	const parts: string[] = [];
	let from = 0;
	for (const at of [...longest.keys()].sort((a, b) => a - b)) {
		if (at < from) continue;
		const bearer = longest.get(at)!;
		parts.push(text.slice(from, at), aliasOf(bearer));
		from = at + bearer.length;
	}
	parts.push(text.slice(from));
	return parts.join("");
}

/**
 * `text` with each of `forms` replaced by `mask` in one scan ({@link replaceBearers}), for a store that masks every
 * bearer alike. With forms that are bearer-shaped ({@link isAuthBrokerFileBearerShape}) and a mask that holds no run
 * of {@link AUTH_BROKER_BEARER_MIN_LENGTH} printable ASCII characters and starts and ends outside that set, such as
 * {@link AUTH_BROKER_BEARER_REDACTION}, the result holds none of them.
 */
export function maskAuthBrokerBearerForms(text: string, forms: readonly string[], mask: string): string {
	return holdsAny(text, forms) ? replaceBearers(text, forms, () => mask) : text;
}

/**
 * `text` with each of `bearers`, such as the bearers an auth broker client has sent, replaced by one mask in one scan
 * ({@link replaceBearers}): {@link AUTH_BROKER_BEARER_REDACTION}, or for a bearer that is not bearer-shaped
 * ({@link isAuthBrokerFileBearerShape}) and fits in it, the first alias that holds none of `bearers`. Only such a
 * bearer can remain after the scan, so a text that still holds one is returned empty: the result never holds one of
 * `bearers`.
 */
export function redactAuthBrokerBearers(text: string, bearers: readonly string[]): string {
	if (!holdsAny(text, bearers)) return text;
	let mask = "";
	for (let n = 1; n <= CLIENT_MASK_CANDIDATES; n++) {
		const candidate = authBrokerFileBearerAlias(n);
		if (!holdsAny(candidate, bearers)) {
			mask = candidate;
			break;
		}
	}
	const result = replaceBearers(text, bearers, () => mask);
	return bearers.every(isAuthBrokerFileBearerShape) || !holdsAny(result, bearers) ? result : "";
}

/**
 * `text` with every observed credential-file bearer replaced by {@link AUTH_BROKER_BEARER_REDACTION} in one scan
 * ({@link replaceBearers}): the result holds no observed bearer.
 */
export function redactObservedAuthBrokerFileBearers(text: string): string {
	return maskAuthBrokerBearerForms(text, redactionOrder, AUTH_BROKER_BEARER_REDACTION);
}

/**
 * One alias for each observed bearer that `texts` hold, for masking a set of strings that name each other, such as
 * a tool schema's property names and the `required` lists and `$ref` pointers that repeat them. The bearers take
 * aliases in the order they are held in (longest first, then first observed), whatever the order of `texts`. A
 * bearer's alias is the first {@link authBrokerFileBearerAlias} that no other bearer took and that appears in none
 * of `fieldNames` (the field names among `texts`).
 *
 * So with {@link replaceAuthBrokerFileBearers}, equal strings stay equal and distinct field names stay distinct: an
 * alias starts and ends with a character it holds nowhere else, so in a masked field name each alias is found
 * exactly where it was put, the original can be read back, and a name that held a bearer now holds an alias, which
 * no other field name holds. None becomes empty, and none takes the name of a field already in the object. A lone
 * bearer gets {@link AUTH_BROKER_BEARER_REDACTION} unless a field name holds it, so a value masked before the walk
 * and one the walk masks read alike.
 */
export function authBrokerFileBearerAliases(
	texts: readonly string[],
	fieldNames: readonly string[],
): ReadonlyMap<string, string> {
	const aliases = new Map<string, string>();
	const present = redactionOrder.filter(bearer => holdsBearer(texts, bearer));
	let n = 1;
	for (const bearer of present) {
		while (holdsBearer(fieldNames, authBrokerFileBearerAlias(n))) n++;
		aliases.set(bearer, authBrokerFileBearerAlias(n));
		n++;
	}
	return aliases;
}

/**
 * `text` with each observed bearer replaced by its alias in `aliases` ({@link authBrokerFileBearerAliases}), or by
 * {@link AUTH_BROKER_BEARER_REDACTION} for a bearer it has none for, in one scan ({@link replaceBearers}): the result
 * holds no observed bearer.
 */
export function replaceAuthBrokerFileBearers(text: string, aliases: ReadonlyMap<string, string>): string {
	if (!holdsObservedAuthBrokerFileBearer(text)) return text;
	return replaceBearers(text, redactionOrder, bearer => aliases.get(bearer) ?? AUTH_BROKER_BEARER_REDACTION);
}
