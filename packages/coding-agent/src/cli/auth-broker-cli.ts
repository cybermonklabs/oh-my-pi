/**
 * `omp auth-broker` command handlers.
 *
 * Sub-verbs:
 *   - `serve [--bind=…] [--trust-proxy-headers]` — boots the broker against the local SQLite store.
 *   - `token` / `token --regenerate` — manages the bearer token file.
 *   - `token --rotate --bearer-digests-file=… --client-file=…` — rotates a
 *     digest-file broker's bearer while it and its clients keep running.
 *   - `login <provider> [--via=user@host]` — logs into a provider locally, or
 *     via SSH tunnel into a remote broker host.
 *   - `import <file|dir>` — imports CLIProxyAPI-style JSON credentials into
 *     the local SQLite store (typical use: `import ~/.cliproxy/auth`).
 *   - `migrate --from-local [--include-env] [--include-oauth] [--dry-run]` —
 *     uploads local SQLite + env API keys to the broker, skipping anything
 *     the broker already has.
 *   - `status` — health-pings the configured remote broker.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
	type AuthCredential,
	type AuthCredentialSnapshotEntry,
	AuthStorage,
	getEnvApiKey,
	getOAuthProviders,
	isLoginListed,
	isSameOAuthAccount,
	listProvidersWithEnvKey,
	matchesReplacementCredential,
	type OAuthCredential,
	type OAuthRefreshReason,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import {
	AUTH_BROKER_BEARER_REJECTED_HEADER,
	type AuthBrokerClientConfig,
	AuthBrokerCredentialFileError,
	createAuthBrokerClient,
	DEFAULT_AUTH_BROKER_BIND,
	openLocalAuthCredentialStore,
	readBrokerCredentialFile,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { refreshProviderOAuthToken, registerOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { BROKER_CALLBACK_PORT_ENV, resolveCallbackPort } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { authPolicyFor, providerDeviceBound } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	$which,
	APP_NAME,
	getAgentDbPath,
	getConfigRootDir,
	getProjectDir,
	logger,
	postmortem,
	VERSION,
} from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { setTransports as setLoggerTransports } from "@oh-my-pi/pi-utils/logger";
import { $ } from "bun";
import { cfgAuthBrokerExtensions } from "../config/model-settings";
import { usableProviderRegistrations } from "../config/provider-trial";
import { isCommandConfigValue } from "../config/resolve-config-value";
import type { Settings } from "../config/settings";
import { loadSessionExtensions } from "../extensibility/extensions/session-discovery";
import { refreshManagedMcpOAuthCredential } from "../mcp/oauth-credentials";
import { isManagedMCPOAuthCredentialId, mcpOAuthServerUrlFromCredentialId } from "../mcp/oauth-flow";
import {
	applyUnpausedProviders,
	resolveAuthBrokerConfig,
	resolveEffectiveSettings,
} from "../session/auth-broker-config";
import { writeFileAtomically } from "../utils/atomic-file";
import { EventBus } from "../utils/event-bus";
import { type AuthServiceExtensionFlags, authServiceExtensionDiscovery } from "./auth-service-extensions";
import { pickIndex, pickOAuthProvider, runTerminalOAuthLogin } from "./oauth-terminal";
import { untilShutdownSignal } from "./shutdown-signal";
import { ensureTokenFile, generateToken, printTokenFile } from "./token-file";

export type AuthBrokerAction = "serve" | "token" | "login" | "logout" | "status" | "import" | "migrate" | "list";

export interface AuthBrokerCommandArgs {
	action: AuthBrokerAction;
	/** `serve`, `login` and `list` also take the extension flags. */
	flags: AuthServiceExtensionFlags & {
		json?: boolean;
		bind?: string;
		bearerDigestsFile?: string;
		trustProxyHeaders?: boolean;
		regenerate?: boolean;
		/** `token`: rotate the bearer of a digest-file broker and its client credential file. */
		rotate?: boolean;
		/** `token --rotate`: the client credential file (`{url, token}`) that gets the new bearer. */
		clientFile?: string;
		/** `token --rotate`: the broker URL to probe, when it differs from the client file's. */
		url?: string;
		via?: string;
		provider?: string;
		dryRun?: boolean;
		/** `login`/`logout`: provider id. `import`: filesystem path. */
		source?: string;
		/** `import`: keep credentials whose JSON had `disabled: true`. */
		includeDisabled?: boolean;
		/** `migrate`: also upload local OAuth (default: api_key only, since OAuth is via cliproxy import). */
		includeOauth?: boolean;
		/** `migrate`: also capture env-var API keys for providers not yet on broker. */
		includeEnv?: boolean;
		/** `migrate`: required `--from-local` source. Reserved for future sources. */
		fromLocal?: boolean;
	};
}

const ACTIONS: readonly AuthBrokerAction[] = [
	"serve",
	"token",
	"login",
	"logout",
	"import",
	"migrate",
	"status",
	"list",
];

