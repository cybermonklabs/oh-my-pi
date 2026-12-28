/**
 * Broker-aware auth-storage discovery used by both the coding-agent runtime and
 * the catalog model generator. Keeps the precedence logic (env → config.yml/config.yaml →
 * token file → local SQLite) in one place so build-time tooling sees the same
 * credentials as the TUI.
 *
 * Under the test runtime a broker resolves only when the test declared it through
 * {@link allowAuthBrokerForTests}.
 */
import { constants } from "node:fs";
import * as fs from "@oh-my-pi/pi-utils/fs-promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import {
	$env,
	$envExact,
	getAgentDbPath,
	getAgentDir,
	getAuthBrokerSnapshotCachePath,
	getConfigRootDir,
	isBunTestRuntime,
	isEnoent,
	isRetryableStatus,
	logger,
	MAIN_CONFIG_FILENAMES,
	parseFlag,
} from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import {
	type AuthAccountPolicies,
	type AuthCredentialStore,
	AuthStorage,
	type AuthStorageOptions,
	DEFAULT_USAGE_RESERVE_PCT,
	SqliteAuthCredentialStore,
} from "../auth-storage";
import type { CredentialEncryption } from "../auth/sqlite-credential-store";
import * as AIError from "../error";
import { AuthBrokerClient, type FetchSnapshotResult } from "./client";
import {
	AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES,
	AUTH_BROKER_TOKEN_FILE_ENV,
	observeAuthBrokerFileBearer,
} from "./credential-file-bearers";
import { HybridAuthCredentialStore } from "./hybrid-store";
import { type AuthBrokerAccountPool, type AuthBrokerProviderPool, RemoteAuthCredentialStore } from "./remote-store";
import { readAuthBrokerSnapshotCache, scheduleAuthBrokerSnapshotCacheWrite } from "./snapshot-cache";
import { DEFAULT_SNAPSHOT_CACHE_TTL_MS, type SnapshotResponse } from "./types";

export interface AuthBrokerClientConfig {
	url: string;
	token: string;
	/** Absolute private file to reopen when this client authorizes a request. */
	credentialFile?: string;
}

/** Keep malformed credential diagnostics safe to print before masking starts. */
export class AuthBrokerCredentialFileError extends AIError.ConfigurationError {
	constructor(reason: string) {
		super(`${AUTH_BROKER_TOKEN_FILE_ENV} ${reason}.`);
	}
}

/** The path named one file at its link check and another at its open: a replacement landed between them. */
class AuthBrokerCredentialFileReplacedError extends AuthBrokerCredentialFileError {
	constructor() {
		super("must name a regular file");
	}
}

/** Values from one already-loaded main config, before environment and command resolution. */
export interface PersistedAuthSettings {
	url?: string;
	token?: string;
	accountPolicies?: unknown;
	usageReservePct?: unknown;
	encrypt?: boolean;
}

interface AuthSettingsSource {
	agentDir?: string;
	/** A supplied snapshot, including an empty one, skips main config discovery. */
	persistedSettings?: PersistedAuthSettings;
}

export interface ResolveAuthBrokerConfigOptions extends AuthSettingsSource {
	configValueResolver?: (config: string) => Promise<string | undefined>;
}

export interface DiscoverAuthStorageOptions extends ResolveAuthBrokerConfigOptions {
	cachePath?: string;
	sourceLabel?: string;
	/** Programmatic pool for SDK hosts. Takes precedence over the environment file. */
	accountPool?: AuthBrokerAccountPool;
	accountPolicies?: AuthAccountPolicies;
	authStorageOptions?: Omit<AuthStorageOptions, "accountPolicies" | "configValueResolver" | "sourceLabel">;
	/**
	 * Without a usable snapshot cache, retry a broker that is restarting or
	 * briefly unreachable for up to 30 s (default `true`). A host with a user
	 * waiting on it passes `false` to fail at once.
	 */
	retryUnreachableBroker?: boolean;
	/**
	 * Called after each failed attempt at the initial snapshot that startup will
	 * retry, so a CLI can tell its user it is waiting on the broker.
	 */
	onBrokerRetry?: (retry: AuthBrokerStartupRetry) => void;
}

/** A failed attempt at the initial snapshot that startup retries. */
export interface AuthBrokerStartupRetry {
	url: string;
	error: AIError.AuthBrokerError;
	/** Wait before the next attempt. */
	delayMs: number;
	/** How long startup retries in total before failing. */
	budgetMs: number;
}

/** Path to the local bearer token file. Created by `omp auth-broker token`. */
export function getAuthBrokerTokenFilePath(): string {
	return path.join(getConfigRootDir(), "auth-broker.token");
}

/**
 * Live declarations made through {@link allowAuthBrokerForTests}, counted per origin, so a
 * broker stays declared until every declaration of it is withdrawn.
 */
const testBrokerDeclarations = new Map<string, number>();
/** Bumped by every declaration and withdrawal; see {@link getAuthBrokerDeclarationGeneration}. */
let testBrokerDeclarationGeneration = 0;

