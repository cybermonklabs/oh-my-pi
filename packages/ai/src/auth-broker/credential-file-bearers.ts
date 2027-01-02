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
 * What an observed file bearer becomes in a provider request, and any bearer in a broker client error, while it holds
 * none of the bearers it hides ({@link redactObservedAuthBrokerFileBearers}, {@link redactAuthBrokerBearers}).
 */
export const AUTH_BROKER_BEARER_REDACTION = "[auth_broker_token_redacted]";
/** How many numbered aliases of each form {@link authBrokerFileBearerAliases} tries before the next form. */
const BEARER_ALIAS_LIMIT = 4096;
/** How many times a string's held bearers are replaced before the string is given up ({@link withoutHeldBearers}). */
const BEARER_MASK_ROUNDS = 4;

// Discovery and the outbound maskers can see different rotations. Keep the
// values for each credential path in memory for the life of the process.
const observed = new Map<string, Set<string>>();
/** Every observed bearer, longest first, so a bearer that contains another is replaced whole. */
let redactionOrder: readonly string[] = [];
/** The mask {@link redactObservedAuthBrokerFileBearers} uses for the bearers in `redactionOrder`, once chosen. */
let plainMask: string | undefined;

export function observeAuthBrokerFileBearer(file: string, bearer: string): void {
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
		plainMask = undefined;
	}
}

export function observedAuthBrokerFileBearers(file: string): Iterable<string> {
	return observed.get(path.resolve(file)) ?? [];
}