function getTokenFilePath(): string {
	return path.join(getConfigRootDir(), "auth-broker.token");
}

/**
 * OAuth refresh handler for `omp auth-broker serve`'s {@link AuthStorage}.
 *
 * The vault holds provider OAuth rows AND OMP-managed `mcp_oauth:*` rows.
 * Provider rows refresh through the login that owns them: an extension's
 * OAuth provider ({@link loadBrokerExtensionProviders}), else the built-in
 * one. MCP rows are
 * self-describing — the embedded token endpoint and client credentials are the
 * only refresh material — so they refresh with a generic `refresh_token` grant.
 * The serve process never loads the MCP manager, so this is the only place that
 * teaches the broker to refresh MCP tokens; without it
 * `POST /v1/credential/:id/refresh` fails with "Unknown OAuth provider" and the
 * background refresher lets MCP access tokens expire (issue #8933).
 */
export function refreshBrokerOAuthCredential(
	provider: string,
	credential: OAuthCredential,
	signal?: AbortSignal,
	reason?: OAuthRefreshReason,
): Promise<OAuthCredentials> {
	if (isManagedMCPOAuthCredentialId(provider)) {
		return refreshManagedMcpOAuthCredential(credential, {
			serverUrl: mcpOAuthServerUrlFromCredentialId(provider),
			signal,
		});
	}
	return refreshProviderOAuthToken(provider, credential, signal, reason);
}

/** The `omp auth-broker serve` vault: tokens refresh in this process through {@link refreshBrokerOAuthCredential}. */
export function createBrokerAuthStorage(store: SqliteAuthCredentialStore): AuthStorage {
	return new AuthStorage(store, {
		refreshOAuthCredential: (provider, _credentialId, credential, signal, reason) =>
			refreshBrokerOAuthCredential(provider, credential, signal, reason),
		refreshOAuthCredentialMints: true,
	});
}

/**
 * Registers the OAuth logins of installed extensions' providers (plugins, `extensions/` directories, `--extension`
 * files) as a session registers them, and given the vault `storage` their usage hooks, so this process can list, log in
 * to and refresh those logins and report their usage. Without them the broker fails every refresh of an extension
 * provider's login ("Unknown OAuth provider"), and its clients lose the provider once the access tokens expire.
 * No model registry: one on the vault would discover catalogs and write the model cache as its credentials change.
 * A broken provider is skipped with a warning and leaves the login and usage hook that were there. A usage key given as a
 * `!command` is neither run nor sent: the broker runs no command for a key.
 */
export async function loadBrokerExtensionProviders(
	settings: Settings,
	flags: AuthServiceExtensionFlags,
	storage?: AuthStorage,
): Promise<void> {
	const allowDiscovery = cfgAuthBrokerExtensions.get(settings);
	if ((!allowDiscovery || flags.noExtensions) && !flags.extensions?.length) return;
	const { runtime } = await loadSessionExtensions(
		authServiceExtensionDiscovery(flags, allowDiscovery),
		getProjectDir(),
		settings,
		new EventBus(),
	);
	const sources = new Map<string, string>();
	for (const { name, config, sourceId } of await usableProviderRegistrations(
		runtime.pendingProviderRegistrations,
		settings,
	)) {
		const previous = sources.get(name);
		sources.set(name, sourceId);
		if (previous !== undefined && previous !== sourceId) {
			storage?.usage.removeProvider(name);
		}
		if (config.oauth) registerOAuthProvider({ ...config.oauth, id: name, sourceId });
		if (!config.usage || !storage) continue;
		const isCommand = isCommandConfigValue(config.apiKey);
		if (isCommand) {
			logger.warn(
				"auth-broker does not run a command for a usage key; using stored accounts or the environment key",
				{
					provider: name,
					path: sourceId,
				},
			);
		}
		storage.usage.setProvider(name, config.usage, isCommand ? undefined : config.apiKey);
	}
}

async function runServe(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	// The broker is a long-running headless service: route structured logs to
	// stdout so a process supervisor (pm2, journald, k8s) captures them, and
	// skip the rotating ~/.omp/logs/ file the TUI default would have used.
	setLoggerTransports({ console: true, file: false });
	// SIGTERM/SIGINT are a supervisor's stop or restart, not a failure: exit 0 once
	// the cleanup pass (which saves an in-flight token refresh) finishes.
	postmortem.exitCleanlyOnStopSignals();

	const bind = flags.bind ?? DEFAULT_AUTH_BROKER_BIND;
	const bearerTokens = flags.bearerDigestsFile === undefined ? [await ensureTokenFile(getTokenFilePath())] : [];
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	const store = await openLocalAuthCredentialStore();
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	// Before the background refresher's first sweep, which refreshes their logins too.
	await loadBrokerExtensionProviders(settings, flags, storage);
	const handle = startAuthBroker({
		storage,
		bind,
		bearerTokens,
		bearerDigestsFile: flags.bearerDigestsFile,
		trustProxyHeaders: flags.trustProxyHeaders,
		version: VERSION,
	});
	logger.info("auth-broker listening", { url: handle.url });
	if (flags.bearerDigestsFile === undefined) {
		logger.info("auth-broker bearer token loaded", { path: getTokenFilePath(), mode: "0600" });
	}

	// Stopping returns from `serve` and leaves the exit to the process signal handler, which first
	// waits for a refresh still saving a token the provider already rotated. Exiting here would
	// drop that save and leave the store with a spent refresh token.
	const stopped = Promise.withResolvers<void>();
	const shutdown = (signal: NodeJS.Signals): void => {
		logger.info("auth-broker shutting down", { signal });
		void handle
			.close()
			.finally(() => storage.close())
			.then(stopped.resolve, stopped.reject);
	};
	await untilShutdownSignal(shutdown, stopped.promise);
}