/**
 * Let this test process connect to an auth broker it set up itself.
 *
 * Under the test runtime {@link resolveAuthBrokerConfig} resolves a broker only when its
 * origin was declared here, and resolves none while nothing is declared. A test inherits
 * `OMP_AUTH_BROKER_URL` and `OMP_AUTH_BROKER_TOKEN` from the developer's shell, and reads
 * the developer's own `config.yml` and token file. They name the developer's real broker,
 * so without this a test that only inherits them reads that broker's credentials, writes
 * its own fixtures into it and reports usage to it, all with the developer's token. The
 * declaration lives in this process: a child does not inherit it.
 *
 * @param broker URL of the broker; only its origin counts.
 * @returns a handle that withdraws this declaration when disposed. The broker stays
 *   declared while another declaration of it is still live.
 * @throws outside the test runtime.
 */
export function allowAuthBrokerForTests(broker: string | URL): Disposable {
	if (!isBunTestRuntime()) throw new Error("allowAuthBrokerForTests is test-only");
	const { origin } = new URL(broker);
	testBrokerDeclarations.set(origin, (testBrokerDeclarations.get(origin) ?? 0) + 1);
	testBrokerDeclarationGeneration++;
	let withdrawn = false;
	return {
		[Symbol.dispose]() {
			if (withdrawn) return;
			withdrawn = true;
			const remaining = (testBrokerDeclarations.get(origin) ?? 1) - 1;
			if (remaining > 0) testBrokerDeclarations.set(origin, remaining);
			else testBrokerDeclarations.delete(origin);
			testBrokerDeclarationGeneration++;
		},
	};
}

/**
 * Changes whenever this test process declares or withdraws a broker through
 * {@link allowAuthBrokerForTests}; it stays 0 outside the test runtime.
 *
 * {@link resolveAuthBrokerConfig} decides from the declarations live while it runs, so a
 * memo of its result must key on this value too. Without it a memo would keep handing out
 * a broker after the test withdrew it, and keep refusing one the test declared later. A
 * generation rather than the set of declared origins, because a lookup refused while a
 * withdrawal raced it must not come back when the same broker is declared again.
 */
export function getAuthBrokerDeclarationGeneration(): number {
	return testBrokerDeclarationGeneration;
}

/** Whether `url` is a broker this test process declared through {@link allowAuthBrokerForTests}. */
function isDeclaredTestBroker(url: string): boolean {
	let origin: string;
	try {
		origin = new URL(url).origin;
	} catch {
		return false;
	}
	return testBrokerDeclarations.has(origin);
}

/**
 * Default resolver for config values: checks `process.env` first, then treats
 * the value as a literal. Does NOT execute `!command` syntax; such values are
 * left unresolved so the caller can fall back to the token file.
 */
async function defaultResolveConfigValue(config: string): Promise<string | undefined> {
	if (config.startsWith("!")) return undefined;
	const envValue = $envExact(config);
	return envValue || config;
}

async function readTokenFile(): Promise<string | null> {
	try {
		const raw = await fs.readFile(getAuthBrokerTokenFilePath(), "utf8");
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch (err) {
		if (isEnoent(err)) return null;
		logger.warn("auth-broker token file unreadable", { error: String(err) });
		return null;
	}
}

async function readBrokerCredentialFile(file: string): Promise<AuthBrokerClientConfig> {
	// Without O_NOFOLLOW the path is checked with lstat before it is opened, and an atomic replacement,
	// which is how the credential rotates, can land between the two. Read it again; a path that keeps
	// changing fails as before.
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await readBrokerCredentialFileOnce(file);
		} catch (error) {
			if (!(error instanceof AuthBrokerCredentialFileReplacedError) || attempt >= 3) throw error;
		}
	}
}

