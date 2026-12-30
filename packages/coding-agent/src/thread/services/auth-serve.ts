/**
 * The serving half of the `AuthStorage` wire protocol (`./auth-protocol`), shared by the two owners a client can
 * reach: main's `AuthStorage` when it holds the store itself (`./auth`, for subagent workers), and the auth thread
 * (`../../session/auth-thread-entry`), which holds the process's one store and serves main and every worker.
 *
 * Per client it keeps what the client took: `sessions.restrict` leases by the id the client knows, and listener
 * subscriptions; {@link AuthClientState.release} gives them back when the client goes.
 */
import type { AuthStorage, SessionRestrictionLease, SessionsApi, UsageProvider } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerError,
	AuthBrokerRemovalNotRecordedError,
	AuthBrokerStreamUnsupportedError,
} from "@oh-my-pi/pi-ai/auth-broker";
import { getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import {
	AccountPoolUnavailableError,
	ApiKeyRequiredError,
	ConfigurationError,
	LoginCancelledError,
	MissingApiKeyError,
	OAuthError,
	OAuthRefreshUnavailableError,
	OnPromptRequiredError,
	ProviderDisabledError,
} from "@oh-my-pi/pi-ai/error";
import { logger } from "@oh-my-pi/pi-utils";
import { type RpcServe, registerRpcError, rpcSync } from "../rpc";
import type {
	AuthAvailabilityTable,
	AuthStorageProtocol,
	BaseUrlTable,
	ProviderAuthAvailability,
} from "./auth-protocol";
import { trackWorkerSubscription } from "./support";

/** One `sessions.restrict` lease a client holds, by the id it knows. */
interface HeldLease {
	readonly storage: AuthStorage;
	readonly provider: string;
	readonly sessionId: string;
	readonly lease: SessionRestrictionLease;
}

/** What one client took from the serving `AuthStorage`, given back when it goes. */
export class AuthClientState {
	readonly leases = new Map<number, HeldLease>();
	readonly subscriptions = new Set<() => void>();
	#nextLease = 1;

	hold(lease: HeldLease): number {
		const id = this.#nextLease++;
		this.leases.set(id, lease);
		return id;
	}

	release(): void {
		for (const held of this.leases.values())
			held.storage.sessions.unrestrict(held.provider, held.sessionId, held.lease);
		this.leases.clear();
		// Each unsubscribe deletes its own (already visited) entry, which Set iteration tolerates.
		for (const unsubscribe of this.subscriptions) unsubscribe();
	}
}

/** How one owner serves the protocol where the two owners differ. */
export interface ServeAuthStorageOptions {
	/**
	 * `sessions.permitsIdentity` for a `SessionsApi` that may lack it (main's registry helper warns once per
	 * provider); the auth thread's own `SessionAffinity` always has it.
	 */
	readonly permitsIdentity: (
		sessions: SessionsApi,
		provider: string,
		sessionId: string,
		identityKey: string | undefined,
	) => boolean;
	/**
	 * The auth thread installed coding-agent's `!command` resolver itself, with its cache and backoff: a client's
	 * `keys.setResolver` (a function on the client's thread) is dropped, so no key lookup calls back into a client.
	 */
	readonly ownsResolver?: boolean;
}

const kUsageProviderView = Symbol("thread.auth.usageProviderView");

/** Swallow a rejection from a client callback (its link may be closing); returns nothing either way. */
export function settleQuietly(result: unknown): void {
	if (result instanceof Promise) {
		result.catch((error: unknown) => logger.debug("Auth client callback failed", { error: String(error) }));
	}
}

function tableResolver(table: BaseUrlTable | undefined): ((provider: string) => string | undefined) | undefined {
	return table ? provider => table[provider] : undefined;
}

function isUsageProvider(value: unknown): value is UsageProvider {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "fetchUsage") === "function";
}

/**
 * What a client receives for `usage.providerFor`: the same provider with its
 * synchronous hooks marked `rpcSync`, cached on the provider so repeated
 * lookups export the same functions.
 */