async function runLogin(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	if (flags.via && !flags.provider) {
		throw new Error("Usage: omp auth-broker login <provider> --via=user@host (provider required for remote login)");
	}
	if (flags.via && flags.extensions?.length) {
		throw new Error(
			"--extension names a file on this machine and cannot be combined with --via; install it on the broker host",
		);
	}
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	await loadBrokerExtensionProviders(settings, flags);
	const providers = getOAuthProviders();
	// One interface for picker + login prompts; closed before `--via` hands
	// stdin to ssh.
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	let providerArg: string;
	try {
		providerArg =
			flags.provider ??
			(await pickOAuthProvider(
				rl,
				providers.filter(p => isLoginListed(p)),
			));
		if (!providers.some(p => p.id === providerArg)) {
			throw new Error(
				`Unknown OAuth provider '${providerArg}'. Known: ${providers
					.map(p => p.id)
					.sort()
					.join(", ")}`,
			);
		}
		if (!flags.via) {
			await runLocalLogin(rl, providerArg);
			return;
		}
	} finally {
		rl.close();
	}
	await runRemoteLogin(providerArg, flags.via, flags.dryRun ?? false, flags.noExtensions ?? false);
}

async function runLocalLogin(rl: readline.Interface, provider: string): Promise<void> {
	// Drive the per-provider OAuth dance in-process. Persists into the same
	// SQLite store the broker uses.
	const store = await openLocalAuthCredentialStore();
	const storage = new AuthStorage(store);
	await storage.credentials.reload();
	try {
		await runTerminalOAuthLogin(rl, storage, provider);
		process.stdout.write(`\nCredentials saved to ${getAgentDbPath()}\n`);
	} finally {
		store.close();
	}
}

/**
 * SSH must forward the same concrete port the remote OAuth flow advertises to the browser. The remote host loads its
 * own extensions unless `noExtensions` is set.
 */
export function remoteLoginSshArgs(provider: string, via: string, noExtensions = false): string[] {
	const policy = authPolicyFor(provider);
	const callback = policy?.login?.kind === "oauth-code" ? policy.login.callback : undefined;
	const configurable = callback?.portEnv;
	const port = callback && configurable ? resolveCallbackPort(callback, provider) : policy?.callbackPort;
	if (configurable && port === 0) {
		throw new Error(`${configurable}=0 cannot be forwarded over SSH; choose a fixed port or unset it.`);
	}
	if (!port) {
		throw new Error(
			`No known OAuth callback port for '${provider}'. Use device-code flow on the broker host directly.`,
		);
	}
	return [
		"-L",
		`${port}:127.0.0.1:${port}`,
		"-o",
		"ExitOnForwardFailure=yes",
		via,
		`env ${BROKER_CALLBACK_PORT_ENV}=${port} ${APP_NAME} auth-broker login ${provider}${noExtensions ? " --no-extensions" : ""}`,
	];
}

async function runRemoteLogin(provider: string, via: string, dryRun: boolean, noExtensions: boolean): Promise<void> {
	const sshArgs = remoteLoginSshArgs(provider, via, noExtensions);
	if (dryRun) {
		process.stdout.write(`ssh ${sshArgs.map(a => (a.includes(" ") ? `'${a}'` : a)).join(" ")}\n`);
		return;
	}
	const sshBin = $which("ssh");
	if (!sshBin) {
		throw new Error("ssh binary not found in PATH");
	}
	const proc = Bun.spawn({
		cmd: [sshBin, ...sshArgs],
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`ssh exited with code ${exitCode}`);
	}
}

async function runLogout(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	let providerArg = flags.provider;
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
	try {
		if (!providerArg) {
			const stored = store.listProviders();
			if (stored.length === 0) {
				process.stdout.write("No credentials stored.\n");
				return;
			}
			const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
			try {
				providerArg = stored[await pickIndex(rl, "Select a provider to logout:", stored)];
			} finally {
				rl.close();
			}
		}
		await store.deleteAuthCredentials(providerArg, "logged out by user");
		process.stdout.write(`Logged out of ${providerArg}\n`);
	} finally {
		store.close();
	}
}