async function readBrokerCredentialFileOnce(file: string): Promise<AuthBrokerClientConfig> {
	if (!path.isAbsolute(file)) {
		throw new AuthBrokerCredentialFileError("must be an absolute path");
	}
	try {
		const noFollow = constants.O_NOFOLLOW ?? 0;
		const before = noFollow === 0 ? await fs.lstat(file, { bigint: true }) : undefined;
		if (before && !before.isFile()) throw new AuthBrokerCredentialFileError("must name a regular file");
		const handle = await fs.open(file, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = await handle.stat({ bigint: true });
			const uid = process.getuid?.();
			if (!stat.isFile()) throw new AuthBrokerCredentialFileError("must name a regular file");
			if (before && (before.dev !== stat.dev || before.ino !== stat.ino)) {
				throw new AuthBrokerCredentialFileReplacedError();
			}
			if (uid !== undefined && stat.uid !== BigInt(uid)) {
				throw new AuthBrokerCredentialFileError("must be owned by the client user");
			}
			if (uid !== undefined && (stat.mode & 0o077n) !== 0n) {
				throw new AuthBrokerCredentialFileError("must not grant any permission to group or other users");
			}
			if (stat.size > AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES) {
				throw new AuthBrokerCredentialFileError("must be at most 1 MiB");
			}
			// Read one byte beyond the stat size to detect growth without an unbounded read.
			const buffer = Buffer.allocUnsafe(Number(stat.size) + 1);
			let length = 0;
			while (length < buffer.length) {
				const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
				if (bytesRead === 0) break;
				length += bytesRead;
			}
			if (length === buffer.length) {
				throw new AuthBrokerCredentialFileError("must not grow while it is read");
			}
			const text = buffer.toString("utf8", 0, length);
			let value: unknown;
			try {
				value = JSON.parse(text);
			} catch {
				throw new AuthBrokerCredentialFileError("must contain valid JSON");
			}
			if (typeof value !== "object" || value === null || Array.isArray(value)) {
				throw new AuthBrokerCredentialFileError("must contain a JSON object with url and token fields");
			}
			const { url, token } = value as Record<string, unknown>;
			if (typeof token !== "string" || !token || /[^!-~]/.test(token)) {
				throw new AuthBrokerCredentialFileError(
					"must contain a nonempty bearer token without spaces or control characters",
				);
			}
			if (typeof url !== "string") {
				throw new AuthBrokerCredentialFileError("must contain a valid HTTP(S) URL without a query or fragment");
			}
			let target: URL;
			try {
				target = new URL(url);
			} catch {
				throw new AuthBrokerCredentialFileError("must contain a valid HTTP(S) URL without a query or fragment");
			}
			if (
				(target.protocol !== "http:" && target.protocol !== "https:") ||
				target.username ||
				target.password ||
				/[?#]/.test(url)
			) {
				throw new AuthBrokerCredentialFileError(
					"must contain a valid HTTP(S) URL without embedded credentials, a query or fragment",
				);
			}
			return { url: target.href.replace(/\/+$/, ""), token, credentialFile: file };
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof AuthBrokerCredentialFileError) throw error;
		const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
		if (code === "ENOENT") throw new AuthBrokerCredentialFileError("does not name an existing file");
		if (code === "ELOOP") throw new AuthBrokerCredentialFileError("must not name a symbolic link");
		throw new AuthBrokerCredentialFileError("could not be read");
	}
}

/**
 * Attach a client to this broker URL for its entire lifetime, while allowing its bearer to rotate.
 * A file-backed client reads its credential file before each authenticated request.
 */
export function createAuthBrokerClient(config: AuthBrokerClientConfig): AuthBrokerClient {
	const { url, token, credentialFile } = config;
	if (credentialFile === undefined) return new AuthBrokerClient({ url, token });
	// Compared, and sent to, as the file's URL is: parsed, with trailing slashes trimmed.
	const pinnedUrl = URL.canParse(url) ? new URL(url).href.replace(/\/+$/, "") : url;
	return new AuthBrokerClient({
		url: pinnedUrl,
		token: async () => {
			const current = await readBrokerCredentialFile(credentialFile);
			if (current.url !== pinnedUrl) {
				throw new AuthBrokerCredentialFileError("changed its broker URL; restart to use the new broker");
			}
			observeAuthBrokerFileBearer(credentialFile, current.token);
			return current.token;
		},
	});
}

type ReadAuthSettings = () => Promise<PersistedAuthSettings>;

function authSettingsReader({ agentDir, persistedSettings }: AuthSettingsSource): ReadAuthSettings {
	let loaded = persistedSettings === undefined ? undefined : Promise.resolve(persistedSettings);
	return () => (loaded ??= readConfigYaml(agentDir ?? getAgentDir()));
}

/**
 * Resolve a dotted config key (e.g. `auth.broker.url`) against a parsed YAML
 * record, accepting both nested form (`auth: { broker: { url } }`) and the
 * legacy flat literal-dot key (`"auth.broker.url": ...`). Nested wins when both
 * are present.
 */
function readDottedValue(record: Record<string, unknown>, dottedKey: string): unknown {
	let current: unknown = record;
	for (const segment of dottedKey.split(".")) {
		if (current === null || typeof current !== "object" || Array.isArray(current)) return record[dottedKey];
		const currentRecord = current as Record<string, unknown>;
		if (!Object.hasOwn(currentRecord, segment)) return record[dottedKey];
		current = currentRecord[segment];
	}
	return current;
}

function readDottedString(record: Record<string, unknown>, dottedKey: string): string | undefined {
	const value = readDottedValue(record, dottedKey);
	return typeof value === "string" ? value : undefined;
}

/** Extract auth values with main-config precedence, not the effective Settings layer. */
export function readPersistedAuthSettings(record: Readonly<Record<string, unknown>>): PersistedAuthSettings {
	const encrypt = readDottedValue(record, "auth.encrypt");
	return {
		url: readDottedString(record, "auth.broker.url"),
		token: readDottedString(record, "auth.broker.token"),
		accountPolicies: readDottedValue(record, "auth.accountPolicies"),
		usageReservePct: readDottedValue(record, "retry.usageReservePct"),
		encrypt: typeof encrypt === "boolean" ? encrypt : undefined,
	};
}

function parseAuthAccountPolicies(value: unknown): AuthAccountPolicies {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		throw new AIError.ConfigurationError("auth.accountPolicies must be an array");
	}

	return value.map((entry, index) => {
		const path = `auth.accountPolicies[${index}]`;
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
			throw new AIError.ConfigurationError(`${path} must be an object`);
		}
		const policy = entry as Record<string, unknown>;
		const unknownPolicyFields = Object.keys(policy).filter(
			key =>
				key !== "provider" &&
				key !== "account" &&
				key !== "priority" &&
				key !== "reservePct" &&
				key !== "reclaimAbovePct",
		);
		if (unknownPolicyFields.length > 0) {
			throw new AIError.ConfigurationError(`${path} has unknown fields: ${unknownPolicyFields.join(", ")}`);
		}
		const provider = policy.provider;
		if (typeof provider !== "string" || provider.length === 0) {
			throw new AIError.ConfigurationError(`${path}.provider must be a non-empty string`);
		}
		if (provider.trim() !== provider) {
			throw new AIError.ConfigurationError(`${path}.provider must not contain surrounding whitespace`);
		}
		if (policy.account === null || typeof policy.account !== "object" || Array.isArray(policy.account)) {
			throw new AIError.ConfigurationError(`${path}.account must be an object`);
		}

		const accountPath = `${path}.account`;
		const rawAccount = policy.account as Record<string, unknown>;
		const selectorFields = ["email", "accountId", "projectId", "orgId"] as const;
		const baseIdentityFields = ["email", "accountId", "projectId"] as const;
		const unknownAccountFields = Object.keys(rawAccount).filter(
			key => !selectorFields.includes(key as (typeof selectorFields)[number]),
		);
		if (unknownAccountFields.length > 0) {
			throw new AIError.ConfigurationError(`${accountPath} has unknown fields: ${unknownAccountFields.join(", ")}`);
		}
		for (const field of selectorFields) {
			const fieldValue = rawAccount[field];
			if (fieldValue !== undefined && (typeof fieldValue !== "string" || fieldValue.length === 0)) {
				throw new AIError.ConfigurationError(`${accountPath}.${field} must be a non-empty string`);
			}
		}
		if (!baseIdentityFields.some(field => rawAccount[field] !== undefined)) {
			throw new AIError.ConfigurationError(
				`${accountPath} must include at least one of email, accountId, or projectId`,
			);
		}
		if (policy.priority !== undefined && (typeof policy.priority !== "number" || !Number.isFinite(policy.priority))) {
			throw new AIError.ConfigurationError(`${path}.priority must be a finite number`);
		}
		if (
			policy.reservePct !== undefined &&
			(typeof policy.reservePct !== "number" ||
				!Number.isFinite(policy.reservePct) ||
				policy.reservePct < 0 ||
				policy.reservePct > 100)
		) {
			throw new AIError.ConfigurationError(`${path}.reservePct must be between 0 and 100`);
		}
		if (
			policy.reclaimAbovePct !== undefined &&
			(typeof policy.reclaimAbovePct !== "number" || !Number.isFinite(policy.reclaimAbovePct))
		) {
			throw new AIError.ConfigurationError(`${path}.reclaimAbovePct must be a finite number`);
		}

		return {
			provider,
			account: {
				...(typeof rawAccount.email === "string" ? { email: rawAccount.email } : {}),
				...(typeof rawAccount.accountId === "string" ? { accountId: rawAccount.accountId } : {}),
				...(typeof rawAccount.projectId === "string" ? { projectId: rawAccount.projectId } : {}),
				...(typeof rawAccount.orgId === "string" ? { orgId: rawAccount.orgId } : {}),
			},
			...(typeof policy.priority === "number" ? { priority: policy.priority } : {}),
			...(typeof policy.reservePct === "number" ? { reservePct: policy.reservePct } : {}),
			...(typeof policy.reclaimAbovePct === "number" ? { reclaimAbovePct: policy.reclaimAbovePct } : {}),
		};
	});
}