/** The bearer of a credential file's `text`, when it holds one a masker can hold. */
export function authBrokerFileBearer(text: string): string | undefined {
	try {
		const config: unknown = JSON.parse(text);
		if (config && typeof config === "object" && "token" in config && typeof config.token === "string") {
			return config.token.length >= AUTH_BROKER_BEARER_MIN_LENGTH ? config.token : undefined;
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

/** Whether `text` holds a credential-file bearer this process has observed. */
export function holdsObservedAuthBrokerFileBearer(text: string): boolean {
	return holdsAny(text, redactionOrder);
}

/**
 * The alias candidates, in the order they are tried: {@link AUTH_BROKER_BEARER_REDACTION}, then
 * `[auth_broker_token_redacted#2]`, `[auth_broker_token_redacted#3]`, …, then the short `[#1]`, `[#2]`, …, which no
 * bearer a credential file may hold ({@link AUTH_BROKER_BEARER_MIN_LENGTH}) fits in. Each starts with its only `[`
 * and ends with its only `]`, so an alias found in masked text was put there by the mask, never formed across it.
 */
function* bearerAliasCandidates(): Generator<string> {
	yield AUTH_BROKER_BEARER_REDACTION;
	for (let n = 2; n <= BEARER_ALIAS_LIMIT; n++) yield `[auth_broker_token_redacted#${n}]`;
	for (let n = 1; n <= BEARER_ALIAS_LIMIT; n++) yield `[#${n}]`;
}

/** The first alias candidate that holds none of `bearers`; the empty string when none is free. */
function freeAlias(bearers: readonly string[]): string {
	for (const candidate of bearerAliasCandidates()) {
		if (!holdsAny(candidate, bearers)) return candidate;
	}
	return "";
}

/** The first alias candidate that holds no observed bearer ({@link freeAlias}). */
function currentPlainMask(): string {
	plainMask ??= freeAlias(redactionOrder);
	return plainMask;
}

/** `text` with each of `bearers`, in their order, replaced by its alias in `aliases`, or by `mask`. */
function replaceBearers(
	text: string,
	bearers: readonly string[],
	mask: string,
	aliases?: ReadonlyMap<string, string>,
): string {
	let result = text;
	for (const bearer of bearers) {
		if (result.includes(bearer)) result = result.replaceAll(bearer, aliases?.get(bearer) ?? mask);
	}
	return result;
}

/**
 * `text` with none of `bearers` left, `mask` holding none of them. A bearer can also form across a mask or an alias
 * and the text beside it, so a string that still holds one has its bearers replaced by `mask` again, up to
 * {@link BEARER_MASK_ROUNDS} times; a string that holds one after that becomes the empty string. The result never
 * holds one of `bearers`.
 */
function withoutBearers(text: string, bearers: readonly string[], mask: string): string {
	let result = text;
	for (let round = 0; round < BEARER_MASK_ROUNDS; round++) {
		if (!holdsAny(result, bearers)) return result;
		result = replaceBearers(result, bearers, mask);
	}
	return holdsAny(result, bearers) ? "" : result;
}

/** `text` with no observed bearer left ({@link withoutBearers} with the plain mask). */
function withoutHeldBearers(text: string): string {
	return withoutBearers(text, redactionOrder, currentPlainMask());
}

/** `text` with each observed bearer, longest first, replaced by its alias in `aliases`, or the plain mask. */
function replaceHeldBearers(text: string, aliases: ReadonlyMap<string, string>): string {
	return replaceBearers(text, redactionOrder, currentPlainMask(), aliases);
}

/**
 * `text` with each of `bearers`, such as the bearers an auth broker client has sent, replaced by one mask:
 * {@link AUTH_BROKER_BEARER_REDACTION} unless it holds one of `bearers` or an observed credential-file bearer, else
 * the first alias candidate ({@link bearerAliasCandidates}) that holds none. The result never holds one of `bearers`,
 * also one formed across the mask and the text beside it ({@link withoutBearers}).
 */
export function redactAuthBrokerBearers(text: string, bearers: readonly string[]): string {
	if (!holdsAny(text, bearers)) return text;
	const order = [...bearers].sort((a, b) => b.length - a.length);
	return withoutBearers(text, order, freeAlias([...order, ...redactionOrder]));
}

/**
 * `text` with every observed credential-file bearer replaced by one mask: {@link AUTH_BROKER_BEARER_REDACTION}
 * unless it holds an observed bearer, else the first alias candidate that holds none. The result never holds an
 * observed bearer ({@link withoutHeldBearers}).
 */
export function redactObservedAuthBrokerFileBearers(text: string): string {
	return withoutHeldBearers(text);
}

/**
 * One alias for each observed bearer that `texts` hold, for masking a set of strings that name each other, such as
 * a tool schema's property names and the `required` lists and `$ref` pointers that repeat them. The bearers take
 * aliases in the order they are held in (longest first, then first observed), whatever the order of `texts`. A
 * bearer's alias is the first candidate ({@link bearerAliasCandidates}) that holds no observed bearer, appears in
 * none of `fieldNames` (the field names among `texts`), and no other bearer took: with
 * {@link replaceAuthBrokerFileBearers}, equal strings stay equal, and distinct field names stay distinct, also beside
 * a field already named like a mask. A lone bearer gets {@link AUTH_BROKER_BEARER_REDACTION} unless a field name
 * holds it, so a value masked before the walk and one the walk masks read alike.
 */
export function authBrokerFileBearerAliases(
	texts: readonly string[],
	fieldNames: readonly string[],
): ReadonlyMap<string, string> {
	const aliases = new Map<string, string>();
	const present = redactionOrder.filter(bearer => texts.some(text => text.includes(bearer)));
	if (present.length === 0) return aliases;
	const used = new Set<string>();
	const candidates = bearerAliasCandidates();
	for (const bearer of present) {
		for (let next = candidates.next(); !next.done; next = candidates.next()) {
			const candidate = next.value;
			if (used.has(candidate) || holdsObservedAuthBrokerFileBearer(candidate)) continue;
			if (fieldNames.some(name => name.includes(candidate))) continue;
			used.add(candidate);
			aliases.set(bearer, candidate);
			break;
		}
	}
	return aliases;
}

/**
 * `text` with each observed bearer replaced by its alias in `aliases` ({@link authBrokerFileBearerAliases}), or the
 * plain mask for a bearer it has none for. If a bearer still shows, formed across an alias and the text beside it,
 * the string is masked again ({@link withoutHeldBearers}): the result never holds an observed bearer, though in that
 * case it no longer keeps its aliases.
 */
export function replaceAuthBrokerFileBearers(text: string, aliases: ReadonlyMap<string, string>): string {
	if (!holdsObservedAuthBrokerFileBearer(text)) return text;
	return withoutHeldBearers(replaceHeldBearers(text, aliases));
}