async function runList(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	await loadBrokerExtensionProviders(settings, flags);
	const providers = getOAuthProviders().filter(p => isLoginListed(p));
	if (flags.json) {
		process.stdout.write(`${JSON.stringify(providers.map(p => ({ id: p.id, name: p.name })))}\n`);
		return;
	}
	process.stdout.write("Available providers:\n\n");
	for (const p of providers) {
		process.stdout.write(`  ${p.id.padEnd(20)} ${p.name}\n`);
	}
}

// ─── CLIProxyAPI import ─────────────────────────────────────────────────

/**
 * Maps the `type` field of a CLIProxyAPI credential JSON to the omp provider id.
 * The filename also encodes the type (e.g. `claude-foo@bar.json`), but the
 * in-file `type` is authoritative — we only fall back to filename if absent.
 */
const CLIPROXY_TYPE_TO_PROVIDER: Record<string, string> = {
	claude: "anthropic",
	codex: "openai-codex",
};

interface CliProxyCredentialJson {
	type?: string;
	access_token?: string;
	refresh_token?: string;
	id_token?: string;
	expired?: string;
	last_refresh?: string;
	email?: string;
	account_id?: string;
	disabled?: boolean;
}

interface ImportPlanEntry {
	sourceFile: string;
	provider: string;
	email: string | null;
	accountId: string | null;
	expiresAt: number;
	disabled: boolean;
	credential: OAuthCredential;
}

function resolveCliProxyProvider(json: CliProxyCredentialJson, filename: string, overrideId?: string): string | null {
	if (overrideId && overrideId.length > 0) return overrideId;
	const typeField = json.type?.trim().toLowerCase();
	if (typeField && CLIPROXY_TYPE_TO_PROVIDER[typeField]) return CLIPROXY_TYPE_TO_PROVIDER[typeField];
	// Fall back to filename prefix: `<type>-<email>.json`
	const base = path.basename(filename, ".json").toLowerCase();
	for (const prefix in CLIPROXY_TYPE_TO_PROVIDER) {
		const providerId = CLIPROXY_TYPE_TO_PROVIDER[prefix];
		if (base.startsWith(`${prefix}-`) || base === prefix) return providerId;
	}
	return null;
}

function parseCliProxyExpiry(raw: string | undefined): number | null {
	if (!raw) return null;
	// CLIProxyAPI writes RFC3339-ish dates. `Date.parse` handles both `Z` and offsets.
	const ms = Date.parse(raw);
	if (!Number.isFinite(ms)) return null;
	return ms;
}

async function collectImportSources(target: string): Promise<string[]> {
	const stat = await fs.stat(target);
	if (stat.isFile()) return [target];
	if (!stat.isDirectory()) {
		throw new Error(`Import source is neither file nor directory: ${target}`);
	}
	const entries = await fs.readdir(target, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (!entry.name.endsWith(".json")) continue;
		files.push(path.join(target, entry.name));
	}
	files.sort();
	return files;
}

async function loadImportPlan(
	target: string,
	overrideProvider: string | undefined,
	includeDisabled: boolean,
): Promise<{ entries: ImportPlanEntry[]; skipped: Array<{ file: string; reason: string }> }> {
	const files = await collectImportSources(target);
	const entries: ImportPlanEntry[] = [];
	const skipped: Array<{ file: string; reason: string }> = [];
	for (const file of files) {
		let json: CliProxyCredentialJson;
		try {
			json = JSON.parse(await fs.readFile(file, "utf8")) as CliProxyCredentialJson;
		} catch (err) {
			skipped.push({ file, reason: `unreadable JSON: ${String(err)}` });
			continue;
		}
		if (json.disabled === true && !includeDisabled) {
			skipped.push({ file, reason: "credential marked disabled (use --include-disabled to import anyway)" });
			continue;
		}
		const provider = resolveCliProxyProvider(json, file, overrideProvider);
		if (!provider) {
			skipped.push({
				file,
				reason: `cannot determine omp provider from type=${json.type ?? "?"} (pass --provider to override)`,
			});
			continue;
		}
		if (!json.access_token || !json.refresh_token) {
			skipped.push({ file, reason: "missing access_token or refresh_token" });
			continue;
		}
		const expiresAt = parseCliProxyExpiry(json.expired);
		if (expiresAt === null) {
			skipped.push({ file, reason: `cannot parse expired=${json.expired ?? "?"}` });
			continue;
		}
		const email = typeof json.email === "string" && json.email.length > 0 ? json.email : null;
		const accountId = typeof json.account_id === "string" && json.account_id.length > 0 ? json.account_id : null;
		const credential: OAuthCredential = {
			type: "oauth",
			access: json.access_token,
			refresh: json.refresh_token,
			expires: expiresAt,
			...(email !== null ? { email } : {}),
			...(accountId !== null ? { accountId } : {}),
		};
		entries.push({
			sourceFile: file,
			provider,
			email,
			accountId,
			expiresAt,
			disabled: json.disabled === true,
			credential,
		});
	}
	return { entries, skipped };
}