function parseUsageReservePct(value: unknown): number {
	const reservePct = value === undefined ? DEFAULT_USAGE_RESERVE_PCT : value;
	if (typeof reservePct !== "number" || !Number.isFinite(reservePct)) {
		throw new AIError.ConfigurationError("retry.usageReservePct must be a finite number");
	}
	return reservePct;
}

async function readConfigYaml(agentDir: string): Promise<PersistedAuthSettings> {
	for (const filename of MAIN_CONFIG_FILENAMES) {
		const configPath = path.join(agentDir, filename);
		let raw: string;
		try {
			raw = await fs.readFile(configPath, "utf8");
		} catch (error) {
			if (isEnoent(error)) continue;
			throw new AIError.ConfigurationError(`Unable to read ${configPath}: ${String(error)}`);
		}

		let parsed: unknown;
		try {
			parsed = YAML.parse(raw);
		} catch (error) {
			throw new AIError.ConfigurationError(`${configPath} contains invalid YAML: ${String(error)}`);
		}
		// An empty or comment-only file parses to null: no settings, not a malformed config.
		if (parsed === null || parsed === undefined) return {};
		if (typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new AIError.ConfigurationError(`${configPath} must contain a YAML object`);
		}
		return readPersistedAuthSettings(parsed as Record<string, unknown>);
	}
	return {};
}

