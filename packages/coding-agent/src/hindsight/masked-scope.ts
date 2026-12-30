/**
 * The form a resume record stores a Hindsight scope in when the session store mask holds a value the scope itself
 * holds: a marker of an HMAC-SHA-256 of the whole scope, under a key of this user's own. Entry masking leaves an entry's
 * encoded text as it is, so a record built from entries would otherwise store the scope the mask holds. Without the key
 * nobody can test a guess of a scope against a marker, and two scopes never share one: a resume with the key still
 * finds the state of the scope it asks for ({@link withHindsightScope}). A reader with another key, or none (another
 * host), cannot resolve a marker, so the memory transcript refuses a record that holds one it cannot resolve and the
 * session is read whole instead.
 */
import { createHmac, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, Settings } from "../config/settings";
import type { SessionEntry } from "../session/session-entries";
import { rememberStoredSessionLine, storedSessionLine } from "../session/session-entry-ranges";
import { HINDSIGHT_APPEND_ENTRY_TYPE, HINDSIGHT_APPEND_PENDING_ENTRY_TYPE } from "./append-entry";
import {
	fromCodes,
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	isCodes,
	toCodes,
} from "./retain-entry";

/** The shape of a session store marker, which a session's own scope never holds: the stored form is never read as one. */
const MASKED_SCOPE_PREFIX = "[REDACTED:hindsight-scope#";
/** A marker: the key's id (16 hex digits), then the scope's HMAC (64 hex digits). */
const MASKED_SCOPE = /^\[REDACTED:hindsight-scope#([0-9a-f]{16}):([0-9a-f]{64})\]$/;

/** The key file, in the agent directory beside the user's other credentials. */
export const HINDSIGHT_SCOPE_KEY_FILE = "hindsight-scope.key";
/** A marker's start as a stored state spells a scope, in the UTF-16 codes of {@link toCodes}. */
const MASKED_SCOPE_PREFIX_CODES = toCodes(MASKED_SCOPE_PREFIX).join(",");
/** What each HMAC is taken over before the scope: no other HMAC of the same scope is read as a marker. */
const SCOPE_CONTEXT = "omp.resume-record.hindsight-scope\u0000";
/** What the key's id is an HMAC of: the id names the key, and tells nothing of it. */
const KEY_ID_CONTEXT = "omp.resume-record.hindsight-scope-key-id";

const SCOPED_ENTRY_TYPES: ReadonlySet<string> = new Set([
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	HINDSIGHT_APPEND_ENTRY_TYPE,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
]);

interface ScopeKey {
	readonly key: Buffer;
	readonly id: string;
	/** The file the key was read from, as it was then: device, inode, size and change times. */
	readonly stamp: string;
}

/**
 * Keys read or made, by file, each with the file's stamp when it was read. Each use stats the file and reads it again
 * where the stamp differs or the file is gone: a key replaced or removed under a live process is honoured from its
 * next use, not only from the next start.
 */
const keys = new Map<string, ScopeKey>();

/** The key file of the agent directory the settings name, or of the default agent directory without settings. */
export function hindsightScopeKeyPath(): string {
	const agentDir = isSettingsInitialized() ? Settings.instance.getAgentDir() : getAgentDir();
	return path.join(agentDir, HINDSIGHT_SCOPE_KEY_FILE);
}

function scopeKeyOf(key: Buffer, stamp: string): ScopeKey {
	return { key, id: createHmac("sha256", key).update(KEY_ID_CONTEXT).digest("hex").slice(0, 16), stamp };
}

/** The key in `file` as the file is now; undefined where there is none or it is not a key (64 hex digits). */
function readScopeKey(file: string): ScopeKey | undefined {
	let stamp: string;
	try {
		const stat = fs.statSync(file);
		stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
	} catch (error) {
		keys.delete(file);
		if (!isEnoent(error)) logger.warn("Hindsight scope key unreadable", { path: file, error: String(error) });
		return undefined;
	}
	const known = keys.get(file);
	if (known?.stamp === stamp) return known;
	keys.delete(file);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8").trim();
	} catch (error) {
		if (!isEnoent(error)) logger.warn("Hindsight scope key unreadable", { path: file, error: String(error) });
		return undefined;
	}
	if (!/^[0-9a-f]{64}$/.test(text)) {
		logger.warn("Hindsight scope key malformed", { path: file });
		return undefined;
	}
	const key = scopeKeyOf(Buffer.from(text, "hex"), stamp);
	keys.set(file, key);
	return key;
}