function describeImportEntry(entry: ImportPlanEntry): string {
	const ident = entry.email ?? entry.accountId ?? "(no identity)";
	const stale = entry.expiresAt < Date.now() ? " [expired]" : "";
	const disabled = entry.disabled ? " [disabled]" : "";
	return `${entry.provider}: ${ident}${stale}${disabled} from ${entry.sourceFile}`;
}

async function runImport(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const target = flags.source;
	if (!target) {
		throw new Error("Usage: omp auth-broker import <file|dir> [--provider=<id>] [--include-disabled] [--dry-run]");
	}
	const resolvedTarget = path.resolve(target.startsWith("~") ? target.replace(/^~/, os.homedir()) : target);
	const { entries, skipped } = await loadImportPlan(resolvedTarget, flags.provider, flags.includeDisabled === true);

	if (flags.json) {
		process.stdout.write(
			`${JSON.stringify({
				dryRun: flags.dryRun === true,
				imported: flags.dryRun
					? []
					: entries.map(e => ({ provider: e.provider, email: e.email, file: e.sourceFile })),
				plan: entries.map(e => ({
					provider: e.provider,
					email: e.email,
					accountId: e.accountId,
					expiresAt: e.expiresAt,
					disabled: e.disabled,
					file: e.sourceFile,
				})),
				skipped,
			})}\n`,
		);
	}

	if (!flags.json) {
		for (const skip of skipped) {
			process.stdout.write(`${chalk.yellow("skip")} ${skip.file}: ${skip.reason}\n`);
		}
	}

	if (entries.length === 0) {
		if (!flags.json) process.stdout.write(`No importable credentials in ${resolvedTarget}.\n`);
		return;
	}

	if (flags.dryRun === true) {
		if (!flags.json) {
			process.stdout.write(`Dry run — would import ${entries.length} credential(s):\n`);
			for (const entry of entries) process.stdout.write(`  ${describeImportEntry(entry)}\n`);
		}
		return;
	}

	const brokerConfig = await resolveAuthBrokerConfig();
	if (brokerConfig) {
		const client = createAuthBrokerClient(brokerConfig);
		for (const entry of entries) {
			try {
				await client.uploadCredential(entry.provider, entry.credential);
				if (!flags.json) {
					process.stdout.write(`${chalk.green("uploaded")} ${describeImportEntry(entry)} → ${brokerConfig.url}\n`);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (flags.json) {
					process.stdout.write(`${JSON.stringify({ error: message, file: entry.sourceFile })}\n`);
				} else {
					process.stdout.write(`${chalk.red("failed")} ${describeImportEntry(entry)}: ${message}\n`);
				}
				process.exitCode = 1;
			}
		}
		return;
	}

	const store = await openLocalAuthCredentialStore();
	try {
		for (const entry of entries) {
			await store.upsertAuthCredential(entry.provider, entry.credential);
			if (!flags.json) process.stdout.write(`${chalk.green("imported")} ${describeImportEntry(entry)}\n`);
		}
	} finally {
		store.close();
	}
}

// ─── Migrate: local SQLite + env → broker ──────────────────────────────

interface MigratePlanEntry {
	source: "local-sqlite" | "env";
	provider: string;
	credential: AuthCredential;
	identity: string;
}

interface MigrateSkip {
	source: "local-sqlite" | "env";
	provider: string;
	identity: string;
	reason: string;
}

function credentialIdentity(provider: string, credential: AuthCredential): string {
	if (credential.type === "api_key") return "(api key)";
	const base = credential.email ?? credential.accountId ?? credential.projectId ?? `<${provider} oauth>`;
	return credential.orgId ? `${base} (${credential.orgName ?? credential.orgId})` : base;
}

/**
 * Whether the broker already holds this credential, so re-runs are idempotent.
 * An OAuth row is held when uploading it would replace a broker row (the store's
 * own identity match), so no upload overwrites the broker's newer refresh token,
 * or when a broker row is the same account stored under another identity key, so
 * no upload duplicates it. API keys collapse to a single one per provider.
 */
function brokerAlreadyHas(
	existing: readonly AuthCredentialSnapshotEntry[],
	provider: string,
	credential: AuthCredential,
): boolean {
	return existing.some(entry => {
		if (entry.provider !== provider) return false;
		if (credential.type === "api_key") return entry.credential.type === "api_key";
		return (
			entry.credential.type === "oauth" &&
			(matchesReplacementCredential(provider, entry.credential, entry.identityKey, credential) ||
				isSameOAuthAccount(entry.credential, credential))
		);
	});
}

async function runMigrate(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const brokerConfig = await resolveAuthBrokerConfig();
	if (!brokerConfig) {
		throw new Error(
			"`migrate` needs a broker connection. Set OMP_AUTH_BROKER_TOKEN_FILE, OMP_AUTH_BROKER_URL, or auth.broker.url in config.yml.",
		);
	}
	if (flags.fromLocal !== true) {
		throw new Error(
			"`omp auth-broker migrate` requires an explicit source. Pass `--from-local` to migrate from the local SQLite store and env vars.",
		);
	}

	const client = createAuthBrokerClient(brokerConfig);
	const snapshotResult = await client.fetchSnapshot();
	if (snapshotResult.status !== 200) throw new Error("Auth broker returned no snapshot");
	const existing = snapshotResult.snapshot.credentials;

	const plan: MigratePlanEntry[] = [];
	const skipped: MigrateSkip[] = [];

	// 1. Local SQLite rows.
	const localDbPath = getAgentDbPath();
	const localStore = await SqliteAuthCredentialStore.open(localDbPath);
	const plannedApiKeyProviders = new Set<string>();
	try {
		for (const row of localStore.listAuthCredentials()) {
			// Skip placeholder sentinels that pi-ai treats as "authenticated via
			// out-of-band mechanism" (Bedrock/Vertex `<authenticated>`). They
			// aren't real keys and uploading them would store garbage on the
			// broker. Mirrors the env-var path's guard below.
			if (row.credential.type === "api_key" && row.credential.key === "<authenticated>") {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity: "(api key)",
					reason: "placeholder sentinel '<authenticated>' is not a real key",
				});
				continue;
			}
			const identity = credentialIdentity(row.provider, row.credential);
			if (providerDeviceBound(row.provider)) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "login is bound to this machine's key and never leaves it",
				});
				continue;
			}
			if (row.credential.type === "oauth" && flags.includeOauth !== true) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "OAuth from local SQLite skipped by default (use --include-oauth)",
				});
				continue;
			}
			if (brokerAlreadyHas(existing, row.provider, row.credential)) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "already on broker",
				});
				continue;
			}
			if (row.credential.type === "api_key" && plannedApiKeyProviders.has(row.provider)) {
				skipped.push({
					source: "local-sqlite",
					provider: row.provider,
					identity,
					reason: "another local api_key for this provider already planned",
				});
				continue;
			}
			if (row.credential.type === "api_key") plannedApiKeyProviders.add(row.provider);
			plan.push({ source: "local-sqlite", provider: row.provider, credential: row.credential, identity });
		}
	} finally {
		localStore.close();
	}

	// 2. Env-var API keys (opt-in).
	if (flags.includeEnv === true) {
		for (const provider of listProvidersWithEnvKey()) {
			const envValue = getEnvApiKey(provider);
			if (!envValue) continue;
			if (envValue === "<authenticated>") continue; // Bedrock/Vertex sentinels — not literal keys.
			const credential: AuthCredential = { type: "api_key", key: envValue };
			if (brokerAlreadyHas(existing, provider, credential)) {
				skipped.push({
					source: "env",
					provider,
					identity: "(api key)",
					reason: "already on broker (provider has an api_key)",
				});
				continue;
			}
			// Also skip if local SQLite already produced an entry for this provider in this batch.
			if (plan.some(p => p.provider === provider && p.credential.type === "api_key")) {
				skipped.push({
					source: "env",
					provider,
					identity: "(api key)",
					reason: "local SQLite already supplied an api_key for this provider",
				});
				continue;
			}
			plan.push({ source: "env", provider, credential, identity: "(api key)" });
		}
	}

	if (flags.json) {
		process.stdout.write(
			`${JSON.stringify({
				dryRun: flags.dryRun === true,
				plan: plan.map(p => ({ source: p.source, provider: p.provider, identity: p.identity })),
				skipped,
			})}\n`,
		);
	} else {
		for (const skip of skipped) {
			process.stdout.write(
				`${chalk.yellow("skip")} [${skip.source}] ${skip.provider} ${skip.identity}: ${skip.reason}\n`,
			);
		}
	}

	if (plan.length === 0) {
		if (!flags.json) process.stdout.write("Nothing to migrate.\n");
		return;
	}

	if (flags.dryRun === true) {
		if (!flags.json) {
			process.stdout.write(`Dry run — would upload ${plan.length} credential(s):\n`);
			for (const entry of plan) {
				process.stdout.write(`  [${entry.source}] ${entry.provider} ${entry.identity}\n`);
			}
		}
		return;
	}

	for (const entry of plan) {
		try {
			await client.uploadCredential(entry.provider, entry.credential);
			if (!flags.json) {
				process.stdout.write(`${chalk.green("uploaded")} [${entry.source}] ${entry.provider} ${entry.identity}\n`);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (flags.json) {
				process.stdout.write(`${JSON.stringify({ error: message, provider: entry.provider })}\n`);
			} else {
				process.stdout.write(`${chalk.red("failed")} [${entry.source}] ${entry.provider}: ${message}\n`);
			}
			process.exitCode = 1;
		}
	}
}