export interface AuthAccountPolicyConfig {
	accountPolicies: AuthAccountPolicies;
	defaultReservePct: number;
}

export interface LoadAuthAccountPolicyConfigOptions extends AuthSettingsSource {
	accountPolicies?: unknown;
	usageReservePct?: unknown;
}

/** Load and strictly validate account-selection policy configuration, with main-config fallback. */
export function loadAuthAccountPolicyConfig(
	options: LoadAuthAccountPolicyConfigOptions = {},
): Promise<AuthAccountPolicyConfig> {
	return resolveAccountPolicies(authSettingsReader(options), options.accountPolicies, options.usageReservePct);
}

async function resolveAccountPolicies(
	readConfig: ReadAuthSettings,
	accountPolicies: unknown,
	usageReservePct: unknown,
): Promise<AuthAccountPolicyConfig> {
	const snapshot = accountPolicies === undefined || usageReservePct === undefined ? await readConfig() : undefined;
	return {
		accountPolicies: parseAuthAccountPolicies(
			accountPolicies === undefined ? snapshot?.accountPolicies : accountPolicies,
		),
		defaultReservePct: parseUsageReservePct(
			usageReservePct === undefined ? snapshot?.usageReservePct : usageReservePct,
		),
	};
}

export async function loadAuthBrokerAccountPool(): Promise<AuthBrokerAccountPool | undefined> {
	const filePath = process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE?.trim();
	if (!filePath) return undefined;

	let parsed: unknown;
	try {
		const raw = await fs.readFile(filePath, "utf8");
		parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
	} catch (error) {
		throw new AIError.ConfigurationError(`Unable to read OMP_AUTH_BROKER_ACCOUNT_POOL_FILE at ${filePath}`, {
			cause: error,
		});
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new AIError.ConfigurationError("OMP_AUTH_BROKER_ACCOUNT_POOL_FILE must contain a JSON object");
	}

	const accountPool = new Map<string, ReadonlySet<string> | AuthBrokerProviderPool>();
	for (const [provider, value] of Object.entries(parsed)) {
		const normalizedProvider = provider.trim();
		if (normalizedProvider.length === 0) {
			throw new AIError.ConfigurationError("OMP_AUTH_BROKER_ACCOUNT_POOL_FILE contains an empty provider id");
		}
		if (provider !== normalizedProvider) {
			throw new AIError.ConfigurationError(
				"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE contains a provider id with surrounding whitespace",
			);
		}
		accountPool.set(provider, parseAccountPoolEntry(provider, value));
	}
	return accountPool;
}

/**
 * One pool-file entry: an identity array (visible OAuth accounts, API keys
 * kept), `true` (everything visible), `false` (nothing visible), or a rule
 * object `{ "accounts"?: [...], "apiKeys"?: boolean }`.
 */
function parseAccountPoolEntry(provider: string, value: unknown): ReadonlySet<string> | AuthBrokerProviderPool {
	if (Array.isArray(value)) return parseAccountPoolIdentities(provider, value);
	if (value === true) return {};
	if (value === false) return { accounts: new Set(), apiKeys: false };
	if (value === null || typeof value !== "object") {
		throw new AIError.ConfigurationError(
			`OMP_AUTH_BROKER_ACCOUNT_POOL_FILE entry for ${provider} must be an array of identity keys, a boolean, or an object with "accounts"/"apiKeys"`,
		);
	}
	const rule: { accounts?: ReadonlySet<string>; apiKeys?: boolean } = {};
	for (const [key, field] of Object.entries(value)) {
		if (key === "accounts") {
			if (!Array.isArray(field)) {
				throw new AIError.ConfigurationError(
					`OMP_AUTH_BROKER_ACCOUNT_POOL_FILE entry for ${provider} has "accounts" that is not an array of identity keys`,
				);
			}
			rule.accounts = parseAccountPoolIdentities(provider, field);
		} else if (key === "apiKeys") {
			if (typeof field !== "boolean") {
				throw new AIError.ConfigurationError(
					`OMP_AUTH_BROKER_ACCOUNT_POOL_FILE entry for ${provider} has "apiKeys" that is not a boolean`,
				);
			}
			rule.apiKeys = field;
		} else {
			throw new AIError.ConfigurationError(
				`OMP_AUTH_BROKER_ACCOUNT_POOL_FILE entry for ${provider} has unknown field ${JSON.stringify(key)}`,
			);
		}
	}
	return rule;
}

function parseAccountPoolIdentities(provider: string, value: unknown[]): Set<string> {
	const identities = new Set<string>();
	for (const identity of value) {
		if (typeof identity !== "string" || identity.length === 0) {
			throw new AIError.ConfigurationError(
				`OMP_AUTH_BROKER_ACCOUNT_POOL_FILE entry for ${provider} contains an invalid identity key`,
			);
		}
		if (identity !== identity.trim()) {
			throw new AIError.ConfigurationError(
				`OMP_AUTH_BROKER_ACCOUNT_POOL_FILE entry for ${provider} contains an identity key with surrounding whitespace`,
			);
		}
		identities.add(identity);
	}
	return identities;
}

