import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
<<<<<<< HEAD
import { getSecretPlaceholderKeyPath, isEnoent, isProjectTrusted, logger } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
||||||| 571236a1085b
import { getSecretPlaceholderKeyPath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
=======
import { getSecretPlaceholderKeyPath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { readAuthBrokerFileBearers } from "./auth-broker-file-secret";
import { collectEnvSecretValues } from "./env-secrets";
>>>>>>> 899836acd5f0
import { type NamedSecretEntry, type SecretEntry, SecretObfuscator } from "./obfuscator";
import { CREDENTIAL_PATTERNS } from "./patterns";
import { secretEntriesNeedPlaceholderKey } from "./placeholder";
import { globalSecretsFilePath, loadSecretsFile, projectSecretsFilePath } from "./secrets-file";

const PLACEHOLDER_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const cachedPlaceholderKeys = new Map<string, string>();

/**
 * Per-install secret key for the placeholder digest. Persisted under XDG state
 * and never sent to a provider, so model-visible placeholders cannot be reversed
 * by dictionary-hashing candidate secrets. Stable across sessions so persisted
 * transcripts deobfuscate consistently. Defaults to `getSecretPlaceholderKeyPath()`
 * — `$XDG_STATE_HOME/omp/secret-placeholder.key` (or `~/.omp/agent/secret-placeholder.key`
 * without XDG), per docs/secrets.md.
 */
export async function getSecretPlaceholderKey(keyDir?: string): Promise<string> {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;

	const existing = await readPlaceholderKeyFile(keyPath, false);
	if (existing !== undefined) {
		cachedPlaceholderKeys.set(keyPath, existing);
		return existing;
	}

	const generated = crypto.randomBytes(32).toString("base64url");
	await fs.promises.mkdir(path.dirname(keyPath), { recursive: true });
	try {
		await fs.promises.writeFile(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		// Another process won the create race but may still be mid-write: `wx`
		// creates the file empty before the bytes land. Wait for non-empty content
		// instead of caching an empty key (which would be a known, dictionaryable
		// key and would not match tokens other processes persist with the real key).
		const winner = await readPlaceholderKeyFile(keyPath, true);
		if (winner === undefined) {
			throw new Error(`secret placeholder key at ${keyPath} exists but is empty or unreadable`);
		}
		cachedPlaceholderKeys.set(keyPath, winner);
		return winner;
	}
}

/** Return an existing placeholder key for redaction without creating a new key file. */
export async function getExistingSecretPlaceholderKey(keyDir?: string): Promise<string | undefined> {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	// Redaction-only: this key is loaded solely to redact an existing key file from
	// provider-visible tool output, never to mint placeholders. A truncated/corrupt
	// or unreadable key must NOT block startup for replace-only/no-secret sessions —
	// an invalid key is not a usable HMAC anyway, and a tool reading the same file
	// gets the same bytes, so there is nothing sensitive to redact.
	let existing: string | undefined;
	try {
		existing = await readPlaceholderKeyFile(keyPath, true);
	} catch {
		return undefined;
	}
	if (existing !== undefined) cachedPlaceholderKeys.set(keyPath, existing);
	return existing;
}

// Process-stable fallback for the sync lazy path when the key file cannot be
// persisted (e.g. unwritable config root on a headless run). Memoized so
// re-obfuscation within the process stays idempotent; placeholders simply lose
// cross-session stability, matching `defaultPlaceholderKey()` in obfuscator.ts.
let ephemeralSyncPlaceholderKey: string | undefined;

/**
 * Synchronous variant of `getSecretPlaceholderKey` for the lazy key provider
 * `SecretObfuscator` invokes inside its synchronous `obfuscate()` path when a
 * built-in credential-pattern entry first matches session content. Never
 * throws: an unreadable or unwritable key file degrades to a process-ephemeral
 * key (with a warning) instead of breaking the session.
 */
export function getSecretPlaceholderKeySync(keyDir?: string): string {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	try {
		const existing = fs.readFileSync(keyPath, "utf8").trim();
		if (PLACEHOLDER_KEY_RE.test(existing)) {
			cachedPlaceholderKeys.set(keyPath, existing);
			return existing;
		}
	} catch {
		// Missing or unreadable — attempt creation below.
	}
	const generated = crypto.randomBytes(32).toString("base64url");
	try {
		fs.mkdirSync(path.dirname(keyPath), { recursive: true });
		fs.writeFileSync(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			// Another process won the create race; accept its key if valid.
			try {
				const winner = fs.readFileSync(keyPath, "utf8").trim();
				if (PLACEHOLDER_KEY_RE.test(winner)) {
					cachedPlaceholderKeys.set(keyPath, winner);
					return winner;
				}
			} catch {
				// Fall through to the ephemeral key.
			}
		}
		logger.warn("Could not persist secret placeholder key, using a process-ephemeral key", {
			path: keyPath,
			error: String(err),
		});
		ephemeralSyncPlaceholderKey ??= crypto.randomBytes(32).toString("base64url");
		return ephemeralSyncPlaceholderKey;
	}
}

/** Read and validate the key file, optionally retrying briefly until a valid key lands. */
async function readPlaceholderKeyFile(keyPath: string, retry: boolean): Promise<string | undefined> {
	const attempts = retry ? 50 : 1;
	let invalidValue: string | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) await Bun.sleep(10);
		try {
			const value = (await Bun.file(keyPath).text()).trim();
			if (PLACEHOLDER_KEY_RE.test(value)) return value;
			if (value.length > 0) invalidValue = value;
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}
	}
	if (invalidValue !== undefined) {
		throw new Error(`secret placeholder key at ${keyPath} is invalid`);
	}
	return undefined;
}

export * from "./detect";
export * from "./id";
export {
	deobfuscateToolArguments,
	obfuscateMessages,
	obfuscateProviderContext,
	obfuscateToolResult,
	obfuscateToolArguments,
	redactToolResult,
	type ToolDetailsRedaction,
} from "./message-transform";
export { type NamedSecretEntry, type SecretEntry, SecretObfuscator, type SecretPlaceholderInfo } from "./obfuscator";
export * from "./patterns";
export { secretEntriesNeedPlaceholderKey, secretEntryNeedsPlaceholderKey } from "./placeholder";
export * from "./store";

/**
 * Load secrets from project-local and global secrets.yml files: the project file of `cwd`, and that of each
 * of `extraProjectDirs` (each directory read once). Project-local entries override global entries with
 * matching content, and the entries of `cwd`'s project those of the other projects.
 */
<<<<<<< HEAD
export async function loadSecrets(cwd: string, agentDir: string): Promise<SecretEntry[]> {
	const projectPath = path.join(cwd, ".omp", "secrets.yml");
	const globalPath = path.join(agentDir, "secrets.yml");

	const globalEntries = await loadSecretsFile(globalPath);
	const projectEntries = isProjectTrusted() ? await loadSecretsFile(projectPath) : [];
||||||| 571236a1085b
export async function loadSecrets(cwd: string, agentDir: string): Promise<SecretEntry[]> {
	const projectPath = path.join(cwd, ".omp", "secrets.yml");
	const globalPath = path.join(agentDir, "secrets.yml");

	const globalEntries = await loadSecretsFile(globalPath);
	const projectEntries = await loadSecretsFile(projectPath);
=======
export async function loadSecrets(
	cwd: string,
	agentDir: string,
	extraProjectDirs: readonly string[] = [],
): Promise<SecretEntry[]> {
	const globalEntries = await loadSecretsFile(globalSecretsFilePath(agentDir));
	// `cwd`'s project first, whole; each other project adds only the contents no project before it holds.
	const projectEntries: SecretEntry[] = [];
	const projectContents = new Set<string>();
	const read = new Set<string>();
	for (const dir of [cwd, ...extraProjectDirs]) {
		const resolved = path.resolve(dir);
		if (read.has(resolved)) continue;
		read.add(resolved);
		const entries = await loadSecretsFile(projectSecretsFilePath(resolved));
		for (const entry of entries) {
			if (!projectContents.has(entry.content)) projectEntries.push(entry);
		}
		for (const entry of entries) projectContents.add(entry.content);
	}
>>>>>>> 899836acd5f0

	if (globalEntries.length === 0) return projectEntries;
	if (projectEntries.length === 0) return globalEntries;

	// Merge: project overrides global by content match
	return [...globalEntries.filter(e => !projectContents.has(e.content)), ...projectEntries];
}

/** Collect secret environment values, including observed broker credential-file bearers. */
export function collectEnvSecrets(): SecretEntry[] {
	const secrets = collectEnvSecretValues(process.env).map(({ value }): SecretEntry => ({
		type: "plain",
		content: value,
		mode: "obfuscate",
	}));
	for (const bearer of readAuthBrokerFileBearers())
		secrets.push({ type: "plain", content: bearer, mode: "obfuscate" });
	return secrets;
}

/**
 * Built-in entries covering the credential-shaped tokens declared in
 * `patterns.ts` (GitHub/GitLab/OpenAI-style API keys and other vendor-prefixed
 * credentials) that are NOT configured via secrets.yml or the environment. Without
 * these, such a token in a tool result falls through to pi-ai's irreversible
 * provider-boundary redaction (`[openai_token_redacted]`); the model then echoes
 * that placeholder into edit-tool `old_string`, which can never match the real
 * bytes on disk (issue #6968). Routing the same shapes through the obfuscator
 * mints reversible keyed placeholders that `deobfuscateToolArguments` restores
 * before tool execution, keeping exact-match edits working while the credential
 * bytes still never reach the provider. Unlike the pi-ai redaction there is no
 * entropy gate here — a false positive only over-obfuscates, which stays
 * transparent because the round trip is lossless.
 */
export function builtinCredentialSecretEntries(): SecretEntry[] {
	return CREDENTIAL_PATTERNS.map(pattern => ({
		type: "regex",
		content: pattern.source,
		flags: pattern.flags,
		mode: "obfuscate",
		friendlyName: pattern.name,
		literalPrefixes: pattern.literalPrefixes,
	}));
}

export interface BuildSecretObfuscatorOptions {
	cwd: string;
	agentDir: string;
	/** Explicit agent directory for the placeholder key; otherwise use the default state directory. */
	keyDir?: string;
	includeScanner: boolean;
	/** Only secrets the user has introduced in this session. */
	namedSecrets?: readonly NamedSecretEntry[];
	extraProjectDirs?: readonly string[];
}

/**
 * Build a session's obfuscator without loading unauthorized named secrets. Explicit
 * entries needing stable tokens force key creation; built-in patterns resolve it lazily.
 */
export async function buildSecretObfuscator({
	cwd,
	agentDir,
	keyDir,
	includeScanner,
	namedSecrets,
	extraProjectDirs,
}: BuildSecretObfuscatorOptions): Promise<SecretObfuscator | undefined> {
	const entries = includeScanner ? collectEnvSecrets() : [];
	if (includeScanner)
		entries.push(...(await logger.time("loadSecrets", loadSecrets, cwd, agentDir, extraProjectDirs)));
	const placeholderKey =
		namedSecrets?.length || secretEntriesNeedPlaceholderKey(entries)
			? await getSecretPlaceholderKey(keyDir)
			: await getExistingSecretPlaceholderKey(keyDir);
	if (includeScanner) entries.push(...builtinCredentialSecretEntries());
	else if (entries.length === 0 && !namedSecrets?.length && placeholderKey !== undefined) {
		entries.push({ type: "plain", mode: "replace", content: placeholderKey });
	}

	if (entries.length === 0 && !namedSecrets?.length) return undefined;
	const obfuscator = new SecretObfuscator(
		entries,
		placeholderKey ?? (() => getSecretPlaceholderKeySync(keyDir)),
		includeScanner ? readAuthBrokerFileBearers : undefined,
	);
	for (const entry of namedSecrets ?? []) obfuscator.registerNamedSecret(entry.id, entry.value, entry);
	return obfuscator;
}