/**
 * The key in `file`, made (mode 0600) if there is none. A new key is written whole to a file of its own and then
 * linked to `file`, so a process that reads `file` reads a whole key, and of two processes making one, both use the
 * first linked. Undefined where neither works: a scope only the mask holds is then stored unmasked, which the
 * record's literal search finds, and a scope that must stay masked leaves the record out.
 */
function scopeKeyMadeOnNeed(file: string): ScopeKey | undefined {
	const existing = readScopeKey(file);
	if (existing) return existing;
	const draft = `${file}.${process.pid}.${randomBytes(6).toString("hex")}`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.writeFileSync(draft, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
		try {
			fs.linkSync(draft, file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	} catch (error) {
		logger.warn("Hindsight scope key not made", { path: file, error: String(error) });
	} finally {
		fs.rmSync(draft, { force: true });
	}
	return readScopeKey(file);
}

function markerOf(key: ScopeKey, scope: string): string {
	return `${MASKED_SCOPE_PREFIX}${key.id}:${createHmac("sha256", key.key).update(`${SCOPE_CONTEXT}${scope}`).digest("hex")}]`;
}

/**
 * The stored form of `scope` under this user's key, which holds no part of it and names no other scope; the key is
 * made on this first need. Undefined where no key can be read or made.
 */
export function maskedScopeOf(scope: string): string | undefined {
	const key = scopeKeyMadeOnNeed(hindsightScopeKeyPath());
	return key && markerOf(key, scope);
}

/**
 * The stored forms of `scopes` under this user's key, each to its scope; undefined where there is no key. Never makes
 * a key: with none, no stored form is this user's to resolve.
 */
export function maskedScopeForms(scopes: Iterable<string>): Map<string, string> | undefined {
	const key = readScopeKey(hindsightScopeKeyPath());
	if (!key) return undefined;
	const forms = new Map<string, string>();
	for (const scope of scopes) if (!isMaskedScope(scope)) forms.set(markerOf(key, scope), scope);
	return forms;
}

/**
 * Whether `text` is in a stored form's place: it starts as a marker does, which no scope of a session's own does. It
 * need not be of this key, nor of this form ({@link maskedScopesResolvable}).
 */
export function isMaskedScope(text: string): boolean {
	return text.startsWith(MASKED_SCOPE_PREFIX);
}

/**
 * Whether `text` spells a masked form anywhere: as text, or as the UTF-16 codes a stored state spells a scope in
 * ({@link toCodes}), which no search of a state's own fields reads for a state shape this build does not know.
 */
export function maskedScopeSpelled(text: string): boolean {
	return text.includes(MASKED_SCOPE_PREFIX) || text.includes(MASKED_SCOPE_PREFIX_CODES);
}

/**
 * Whether this user's key resolves each of `markers`: every one is a marker of this key. False where any is of another
 * key or of another form (an older unkeyed digest), or there is no key; true for none. Never makes a key.
 */
export function maskedScopesResolvable(markers: Iterable<string>): boolean {
	let id: string | undefined;
	for (const marker of markers) {
		id ??= readScopeKey(hindsightScopeKeyPath())?.id ?? "";
		if (id === "" || MASKED_SCOPE.exec(marker)?.[1] !== id) return false;
	}
	return true;
}

/** The scope `entry` names, when it is a Hindsight record of a scope; undefined for any other entry. */
export function hindsightScopeOf(entry: SessionEntry): string | undefined {
	if (entry.type !== "custom" || !SCOPED_ENTRY_TYPES.has(entry.customType) || !isRecord(entry.data)) return undefined;
	const { scope, scopeCodes } = entry.data;
	if (isCodes(scopeCodes)) return fromCodes(scopeCodes);
	// A `last-turn` marker of an older session carries its scope as text alone.
	return entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE && typeof scope === "string" ? scope : undefined;
}

/**
 * `entry` naming `scope` in place of the scope it names, in every spelling its own format holds; `entry` itself when
 * it names none. The entry's other fields, and the stored line it was read from, are kept as they are.
 */
export function withHindsightScope(entry: SessionEntry, scope: string): SessionEntry {
	if (entry.type !== "custom" || !isRecord(entry.data)) return entry;
	const data: Record<string, unknown> = { ...entry.data };
	let changed = false;
	if (isCodes(data.scopeCodes)) {
		data.scopeCodes = toCodes(scope);
		changed = true;
	}
	if (entry.customType === HINDSIGHT_RETAIN_ENTRY_TYPE && typeof data.scope === "string") {
		data.scope = scope;
		changed = true;
	}
	if (!changed) return entry;
	const copy: SessionEntry = { ...entry, data };
	const line = storedSessionLine(entry);
	if (line) rememberStoredSessionLine(copy, line);
	return copy;
}