function resolveSnapshotTtlMs(): number {
	const raw = process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS;
	if (raw === undefined) return DEFAULT_SNAPSHOT_CACHE_TTL_MS;
	const value = raw.trim();
	if (value === "") return DEFAULT_SNAPSHOT_CACHE_TTL_MS;
	const ttlMs = Number(value);
	if (Number.isFinite(ttlMs) && ttlMs >= 0) return ttlMs;
	logger.warn("Invalid OMP_AUTH_BROKER_SNAPSHOT_TTL_MS; using default", { value: raw });
	return DEFAULT_SNAPSHOT_CACHE_TTL_MS;
}

/**
 * How long startup keeps retrying the initial snapshot when no cache can stand
 * in, so a broker restart or a short network outage does not fail startup.
 */
const INITIAL_SNAPSHOT_RETRY_BUDGET_MS = 30_000;
const INITIAL_SNAPSHOT_RETRY_INITIAL_DELAY_MS = 500;
const INITIAL_SNAPSHOT_RETRY_MAX_DELAY_MS = 8_000;

/** No HTTP answer, or one a restarting broker or its proxy gives (5xx, 408, 429). */
function isTransientAuthBrokerError(error: unknown): error is AIError.AuthBrokerError {
	return error instanceof AIError.AuthBrokerError && (error.status === undefined || isRetryableStatus(error.status));
}

interface InitialSnapshotOptions {
	url: string;
	/** Retry transient failures; without it the first failure throws. */
	retry: boolean;
	onRetry?: (retry: AuthBrokerStartupRetry) => void;
}

/**
 * Fetch the snapshot a broker store opens with. With `retry`, transient
 * failures are retried with exponential backoff under one
 * {@link INITIAL_SNAPSHOT_RETRY_BUDGET_MS} deadline that also cancels a request
 * in flight; a rejected token or any other definite answer fails at once.
 */
async function fetchInitialSnapshot(
	client: AuthBrokerClient,
	{ url, retry, onRetry }: InitialSnapshotOptions,
): Promise<SnapshotResponse> {
	const budget = retry ? AbortSignal.timeout(INITIAL_SNAPSHOT_RETRY_BUDGET_MS) : undefined;
	let delayMs = INITIAL_SNAPSHOT_RETRY_INITIAL_DELAY_MS;
	let lastError: AIError.AuthBrokerError | undefined;
	for (;;) {
		let result: FetchSnapshotResult;
		try {
			result = await client.fetchSnapshot({ signal: budget });
		} catch (error) {
			// The deadline cancelled this request: give up without reporting another retry.
			const cause = budget?.aborted ? (lastError ?? error) : undefined;
			if (cause instanceof AIError.AuthBrokerError) throw initialSnapshotRetriesSpent(cause);
			if (!budget || !isTransientAuthBrokerError(error)) throw error;
			lastError = error;
			logger.warn("auth-broker initial snapshot failed; retrying", { error: error.message, delayMs });
			onRetry?.({ url, error, delayMs, budgetMs: INITIAL_SNAPSHOT_RETRY_BUDGET_MS });
			try {
				await scheduler.wait(delayMs, { signal: budget });
			} catch {
				throw initialSnapshotRetriesSpent(lastError);
			}
			delayMs = Math.min(delayMs * 2, INITIAL_SNAPSHOT_RETRY_MAX_DELAY_MS);
			continue;
		}
		if (result.status !== 200)
			throw new AIError.AuthBrokerError("Auth broker returned no initial snapshot", { status: result.status });
		return result.snapshot;
	}
}

function initialSnapshotRetriesSpent(lastError: AIError.AuthBrokerError): AIError.AuthBrokerError {
	return new AIError.AuthBrokerError(
		`Auth broker gave no initial snapshot after retrying for ${INITIAL_SNAPSHOT_RETRY_BUDGET_MS / 1000}s: ${lastError.message}`,
		{ status: lastError.status, body: lastError.body, cause: lastError },
	);
}

/**
 * Resolve broker connection configuration using the same precedence as the TUI:
 *
 * An explicit `OMP_AUTH_BROKER_TOKEN_FILE` supplies the URL and bearer together.
 * Otherwise:
 *
 * 1. `OMP_AUTH_BROKER_URL` / `OMP_AUTH_BROKER_TOKEN` env vars.
 * 2. `auth.broker.url` / `auth.broker.token` from supplied main config or the main YAML file.
 * 3. `<config-root>/auth-broker.token` file (paired with a URL from env/config).
 *
 * Returns `null` when no broker URL is configured — callers should fall back to
 * the local SQLite store. Throws when a URL is configured but no token is
 * available, matching the TUI behavior. Under the test runtime it also returns
 * `null` for every broker the test did not declare through {@link allowAuthBrokerForTests}.
 */