async function runStatus(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	let cfg: AuthBrokerClientConfig | null;
	try {
		cfg = await resolveAuthBrokerConfig();
	} catch (error) {
		if (!(error instanceof AuthBrokerCredentialFileError)) throw error;
		if (flags.json) process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
		else process.stderr.write(`${error.message}\n`);
		process.exitCode = 1;
		return;
	}
	if (!cfg) {
		const message = "No auth broker configured. Set OMP_AUTH_BROKER_TOKEN_FILE or OMP_AUTH_BROKER_URL.";
		if (flags.json) process.stdout.write(`${JSON.stringify({ ok: false, reason: "not_configured" })}\n`);
		else process.stdout.write(`${chalk.yellow(message)}\n`);
		return;
	}
	const client = createAuthBrokerClient(cfg);
	try {
		const health = await client.healthz();
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ url: cfg.url, ...health, clientVersion: VERSION })}\n`);
		} else {
			const skew =
				health.version !== undefined && health.version !== VERSION
					? ` ${chalk.yellow(`differs from this omp (${VERSION})`)}`
					: "";
			process.stdout.write(`${chalk.green("OK")} ${cfg.url} (version=${health.version ?? "unknown"})${skew}\n`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, url: cfg.url, error: message })}\n`);
		} else {
			process.stdout.write(`${chalk.red("FAILED")} ${cfg.url}: ${message}\n`);
		}
		process.exitCode = 1;
	}
}