function usageProviderView(provider: UsageProvider): UsageProvider {
	const cached: unknown = Reflect.get(provider, kUsageProviderView);
	if (isUsageProvider(cached)) return cached;
	const view: UsageProvider = {
		id: provider.id,
		cacheVersion: provider.cacheVersion,
		validatesCredentials: provider.validatesCredentials,
		retainLastGoodOnFailure: provider.retainLastGoodOnFailure,
		failureBackoffMs: provider.failureBackoffMs,
		fetchUsage: (params, ctx) => provider.fetchUsage(params, ctx),
	};
	const parse = provider.parseRateLimitHeaders;
	if (parse)
		view.parseRateLimitHeaders = rpcSync((headers, now, context) => parse.call(provider, headers, now, context));
	const supports = provider.supports;
	if (supports) view.supports = rpcSync(params => supports.call(provider, params));
	Reflect.set(provider, kUsageProviderView, view);
	return view;
}

/** Answer `keys.availabilityOf`: see {@link AuthStorageProtocol}. */
function providerAvailability(storage: AuthStorage, provider: string): ProviderAuthAvailability {
	return {
		source: storage.keys.source(provider),
		keyless: storage.keys.keyless(provider),
		oauth: storage.credentials.hasOAuth(provider),
	};
}

/** Answer `keys.availability`: see {@link AuthStorageProtocol}. */
function authAvailability(storage: AuthStorage, providers: readonly string[]): AuthAvailabilityTable {
	const domain = new Set<string>(getBundledProviders());
	for (const provider in storage.credentials.all()) domain.add(provider);
	for (const provider of providers) domain.add(provider);
	const table: AuthAvailabilityTable = {};
	for (const provider of domain) table[provider] = providerAvailability(storage, provider);
	return table;
}