export function resolveAuthBrokerConfig(
	options: ResolveAuthBrokerConfigOptions = {},
): Promise<AuthBrokerClientConfig | null> {
	return resolveBrokerConfig(authSettingsReader(options), options.configValueResolver);
}

async function resolveBrokerConfig(
	readConfig: ReadAuthSettings,
	resolveConfig = defaultResolveConfigValue,
): Promise<AuthBrokerClientConfig | null> {
	// Do not read the developer's broker config, commands, token file or
	// credential file until this test process has declared a broker it owns.
	if (isBunTestRuntime() && testBrokerDeclarations.size === 0) return null;
	const credentialFile = process.env[AUTH_BROKER_TOKEN_FILE_ENV];
	if (credentialFile !== undefined) {
		const config = await readBrokerCredentialFile(credentialFile);
		if (isBunTestRuntime() && !isDeclaredTestBroker(config.url)) return null;
		observeAuthBrokerFileBearer(credentialFile, config.token);
		return config;
	}

	let url = process.env.OMP_AUTH_BROKER_URL;
	let token = process.env.OMP_AUTH_BROKER_TOKEN;
	if (!url) {
		const { url: configured } = await readConfig();
		if (configured) url = await resolveConfig(configured);
	}
	if (!url) return null;
	if (isBunTestRuntime() && !isDeclaredTestBroker(url)) {
		logger.debug("Auth broker ignored: a test process connects only to a broker it declared", { url });
		return null;
	}

	if (!token) {
		const { token: configured } = await readConfig();
		if (configured) token = await resolveConfig(configured);
		if (!token) token = (await readTokenFile()) ?? undefined;
	}
	if (!token) {
		throw new AIError.MissingApiKeyError(
			undefined,
			`OMP_AUTH_BROKER_URL is set (${url}) but no bearer token is available. ` +
				`Set OMP_AUTH_BROKER_TOKEN, the \`auth.broker.token\` config entry, or place one at ${getAuthBrokerTokenFilePath()}.`,
		);
	}
	return { url, token };
}

export interface OpenAuthCredentialStoreOptions extends AuthSettingsSource {
	/** Broker to connect to; `null` opens the local SQLite store under `agentDir`. */
	brokerConfig: AuthBrokerClientConfig | null;
	cachePath?: string;
	sourceLabel?: string;
	/** Programmatic pool for SDK hosts. Takes precedence over the environment file. */
	accountPool?: AuthBrokerAccountPool;
	/**
	 * Without a usable cache, retry a broker that is restarting or briefly
	 * unreachable for up to 30 s instead of failing on the first try. Startup
	 * sets this; a runtime settings switch fails fast and keeps its current store.
	 */
	retryUnreachableBroker?: boolean;
	/** Called after each failed attempt that {@link retryUnreachableBroker} retries. */
	onBrokerRetry?: (retry: AuthBrokerStartupRetry) => void;
}

/** Credential store opened by {@link openAuthCredentialStore} plus its diagnostics label. */
export interface OpenedAuthCredentialStore {
	store: AuthCredentialStore;
	sourceLabel: string;
}

/**
 * Open the credential store {@link discoverAuthStorage} would use for
 * `brokerConfig`: the remote broker store (fails when the broker has no
 * usable snapshot) wrapped in {@link HybridAuthCredentialStore}, which keeps
 * logins the broker will not serve in the local `agent.db`; or the local SQLite
 * store. Also feeds
 * {@link AuthStorage.replaceStore} when broker settings change at runtime.
 */
export function openAuthCredentialStore(options: OpenAuthCredentialStoreOptions): Promise<OpenedAuthCredentialStore> {
	return openCredentialStore(options, options.agentDir ?? getAgentDir(), authSettingsReader(options));
}