/** How long `token --rotate` waits for the broker to apply each digest file it writes. */
const ROTATE_APPLY_TIMEOUT_MS = 15_000;
/** The pause between two probes of the broker while `token --rotate` waits. */
const ROTATE_PROBE_INTERVAL_MS = 100;
/** How long the old bearer stays accepted after the client file holds the new one, for requests already sent. */
const ROTATE_GRACE_MS = 1_000;

/** What the broker answered a bearer: a snapshot, the marked 401 of a bearer it does not accept, or anything else. */
type BearerProbe = "accepted" | "rejected" | "unknown";

/**
 * One authenticated snapshot request to the broker at `url` with `bearer`, given up at `deadline` (epoch ms); a
 * failed connection or an answer after the deadline is `unknown`.
 */
async function probeBrokerBearer(url: string, bearer: string, deadline: number): Promise<BearerProbe> {
	try {
		const response = await fetch(`${url}/v1/snapshot`, {
			headers: { Authorization: `Bearer ${bearer}` },
			redirect: "error",
			signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
		});
		await response.body?.cancel().catch(() => {});
		if (response.status === 200) return "accepted";
		if (response.status === 401 && response.headers.get(AUTH_BROKER_BEARER_REJECTED_HEADER) === "1") {
			return "rejected";
		}
		return "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * Whether the broker at `url` answers each bearer as `expected` within {@link ROTATE_APPLY_TIMEOUT_MS}. Each probe
 * gets only the time left, and answers that arrive after the deadline do not count, so a slow broker fails the
 * wait at the deadline.
 */
async function brokerAnswers(url: string, expected: ReadonlyArray<readonly [string, BearerProbe]>): Promise<boolean> {
	const deadline = Date.now() + ROTATE_APPLY_TIMEOUT_MS;
	for (;;) {
		const answers = await Promise.all(expected.map(([bearer]) => probeBrokerBearer(url, bearer, deadline)));
		const left = deadline - Date.now();
		if (left <= 0) return false;
		if (answers.every((answer, index) => answer === expected[index][1])) return true;
		await Bun.sleep(Math.min(ROTATE_PROBE_INTERVAL_MS, left));
	}
}

/**
 * The digests in a digest file's text, as the broker reads them: one or two distinct lowercase SHA-256 lines, only
 * the last newline optional; `undefined` for any other text.
 */
function parseDigestFile(text: string): string[] | undefined {
	const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
	const valid = lines.length <= 2 && new Set(lines).size === lines.length;
	return valid && lines.every(line => /^[a-f0-9]{64}$/.test(line)) ? lines : undefined;
}

/**
 * `token --rotate`: give a running digest-file broker (`serve --bearer-digests-file`) and the clients of one
 * credential file a new bearer, with no restart. Under a lock on the digest file it
 * 0. checks, before it changes any file, that the digest file lists the client file's bearer alone and that the
 *    broker accepts that bearer. A stale client file, or a digest file that already lists two bearers (the most
 *    the broker accepts, so one more cannot be staged beside them), stops the command with every file unchanged;
 * 1. generates a bearer and replaces the digest file with the client file's bearer and the new one;
 * 2. waits until the broker accepts both, else puts the digest file back and stops with the client file unchanged;
 * 3. replaces the client file with the new bearer (mode 0600), which each client rereads before its next request;
 * 4. after {@link ROTATE_GRACE_MS}, replaces the digest file with the new bearer alone, and waits until the broker
 *    refuses the old bearer with the marked 401 and still accepts the new one.
 * Each file is replaced in one rename, so the broker and the clients never read half of one. The digest file keeps
 * its mode. A rotation interrupted between steps 1 and 4 leaves two digests; step 0 then refuses, and names the
 * line that is not the client file's, for the operator to remove. No output or error holds either bearer.
 */
async function rotateBrokerBearer(flags: AuthBrokerCommandArgs["flags"]): Promise<void> {
	const digestsFile = flags.bearerDigestsFile;
	const clientFlag = flags.clientFile;
	if (flags.regenerate) throw new Error("`token --rotate` does not take --regenerate");
	if (!digestsFile || !clientFlag) {
		throw new Error("`token --rotate` needs --bearer-digests-file=<path> and --client-file=<path>");
	}
	const clientFile = path.resolve(clientFlag);
	const url = await withFileLock(digestsFile, async () => {
		let current: AuthBrokerClientConfig;
		try {
			current = await readBrokerCredentialFile(clientFile);
		} catch (error) {
			const reason = error instanceof AuthBrokerCredentialFileError ? error.message : "could not be read";
			throw new Error(`The client file ${clientFile}: ${reason}`);
		}
		const uid = process.getuid?.();
		if (uid !== undefined && (await fs.stat(clientFile)).uid !== uid) {
			throw new Error(`Run \`token --rotate\` as the user that owns ${clientFile}, which its clients require`);
		}
		const brokerUrl = (flags.url ?? current.url).replace(/\/+$/, "");
		const previous = await fs.readFile(digestsFile, "utf8");
		const mode = (await fs.stat(digestsFile)).mode & 0o777;
		const digest = (bearer: string): string => Bun.SHA256.hash(bearer, "hex");
		const listed = parseDigestFile(previous);
		if (!listed) {
			throw new Error(
				`${digestsFile} is not a digest file the broker reads (one or two distinct SHA-256 lines); no file changed`,
			);
		}
		const clientLine = listed.indexOf(digest(current.token));
		if (clientLine < 0) {
			throw new Error(
				`The bearer in ${clientFile} is not listed in ${digestsFile}, so it is not one the broker accepts; no file changed`,
			);
		}
		if (listed.length > 1) {
			throw new Error(
				`${digestsFile} already lists two bearers, the most the broker accepts: remove line ${2 - clientLine}, which is not the bearer in ${clientFile}, if no client needs it, then run the command again; no file changed`,
			);
		}
		if (!(await brokerAnswers(brokerUrl, [[current.token, "accepted"]]))) {
			throw new Error(
				`The broker at ${brokerUrl} did not accept the bearer in ${clientFile} within ${ROTATE_APPLY_TIMEOUT_MS / 1000} s; no file changed`,
			);
		}
		const bearer = generateToken();
		await writeFileAtomically(digestsFile, `${digest(current.token)}\n${digest(bearer)}\n`, mode);
		if (
			!(await brokerAnswers(brokerUrl, [
				[current.token, "accepted"],
				[bearer, "accepted"],
			]))
		) {
			await writeFileAtomically(digestsFile, previous, mode);
			throw new Error(
				`The broker at ${brokerUrl} did not accept both bearers within ${ROTATE_APPLY_TIMEOUT_MS / 1000} s; the digest file is restored and ${clientFile} is unchanged`,
			);
		}
		await writeFileAtomically(clientFile, `${JSON.stringify({ url: current.url, token: bearer })}\n`, 0o600);
		await Bun.sleep(ROTATE_GRACE_MS);
		await writeFileAtomically(digestsFile, `${digest(bearer)}\n`, mode);
		if (
			!(await brokerAnswers(brokerUrl, [
				[current.token, "rejected"],
				[bearer, "accepted"],
			]))
		) {
			throw new Error(
				`The broker at ${brokerUrl} did not refuse the old bearer and accept the new one within ${ROTATE_APPLY_TIMEOUT_MS / 1000} s of the old digest's removal; ${clientFile} holds the new bearer`,
			);
		}
		return brokerUrl;
	});
	process.stdout.write(
		flags.json
			? `${JSON.stringify({ ok: true, url, clientFile, bearerDigestsFile: digestsFile })}\n`
			: `Rotated the auth-broker bearer: ${clientFile} holds the new one, and ${url} refuses the old one.\n`,
	);
}

export async function runAuthBrokerCommand(cmd: AuthBrokerCommandArgs): Promise<void> {
	switch (cmd.action) {
		case "serve":
			await runServe(cmd.flags);
			return;
		case "token":
			if (cmd.flags.rotate) await rotateBrokerBearer(cmd.flags);
			else await printTokenFile(getTokenFilePath(), cmd.flags);
			return;
		case "login":
			await runLogin(cmd.flags);
			return;
		case "logout":
			await runLogout(cmd.flags);
			return;
		case "import":
			await runImport(cmd.flags);
			return;
		case "migrate":
			await runMigrate(cmd.flags);
			return;
		case "status":
			await runStatus(cmd.flags);
			return;
		case "list":
			await runList(cmd.flags);
			return;
		default: {
			// Exhaustive check.
			const _exhaustive: never = cmd.action;
			throw new Error(`Unknown auth-broker action: ${String(_exhaustive)}`);
		}
	}
}

export { ACTIONS as AUTH_BROKER_ACTIONS };

// Touch `$` so Bun's tree-shaker keeps the shell helper imported (used by future verbs).
void $;