/** The owner-side implementation of {@link AuthStorageProtocol} for one client. */
export function serveAuthStorage(
	state: AuthClientState,
	options: ServeAuthStorageOptions,
): RpcServe<AuthStorage, AuthStorageProtocol> {
	return {
		"credentials.generation": storage => storage.credentials.generation,
		"credentials.onGeneration": (storage, listener) =>
			trackWorkerSubscription(
				state.subscriptions,
				storage.credentials.onGeneration(generation => settleQuietly(listener(generation))),
			),
		"credentials.onDisabled": (storage, listener) =>
			trackWorkerSubscription(state.subscriptions, storage.credentials.onDisabled(listener)),
		"credentials.reload": storage => storage.credentials.reload(),
		"credentials.poll": storage => storage.credentials.poll(),
		"credentials.revalidate": storage => storage.credentials.revalidate(),
		"credentials.get": (storage, provider) => storage.credentials.get(provider),
		"credentials.all": storage => storage.credentials.all(),
		"credentials.list": (storage, provider) => storage.credentials.list(provider),
		"credentials.has": (storage, provider) => storage.credentials.has(provider),
		"credentials.hasOAuth": (storage, provider) => storage.credentials.hasOAuth(provider),
		"credentials.hasSubscription": (storage, provider) => storage.credentials.hasSubscription(provider),
		"credentials.getOAuth": (storage, provider) => storage.credentials.getOAuth(provider),
		"credentials.set": (storage, provider, credential) => storage.credentials.set(provider, credential),
		"credentials.upsert": (storage, provider, credential) => storage.credentials.upsert(provider, credential),
		"credentials.remove": (storage, provider) => storage.credentials.remove(provider),
		"credentials.removeById": (storage, provider, id) => storage.credentials.removeById(provider, id),
		"credentials.disable": (storage, id, cause) => storage.credentials.disable(id, cause),
		"credentials.listDisabled": (storage, provider, signal) => storage.credentials.listDisabled(provider, signal),
		"credentials.snapshot": storage => storage.credentials.snapshot(),

		"keys.get": (storage, provider, sessionId, keyOptions) => storage.keys.get(provider, sessionId, keyOptions),
		"keys.prefetchUsage": (storage, provider, sessionId, keyOptions) =>
			storage.keys.prefetchUsage(provider, sessionId, keyOptions),
		"keys.getWithCredential": (storage, provider, sessionId, keyOptions) =>
			storage.keys.getWithCredential(provider, sessionId, keyOptions),
		"keys.peek": (storage, provider, peekOptions) => storage.keys.peek(provider, peekOptions),
		"keys.source": (storage, provider, sourceOptions) => storage.keys.source(provider, sourceOptions),
		"keys.availability": (storage, providers) => authAvailability(storage, providers),
		"keys.availabilityOf": (storage, provider) => providerAvailability(storage, provider),
		"keys.describe": (storage, provider, sessionId) => storage.keys.describe(provider, sessionId),
		"keys.setRuntime": (storage, provider, apiKey) => storage.keys.setRuntime(provider, apiKey),
		"keys.removeRuntime": (storage, provider) => storage.keys.removeRuntime(provider),
		"keys.setConfig": (storage, provider, config, configOptions) =>
			storage.keys.setConfig(provider, config, configOptions),
		"keys.removeConfig": (storage, provider) => storage.keys.removeConfig(provider),
		"keys.clearConfig": storage => storage.keys.clearConfig(),
		"keys.setResolver": (storage, resolver) => {
			if (options.ownsResolver) return;
			storage.keys.setResolver(resolver);
		},
		"keys.resolver": (storage, provider, resolverOptions) => storage.keys.resolver(provider, resolverOptions),

		"oauth.login": (storage, provider, ctrl) => storage.oauth.login(provider, ctrl),
		"oauth.access": (storage, provider, sessionId, keyOptions) =>
			storage.oauth.access(provider, sessionId, keyOptions),
		"oauth.accessAll": (storage, provider, keyOptions) => storage.oauth.accessAll(provider, keyOptions),
		"oauth.accessById": (storage, provider, id, keyOptions) => storage.oauth.accessById(provider, id, keyOptions),
		"oauth.accounts": (storage, provider, sessionId) => storage.oauth.accounts(provider, sessionId),
		"oauth.identity": (storage, provider, sessionId) => storage.oauth.identity(provider, sessionId),
		"oauth.policy": (storage, provider, identity) => storage.oauth.policy(provider, identity),
		"oauth.refresh": (storage, id, signal, refreshOptions) => storage.oauth.refresh(id, signal, refreshOptions),

		"sessions.pin": (storage, provider, sessionId, credentialId, pinOptions) =>
			storage.sessions.pin(provider, sessionId, credentialId, pinOptions),
		"sessions.inherit": (storage, source, target, table) =>
			storage.sessions.inherit(
				source,
				target,
				table ? (provider, explicit) => table[provider]?.[explicit ? 1 : 0] ?? false : undefined,
			),
		"sessions.restrict": (storage, provider, sessionId, identityKeys) =>
			state.hold({
				storage,
				provider,
				sessionId,
				lease: storage.sessions.restrict(provider, sessionId, identityKeys),
			}),
		"sessions.unrestrict": (storage, provider, sessionId, id) => {
			const held = state.leases.get(id);
			if (!held || held.storage !== storage) return;
			storage.sessions.unrestrict(provider, sessionId, held.lease);
			// A call naming another session is a no-op that leaves the lease usable, as in-process.
			if (held.provider === provider && held.sessionId === sessionId) state.leases.delete(id);
		},
		"sessions.permits": (storage, provider, sessionId, credentialId) =>
			storage.sessions.permits(provider, sessionId, credentialId),
		// A client's key retry asks once `sessions.permits` refused a disabled login. A `SessionsApi` without
		// `permitsIdentity` cannot place it in the session's pool: the answer is no, so the client waits for no
		// such login (fail closed).
		"sessions.permitsIdentity": (storage, provider, sessionId, identityKey) =>
			options.permitsIdentity(storage.sessions, provider, sessionId, identityKey),
		"sessions.release": (storage, provider, sessionId) => storage.sessions.release(provider, sessionId),

		"usage.reports": (storage, reportOptions) =>
			storage.usage.reports({
				provider: reportOptions?.provider,
				signal: reportOptions?.signal,
				baseUrlResolver: tableResolver(reportOptions?.baseUrls),
			}),
		"usage.ingestHeaders": (storage, provider, headers, ingestOptions) =>
			storage.usage.ingestHeaders(provider, headers, ingestOptions),
		"usage.invalidate": (storage, provider, signal) => storage.usage.invalidate(provider, signal),
		"usage.history": (storage, query) => storage.usage.history(query),
		"usage.observe": (storage, entry) => storage.usage.observe(entry),
		"usage.recordClient": (storage, report) => storage.usage.recordClient(report),
		"usage.clientSummary": (storage, sinceMs) => storage.usage.clientSummary(sinceMs),
		"usage.providerFor": (storage, provider) => {
			const usageProvider = storage.usage.providerFor(provider);
			return usageProvider ? usageProviderView(usageProvider) : undefined;
		},
		"usage.reportingModelIds": (storage, provider, modelIds, reports) =>
			storage.usage.reportingModelIds(provider, modelIds, reports),
		"usage.setProvider": (storage, provider, usageProvider, apiKey) =>
			storage.usage.setProvider(provider, usageProvider, apiKey),
		"usage.removeProvider": (storage, provider) => storage.usage.removeProvider(provider),

		"health.model": (storage, provider, healthOptions) => storage.health.model(provider, healthOptions),
		"health.check": (storage, checkOptions) => {
			if (!checkOptions) return storage.health.check();
			const { baseUrls, ...rest } = checkOptions;
			return storage.health.check({ ...rest, baseUrlResolver: tableResolver(baseUrls) });
		},

		"limits.markReached": (storage, provider, sessionId, markOptions) =>
			storage.limits.markReached(provider, sessionId, markOptions),
		"limits.rotate": (storage, provider, sessionId, rotateOptions) =>
			storage.limits.rotate(provider, sessionId, rotateOptions),
		"limits.invalidateMatching": (storage, provider, apiKey, invalidateOptions) =>
			storage.limits.invalidateMatching(provider, apiKey, invalidateOptions),

		"resets.list": (storage, listOptions) => {
			if (!listOptions) return storage.resets.list();
			const { baseUrls, ...rest } = listOptions;
			return storage.resets.list({ ...rest, baseUrlResolver: tableResolver(baseUrls) });
		},
		"resets.redeem": (storage, redeemOptions) => {
			const { baseUrls, ...rest } = redeemOptions;
			return storage.resets.redeem({ ...rest, baseUrlResolver: tableResolver(baseUrls) });
		},

		"blocks.list": (storage, credentialIds) => storage.blocks.list(credentialIds),
		"blocks.upsert": (storage, block) => storage.blocks.upsert(block),
		"blocks.delete": (storage, credentialId, providerKey, blockScope) =>
			storage.blocks.delete(credentialId, providerKey, blockScope),
		"blocks.deleteAll": (storage, credentialId) => storage.blocks.deleteAll(credentialId),

		setAccountPolicies: (storage, config) => storage.setAccountPolicies(config),
	};
}