async function openCredentialStore(
	options: OpenAuthCredentialStoreOptions,
	agentDir: string,
	readConfig: ReadAuthSettings,
): Promise<OpenedAuthCredentialStore> {
	const brokerConfig = options.brokerConfig;
	if (brokerConfig) {
		const accountPool = options.accountPool ?? (await loadAuthBrokerAccountPool());
		const client = createAuthBrokerClient(brokerConfig);
		const cachePath = options.cachePath ?? getAuthBrokerSnapshotCachePath();
		// A file-backed client can already be using a different bearer than its
		// startup value. Never persist fresh provider credentials under that old binding.
		const ttlMs = brokerConfig.credentialFile === undefined ? resolveSnapshotTtlMs() : 0;
		// Coalesced fire-and-forget: the first snapshot lands immediately (so a
		// fresh boot seeds the cache), bursts collapse into one trailing write,
		// and anything pending is flushed on shutdown.
		const persist =
			ttlMs > 0
				? (snapshot: SnapshotResponse): void => {
						scheduleAuthBrokerSnapshotCacheWrite({
							path: cachePath,
							token: brokerConfig.token,
							url: brokerConfig.url,
							snapshot,
						});
					}
				: undefined;

		let cachedSnapshot: SnapshotResponse | undefined;
		if (ttlMs > 0) {
			cachedSnapshot =
				(await readAuthBrokerSnapshotCache({
					path: cachePath,
					token: brokerConfig.token,
					url: brokerConfig.url,
					ttlMs,
				}).catch(error => {
					logger.debug("auth-broker snapshot cache read failed", { error: String(error) });
					return null;
				})) ?? undefined;
		}

		let initialSnapshot = cachedSnapshot;
		if (!cachedSnapshot) {
			// No usable cache: block on the broker so a misconfigured/unreachable
			// broker or revoked token fails startup with an actionable error
			// (issue #8096) instead of yielding an empty credential store.
			try {
				initialSnapshot = await fetchInitialSnapshot(client, {
					url: brokerConfig.url,
					retry: options.retryUnreachableBroker === true,
					onRetry: options.onBrokerRetry,
				});
			} catch (error) {
				if (!(error instanceof AIError.AuthBrokerError)) throw error;
				throw new AuthBrokerStartupError(brokerConfig.url, error);
			}
			persist?.(initialSnapshot);
		}
		// Fresh cache: stale-while-revalidate. The store's constructor starts its
		// background snapshot stream (or long-poll) immediately, which delivers
		// the current generation within one RTT without blocking startup on a
		// broker round trip. A token revoked since the cache was written surfaces
		// through that background path exactly like a mid-session revocation.
		// Opened before the broker store, whose constructor starts background sync that a failed open would leak.
		const local = await openLocalStore(agentDir, readConfig);
		const broker = new RemoteAuthCredentialStore({
			client,
			initialSnapshot,
			onSnapshot: persist,
			accountPool,
		});
		return {
			store: new HybridAuthCredentialStore({ broker, local }),
			sourceLabel: options.sourceLabel ?? `broker ${brokerConfig.url}`,
		};
	}

	const store = await openLocalStore(agentDir, readConfig);
	return { store, sourceLabel: options.sourceLabel ?? `local ${getAgentDbPath(agentDir)}` };
}

/** Names the broker actually contacted, without resolving its configuration again on failure. */
export class AuthBrokerStartupError extends AIError.AuthBrokerError {
	constructor(
		readonly url: string,
		cause: AIError.AuthBrokerError,
	) {
		super(cause.message, { status: cause.status, body: cause.body, cause });
	}
}

/**
 * This machine's credential store, `<agentDir>/agent.db`. `OMP_AUTH_ENCRYPT`, else
 * `auth.encrypt` in `<agentDir>/config.yml`, forces sealing new secrets under the
 * OS-vault master key on, or off (unsealing those sealed earlier); unset, the
 * store keeps its current mode (see {@link SqliteAuthCredentialStore.unlock}).
 * In broker mode only the logins kept on this machine land here; the broker
 * encrypts its own store.
 */
export function openLocalAuthCredentialStore(agentDir: string = getAgentDir()): Promise<SqliteAuthCredentialStore> {
	return openLocalStore(agentDir, authSettingsReader({ agentDir }));
}

async function openLocalStore(agentDir: string, readConfig: ReadAuthSettings): Promise<SqliteAuthCredentialStore> {
	const env = $env.OMP_AUTH_ENCRYPT;
	const encrypt: CredentialEncryption = env ? parseFlag(env) : ((await readConfig()).encrypt ?? "auto");
	return SqliteAuthCredentialStore.open(getAgentDbPath(agentDir), { encrypt });
}

/**
 * Create an AuthStorage instance, using the broker when configured and falling
 * back to the local SQLite store otherwise. This is the single source of truth
 * for the TUI and the catalog generator.
 */
export async function discoverAuthStorage(options: DiscoverAuthStorageOptions = {}): Promise<AuthStorage> {
	return (await discoverAuthStorageWithConfig(options)).storage;
}

/** Open the storage and return the resolved broker to callers maintaining live settings. */
export async function discoverAuthStorageWithConfig(
	options: DiscoverAuthStorageOptions = {},
): Promise<{ storage: AuthStorage; brokerConfig: AuthBrokerClientConfig | null }> {
	const agentDir = options.agentDir ?? getAgentDir();
	const readConfig = authSettingsReader({ agentDir, persistedSettings: options.persistedSettings });
	const brokerConfig = await resolveBrokerConfig(readConfig, options.configValueResolver);
	const { accountPolicies, defaultReservePct } = await resolveAccountPolicies(
		readConfig,
		options.accountPolicies,
		options.authStorageOptions?.defaultReservePct,
	);
	const { store, sourceLabel } = await openCredentialStore(
		{ ...options, brokerConfig, retryUnreachableBroker: options.retryUnreachableBroker ?? true },
		agentDir,
		readConfig,
	);
	const storage = new AuthStorage(store, {
		...options.authStorageOptions,
		configValueResolver: options.configValueResolver,
		sourceLabel,
		accountPolicies,
		defaultReservePct,
	});
	await storage.credentials.reload();
	return { storage, brokerConfig };
}
