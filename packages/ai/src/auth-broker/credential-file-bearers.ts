import * as fs from "node:fs";
import * as path from "node:path";

export const AUTH_BROKER_TOKEN_FILE_ENV = "OMP_AUTH_BROKER_TOKEN_FILE";
export const AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES = 1024 * 1024;
/**
 * The shortest bearer a credential file may hold. The coding agent's maskers (session store,
 * provider obfuscator, stream redactor) hold no value shorter than this.
 */
export const AUTH_BROKER_BEARER_MIN_LENGTH = 8;
/** What an observed file bearer becomes in a provider request, and any bearer in a broker client error. */
export const AUTH_BROKER_BEARER_REDACTION = "[auth_broker_token_redacted]";

// Discovery and the outbound maskers can see different rotations. Keep the
// values for each credential path in memory for the life of the process.
const observed = new Map<string, Set<string>>();
/** Every observed bearer, longest first, so a bearer that contains another is replaced whole. */
let redactionOrder: readonly string[] = [];

export function observeAuthBrokerFileBearer(file: string, bearer: string): void {
	const key = path.resolve(file);
	let bearers = observed.get(key);
	if (bearers === undefined) {
		bearers = new Set();
		observed.set(key, bearers);
	}
	if (bearers.has(bearer)) return;
	bearers.add(bearer);
	if (!redactionOrder.includes(bearer))
		redactionOrder = [...redactionOrder, bearer].sort((a, b) => b.length - a.length);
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

/** `text` with every observed credential-file bearer replaced by {@link AUTH_BROKER_BEARER_REDACTION}. */
export function redactObservedAuthBrokerFileBearers(text: string): string {
	let result = text;
	for (const bearer of redactionOrder) {
		if (result.includes(bearer)) result = result.replaceAll(bearer, AUTH_BROKER_BEARER_REDACTION);
	}
	return result;
}