let authErrorsRegistered = false;

/** Rebuild pi-ai auth errors by class on the receiving thread so `instanceof` checks keep working. */
export function registerAuthErrors(): void {
	if (authErrorsRegistered) return;
	authErrorsRegistered = true;
	registerRpcError("MissingApiKeyError", message => new MissingApiKeyError(undefined, message));
	registerRpcError("AccountPoolUnavailableError", message => {
		// A worker's turn must read the pool error's own class: that is what makes its key
		// failure retryable rather than the end of the turn.
		const error = new AccountPoolUnavailableError("", undefined);
		error.message = message;
		return error;
	});
	registerRpcError("OAuthRefreshUnavailableError", message => {
		const error = new OAuthRefreshUnavailableError("", undefined);
		error.message = message;
		return error;
	});
	registerRpcError("OnPromptRequiredError", message => {
		const error = new OnPromptRequiredError("");
		error.message = message;
		return error;
	});
	registerRpcError("ProviderDisabledError", message => {
		const error = new ProviderDisabledError("", "");
		error.message = message;
		return error;
	});
	registerRpcError("ApiKeyRequiredError", message => new ApiKeyRequiredError(message));
	registerRpcError("LoginCancelledError", message => new LoginCancelledError(message));
	registerRpcError("OAuthError", message => new OAuthError(message));
	registerRpcError("ConfigurationError", message => new ConfigurationError(message));
	registerRpcError("AuthBrokerError", message => new AuthBrokerError(message));
	registerRpcError("AuthBrokerStreamUnsupportedError", message => new AuthBrokerStreamUnsupportedError(message));
	registerRpcError("AuthBrokerRemovalNotRecordedError", message => {
		const error = new AuthBrokerRemovalNotRecordedError("", []);
		error.message = message;
		return error;
	});
}
