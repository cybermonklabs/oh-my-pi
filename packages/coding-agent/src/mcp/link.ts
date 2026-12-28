/**
 * A session's connection to one MCP server: a tunnel to the unit the MCP host
 * runs for it.
 *
 * The link is the only transport a session has. It speaks MCP 2026-07-28 as
 * newline-delimited JSON-RPC, owns request deadlines and cancellation, and
 * keeps itself attached: when the tunnel drops it takes a new one and tells
 * its owner, so nothing above it deals with processes, sockets or handshakes.
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { PendingRequestMap } from "@oh-my-pi/pi-utils/host-work";
import {
	createMCPJsonRpcError,
	MCPLocalTimeoutError,
	MCPTransportError,
	type MCPTransportKind,
	normalizeMCPTransportError,
	unsentMCPTransportError,
} from "./errors";
import { mcpHostAccess } from "./host/access";
import {
	decodeHostError,
	encodeJsonLine,
	JsonLineDecoder,
	MCP_CACHE_ONLY,
	MCP_CREDENTIALS_METHOD,
	MCP_RESTART_METHOD,
	MCP_ROOTS_METHOD,
	MCP_STATUS_METHOD,
	type McpAttachment,
	type McpEra,
	type McpHostAccess,
	type McpResolveResult,
	type McpRemoteSpec,
	type McpServerSpec,
	type McpUpstreamStatus,
	mcpIdentity,
	OmpMeta,
} from "./host/contract";
import { routeProgressNotification, withProgressToken } from "./progress";
import { MCP_SUBSCRIPTION_ACKNOWLEDGED, MCPErrorCode, subscriptionIdOf, withRequestMeta } from "./protocol";
import { isMCPTimeoutEnabled, type MCPRequestDeadline, resolveMCPRequestDeadline } from "./timeout";
import {
	type JsonRpcError,
	MCPNotificationMethods,
	type MCPRequestOptions,
	type MCPToolDefinition,
	type MCPRoot,
	type MCPTransport,
} from "./types";

const LISTEN_METHOD = "subscriptions/listen";
const CANCELLED_METHOD = "notifications/cancelled";

const UpstreamStatus = type({
	era: "'modern' | 'legacy'",
	state: "'idle' | 'starting' | 'running' | 'failed'",
	"pid?": "number",
	links: "number",
	"exit?": { "code?": "number", "signal?": "number", stderr: "string" },
});

/** Construction parameters of a {@link HostLink}. */
export interface HostLinkOptions {
	/** Configured server name, for the host's board label and log lines. */
	name: string;
	spec: McpServerSpec;
	/** Id of the owning MCP manager: the owner of a handshake-era unit. */
	instance: string;
	/** Roots sent to the host on every attach and on {@link HostLink.setRoots}. */
	roots: () => MCPRoot[];
	/** Linger of an unleased modern unit, in milliseconds. */
	idleMs: number;
	/** The server's configured request timeout in milliseconds; absent selects the default deadlines. */
	timeout?: number;
	/** Where the units live; the process-wide host by default. */
	access?: McpHostAccess;
	/** Discovery and lists must not start or revalidate the upstream. */
	cacheOnly?: boolean;
}

/** What a new attachment means for the link's owner. */
export interface HostLinkReattach {
	/**
	 * The link now reaches another server identity (other credentials, another
	 * working directory): nothing subscribed to or memoized from the previous
	 * one applies. False when the same unit was attached again.
	 */
	identityChanged: boolean;
	/** The first attachment replaced tool-only availability with real discovery. */
	seeded?: boolean;
}

interface PendingRequest {
	resolve(value: unknown): void;
	reject(error: Error): void;
	onProgress?: MCPRequestOptions["onProgress"];
	/** The host acknowledged this `subscriptions/listen`: it is a stream now and has no deadline. */
	acknowledged?: () => void;
	/** The attachment the request was written to: the only one that may ask credentials to resume it. */
	attached: Attached;
	/** Set by whoever waits for credentials to resume the request; called once it settled. */
	ended?: () => void;
}

/** One attachment and the lines waiting for its tunnel to drain. */
interface Attached {
	host: McpAttachment;
	era: McpEra;
	/** Unwritten lines in order; `id` names the request a line carries, so it can still be withdrawn. */
	backlog: { line: string; id?: number }[];
	draining: boolean;
	/** Requests written to this attachment that have not settled. */
	requests: number;
	/**
	 * The spec with the fresh credentials one of this attachment's requests
	 * obtained to resume its stream, once the link moved its later work to
	 * them. The attachment then only finishes the requests it carries and
	 * closes after the last.
	 */
	refreshed?: McpRemoteSpec;
}

/** Who waits for a credential refresh of {@link HostLink}, whichever of them started it. */
interface RefreshWaiters {
	/** Ids of accepted requests whose resumption the server refused; created by the first of them. */
	resumed?: Set<number>;
	/**
	 * A request the server refused outright joined. As in ordinary recovery,
	 * the refresh then belongs to the link: it retargets even if that request
	 * gave up meanwhile.
	 */
	reissue: boolean;
}

function isRequestId(value: unknown): value is string | number {
	return typeof value === "string" || typeof value === "number";
}

function isUnauthorized(error: unknown): boolean {
	return (
		error instanceof MCPTransportError &&
		error.failure === "http_status" &&
		(error.code === 401 || error.code === 403)
	);
}

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

/** {@link MCPTransport} over a tunnel to the MCP host unit of one server. */
export class HostLink implements MCPTransport {
	/** Remains dormant until a request other than a cache-only catalog read or list subscription. */
	cacheOnly: boolean;
	readonly #name: string;
	readonly #instance: string;
	readonly #roots: () => MCPRoot[];
	readonly #idleMs: number;
	readonly #timeout: number | undefined;
	readonly #timeoutOrigin = Symbol();
	readonly #injectedAccess: McpHostAccess | undefined;
	readonly #pending = new PendingRequestMap<string | number, PendingRequest>("MCP host replies");
	#spec: McpServerSpec;
	#access: McpHostAccess | undefined;
	#offReconnect: (() => void) | undefined;
	#attached: Attached | undefined;
	/**
	 * Bumped whenever the attachment is superseded: lost, retargeted, closed.
	 * Whatever was started for an earlier value — an attach, a credential
	 * refresh — finds itself stale after its next await and lets go of what it
	 * acquired instead of applying it.
	 */
	#generation = 0;
	/** Settles (never rejects) when the newest attachment being taken is decided; requests wait on it. */
	#retaking: Promise<void> | undefined;
	/** The credential refresh under way, the generation whose credentials were refused, and who waits for it. */
	#authRefresh: { generation: number; outcome: Promise<boolean>; waiters: RefreshWaiters } | undefined;
	/** The era re-probe under way and the generation whose modern attachment was rejected. */
	#eraRecovery: { generation: number; outcome: Promise<void> } | undefined;
	/**
	 * Generation attached by a credential refresh whose owner is still
	 * reloading the server. A refusal of those credentials ends the recovery
	 * instead of minting again.
	 */
	#recovering: number | undefined;
	#status: McpUpstreamStatus | undefined;
	#lastId = 0;
	#everAttached = false;
	#closed = false;
	/** Credential resolution shared by requests making the dormant link live. */
	#activating: Promise<void> | undefined;
	#catalogSeed: MCPToolDefinition[] | undefined;
	/** First-use calls wait for real discovery; the discovery requests themselves must not wait on it. */
	#activationCatalog: Promise<void> | undefined;

	/** Resolve live credentials before the first request that ends the link's dormancy is sent. */
	onActivate?: () => void | Promise<void>;
	/** Import an old catalog only after the host has no matching stored answer. */
	onCatalogMiss?: () => MCPToolDefinition[] | undefined;
	/** The link lost its attachment and could not take a new one. */
	onClose?: () => void;
	onError?: (error: Error) => void;
	/** Every host notification except status, progress and the end of one of this link's requests. */
	onNotification?: (method: string, params: unknown) => void;
	/** The upstream's state as the host reports it: after each attach and on every change. */
	onStatus?: (status: McpUpstreamStatus) => void;
	/**
	 * A new attachment replaced a lost or retargeted one: every
	 * `subscriptions/listen` of the old one is over. After a credential
	 * refresh the link treats requests as part of that recovery until the
	 * returned promise settles: a 401/403 among them is final.
	 */
	onReattach?: (change: HostLinkReattach) => void | Promise<void>;
	/**
	 * Called on a 401/403 from a remote server, at the era probe of an attach
	 * or on a request; headers back retarget the link and retry a request
	 * other than a tool call once. Also
	 * called when the server refuses to resume the stream of a request it
	 * accepted: the host resumes it with the headers back, and the link moves
	 * its later requests to them while those in flight finish where they are.
	 */
	onAuthError?: () => Promise<Record<string, string> | null>;

	constructor(options: HostLinkOptions) {
		this.#name = options.name;
		this.#spec = options.spec;
		this.#instance = options.instance;
		this.#roots = options.roots;
		this.#idleMs = options.idleMs;
		this.#timeout = options.timeout;
		this.#injectedAccess = options.access;
		this.cacheOnly = options.cacheOnly ?? false;
	}

	/** Tool-only availability, without an attachment, era, capabilities or instructions. */
	get catalogSeed(): MCPToolDefinition[] | undefined {
		return this.#catalogSeed;
	}

	/** Import verified legacy tools into the host store without claiming a protocol attachment. */
	async importCatalog(signal?: AbortSignal): Promise<MCPToolDefinition[] | undefined> {
		signal?.throwIfAborted();
		if (!this.cacheOnly) return undefined;
		const seed = this.onCatalogMiss?.();
		if (seed === undefined) return undefined;
		const generation = this.#generation;
		const access = this.#access ?? this.#injectedAccess ?? (await mcpHostAccess());
		const result = await access.resolve({ ...this.#spec, cacheOnly: true, catalogSeed: seed }, signal);
		this.#assertCurrent(generation);
		signal?.throwIfAborted();
		if (result.seed === undefined) return undefined;
		const attached = this.#attached;
		this.#attached = undefined;
		this.#everAttached = false;
		this.#catalogSeed = result.seed;
		this.#failPending(this.#closedError("MCP catalog replaced by tool-only availability"));
		attached?.host.tunnel.close();
		attached?.host.release();
		return result.seed;
	}

	get connected(): boolean {
		return this.#attached !== undefined;
	}

	/** Whether the link lost its attachment and is taking a new one right now. */
	get reattaching(): boolean {
		return this.#retaking !== undefined;
	}

	/** The server this link currently reaches. */
	get spec(): McpServerSpec {
		return this.#spec;
	}

	/** The latest upstream status the host reported, if any. */
	get status(): McpUpstreamStatus | undefined {
		return this.#status;
	}

	/**
	 * Resolve the server's era and attach to its unit.
	 *
	 * @throws whatever the host reports: an `MCPTransportError` when the server cannot be probed, the abort reason of `signal`.
	 */
	async connect(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (this.#attached) return;
		await this.#attach(this.#generation, signal, true);
	}

	/**
	 * Send one request and resolve with its result. Waiting for the link to
	 * re-attach or for refreshed credentials counts against the request's own
	 * deadline and ends with its signal, as does re-probing a rejected era.
	 *
	 * @throws MCPTransportError on a server error, a host-reported failure, a deadline, a lost tunnel or params that cannot be serialized; the abort reason when `options.signal` aborts.
	 */
	async request<T = unknown>(
		method: string,
		params?: Record<string, unknown>,
		options?: MCPRequestOptions,
	): Promise<T> {
		if (options?.signal?.aborted) throw abortReason(options.signal);
		const deadline = resolveMCPRequestDeadline(this.#timeout, method, params);
		const meta = params?._meta;
		if (this.cacheOnly && method !== LISTEN_METHOD && !(isRecord(meta) && meta[OmpMeta.cache] === MCP_CACHE_ONLY)) {
			this.cacheOnly = false;
			const activating = Promise.resolve()
				.then(() => this.onActivate?.())
				.catch(error => {
					this.cacheOnly = true;
					throw error;
				})
				.finally(() => {
					if (this.#activating === activating) this.#activating = undefined;
				});
			this.#activating = activating;
		}
		const ran = { generation: this.#generation };
		try {
			return await this.#exchange<T>(method, params, options, deadline, ran);
		} catch (error) {
			if (!isUnauthorized(error)) throw error;
			const refresh = this.#awaitShared(
				this.#refreshAuth(ran.generation),
				options?.signal,
				deadline.timeoutMs,
				Date.now(),
			);
			// The server read the refused tool call, which may have acted first: fresh credentials serve the next call only.
			if (method === "tools/call") {
				await refresh.catch(() => false);
				throw error;
			}
			if (!(await refresh)) throw error;
			return await this.#exchange<T>(method, params, options, deadline, ran);
		}
	}

	async notify(method: string, params?: Record<string, unknown>): Promise<void> {
		const attached = this.#attached;
		if (!attached) throw this.#notConnected();
		this.#writeLine(attached, encodeJsonLine({ jsonrpc: "2.0", method, params: params ?? {} }));
	}

	/**
	 * Stop the upstream now and clear its crash history; the next request starts a fresh one.
	 *
	 * @throws MCPTransportError when the link is not attached.
	 */
	async restart(): Promise<void> {
		await this.notify(MCP_RESTART_METHOD);
	}

	/** Send the current roots to the host; a detached link sends them when it attaches. */
	setRoots(): void {
		const attached = this.#attached;
		if (attached) this.#sendRoots(attached);
	}

	/**
	 * Whether the process-wide host is now elsewhere than where this link is
	 * attached (`mcp.shared` was toggled, or the daemon came or went). Such a
	 * link moves with {@link retarget}; a restart would reach the old host.
	 */
	async hostMoved(): Promise<boolean> {
		if (this.#injectedAccess || !this.#access) return false;
		return (await mcpHostAccess()).shared !== this.#access.shared;
	}

	/**
	 * Point the link at `spec`: drop the current attachment, failing its
	 * in-flight requests, and attach to the unit of the new one. A retarget
	 * that starts before this one finished supersedes it.
	 *
	 * @throws when the new unit cannot be attached (the link is then detached and `onClose` has fired), or when a newer retarget or `close()` superseded this one.
	 */
	async retarget(spec: McpServerSpec, signal?: AbortSignal): Promise<void> {
		await this.#retarget(spec, signal, false);
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#generation++;
		this.#retaking = undefined;
		this.#offReconnect?.();
		this.#offReconnect = undefined;
		const attached = this.#attached;
		this.#attached = undefined;
		attached?.host.tunnel.close();
		attached?.host.release();
		this.#failPending(this.#closedError("Transport closed"));
	}

	get #kind(): MCPTransportKind {
		return this.#spec.transport === "stdio" ? "stdio" : "http";
	}

	#notConnected(): MCPTransportError {
		return new MCPTransportError({
			transport: this.#kind,
			stage: "connect",
			failure: "closed",
			message: "Transport not connected",
			retryable: true,
			requestSent: false,
		});
	}

	/** Failure of a request that was handed to the host and may have run. */
	#closedError(message: string): MCPTransportError {
		return new MCPTransportError({
			transport: this.#kind,
			stage: "receive",
			failure: "closed",
			message,
			retryable: false,
		});
	}

	/** Only this link's deadline can classify its initial connection as locally timed out. */
	isLocalTimeout(error: unknown): error is MCPLocalTimeoutError {
		return error instanceof MCPLocalTimeoutError && error.origin === this.#timeoutOrigin;
	}

	#timeoutError(limitMs: number): MCPTransportError {
		return new MCPLocalTimeoutError(
			{
				transport: this.#kind,
				stage: "receive",
				failure: "timeout",
				message: `Request timeout after ${limitMs}ms`,
				retryable: false,
			},
			this.#timeoutOrigin,
		);
	}

	/** Fail the requests in flight on `attached`, or on every attachment. */
	#failPending(error: MCPTransportError, attached?: Attached): void {
		for (const [, pending] of this.#pending) {
			if (!attached || pending.attached === attached) pending.reject(error);
		}
	}

	/**
	 * Whether requests can still be written to `attached`: it is the current
	 * attachment, or a retired one that still carries requests.
	 */
	#isOpen(attached: Attached): boolean {
		return attached === this.#attached || (attached.refreshed !== undefined && attached.requests > 0);
	}

	/** Close `attached` once it is retired and its last request settled. */
	#closeIfDone(attached: Attached): void {
		if (!attached.refreshed || attached.requests > 0) return;
		attached.host.tunnel.close();
		attached.host.release();
	}

	/** @throws when `generation` was superseded: the caller's work is for an attachment nobody wants any more. */
	#assertCurrent(generation: number): void {
		if (this.#generation === generation) return;
		throw this.#closedError(this.#closed ? "Transport closed" : "MCP server connection was replaced");
	}

	async #retarget(
		spec: McpServerSpec,
		signal: AbortSignal | undefined,
		recovery: boolean,
		era?: McpEra,
	): Promise<void> {
		if (this.#closed) throw this.#closedError("Transport closed");
		const replaced = this.#spec;
		const generation = ++this.#generation;
		this.#spec = spec;
		const previous = this.#attached;
		this.#attached = undefined;
		// Requests of an attachment retired by a resume refresh finish on their own unit.
		if (previous) this.#failPending(this.#closedError("MCP server connection was replaced"), previous);
		previous?.host.tunnel.close();
		previous?.host.release();
		await this.#retake(generation, undefined, signal, replaced, recovery, era);
	}

	/**
	 * Attach for `generation`. `mayRefresh` lets a 401/403 from the era probe
	 * refresh the credentials once; an attach that already carries refreshed
	 * credentials must not.
	 */
	async #attach(
		generation: number,
		signal: AbortSignal | undefined,
		mayRefresh: boolean,
		resolvedEra?: McpEra,
	): Promise<void> {
		const access = this.#injectedAccess ?? (await mcpHostAccess());
		// Checked before the listener is registered: a link closed meanwhile would never remove it.
		this.#assertCurrent(generation);
		if (access !== this.#access) {
			this.#offReconnect?.();
			this.#access = access;
			this.#offReconnect = access.onReconnect(() => this.#hostReplaced());
		}
		const resolved: McpResolveResult =
			resolvedEra === undefined
				? await this.#resolveEra(access, generation, signal, mayRefresh)
				: { era: resolvedEra };
		this.#assertCurrent(generation);
		if (resolved.seed !== undefined) {
			if (!this.cacheOnly) throw new Error("MCP host returned a tool-only catalog for a live connection");
			this.#catalogSeed = resolved.seed;
			return;
		}
		const era = resolved.era;
		const spec = this.#spec;
		const host = await access.attach(
			{ spec, era, name: this.#name, instance: this.#instance, idleMs: this.#idleMs },
			signal,
		);
		if (this.#generation !== generation) {
			host.tunnel.close();
			host.release();
			this.#assertCurrent(generation);
		}
		const attached: Attached = { host, era, backlog: [], draining: false, requests: 0 };
		const decoder = new JsonLineDecoder();
		this.#attached = attached;
		this.#everAttached = true;
		host.tunnel.start(
			chunk => {
				for (const line of decoder.push(chunk)) this.#receive(attached, line);
			},
			reason => this.#lost(attached, reason),
		);
		this.#sendRoots(attached);
	}

	async #resolveEra(
		access: McpHostAccess,
		generation: number,
		signal: AbortSignal | undefined,
		mayRefresh: boolean,
	): Promise<McpResolveResult> {
		const spec = this.#spec;
		try {
			return await access.resolve(this.cacheOnly ? { ...spec, cacheOnly: true } : spec, signal);
		} catch (error) {
			if (!mayRefresh || !isUnauthorized(error)) throw error;
			const refreshed = await this.#refreshedSpec(generation, spec);
			if (!refreshed) throw error;
			this.#spec = refreshed;
			return access.resolve(refreshed, signal);
		}
	}

	/**
	 * `spec` with freshly resolved credentials, for the server that refused the
	 * old ones. Undefined when there is nothing to refresh, or when the link
	 * was pointed elsewhere while the owner resolved them: credentials obtained
	 * for one server are never applied to another.
	 */
	async #refreshedSpec(generation: number, spec: McpServerSpec): Promise<McpRemoteSpec | undefined> {
		const refresh = this.onAuthError;
		if (!refresh || spec.transport === "stdio") return undefined;
		const headers = await refresh();
		if (!headers || this.#generation !== generation || this.#spec !== spec) return undefined;
		return { ...spec, headers };
	}

	/**
	 * Take a new attachment for `generation` while requests wait for the
	 * outcome, then let go of `previous`: releasing it only afterwards keeps a
	 * unit that is still alive from stopping in between. `replaced` is the spec
	 * the link reached before, which tells the owner whether the identity
	 * changed. An attempt superseded meanwhile ends quietly; its successor reports.
	 */
	#retake(
		generation: number,
		previous: Attached | undefined,
		signal: AbortSignal | undefined,
		replaced: McpServerSpec,
		recovery: boolean,
		era?: McpEra,
	): Promise<void> {
		const attempt = (async () => {
			try {
				await this.#attach(generation, signal, !recovery, era);
			} catch (error) {
				if (this.#generation === generation) {
					this.#retaking = undefined;
					logger.debug("MCP host link could not re-attach", { path: `mcp:${this.#name}`, error });
					this.onError?.(error instanceof Error ? error : new Error(String(error)));
					this.onClose?.();
				}
				throw error;
			} finally {
				previous?.host.tunnel.close();
				previous?.host.release();
			}
			this.#retaking = undefined;
			// Compared after the attach: its era probe may have refreshed the credentials too.
			const identityChanged = mcpIdentity(this.#spec) !== mcpIdentity(replaced);
			const seeded = this.#catalogSeed !== undefined;
			let reloaded: Promise<void> = Promise.resolve();
			try {
				reloaded = Promise.resolve(
					this.onReattach?.(seeded ? { identityChanged, seeded: true } : { identityChanged }),
				);
			} catch (error) {
				logger.debug("MCP re-attach handler failed", { path: `mcp:${this.#name}`, error });
				reloaded = Promise.reject(error);
			}
			if (seeded || this.#activationCatalog) {
				this.#activationCatalog = reloaded;
				void reloaded.then(
					() => {
						if (this.#activationCatalog !== reloaded) return;
						this.#activationCatalog = undefined;
						this.#catalogSeed = undefined;
					},
					() => {
						if (this.#activationCatalog !== reloaded) return;
						this.#activationCatalog = undefined;
						this.cacheOnly = true;
					},
				);
			}
			// An ordinary re-attach does not await the owner's reload.
			void reloaded.catch(() => {});
			if (!recovery) return;
			this.#recovering = generation;
			const recovered = (): void => {
				if (this.#recovering === generation) this.#recovering = undefined;
			};
			reloaded.then(recovered, recovered);
		})();
		this.#retaking = attempt.then(undefined, () => {});
		return attempt;
	}

	#lost(attached: Attached, reason: string | null): void {
		const current = this.#attached === attached;
		// A replaced attachment carries nothing any more; a retired one, only what it still finishes.
		if (!current && !attached.refreshed) return;
		const error = this.#closedError(reason ? `MCP host connection lost: ${reason}` : "MCP host connection lost");
		if (!current) {
			this.#failPending(error, attached);
			return;
		}
		const generation = ++this.#generation;
		this.#attached = undefined;
		this.#failPending(error, attached);
		void this.#retake(generation, attached, undefined, this.#spec, false).catch(() => {});
	}

	#hostReplaced(): void {
		if (this.#closed || !this.#everAttached) return;
		const attached = this.#attached;
		if (attached) {
			this.#lost(attached, "host restarted");
		} else if (!this.#retaking) {
			void this.#retake(++this.#generation, undefined, undefined, this.#spec, false).catch(() => {});
		}
	}

	#sendRoots(attached: Attached): void {
		this.#writeLine(
			attached,
			encodeJsonLine({ jsonrpc: "2.0", method: MCP_ROOTS_METHOD, params: { roots: this.#roots() } }),
		);
	}

	/**
	 * Hand `line` to the tunnel in order, never writing past its high-water
	 * mark. A line that has to wait keeps `id`, the request it carries, so the
	 * request can be withdrawn before the host ever sees it.
	 */
	#writeLine(attached: Attached, line: string, id?: number): void {
		if (attached.draining) {
			attached.backlog.push({ line, id });
			return;
		}
		if (!attached.host.tunnel.send(line)) void this.#drain(attached);
	}

	async #drain(attached: Attached): Promise<void> {
		attached.draining = true;
		try {
			for (;;) {
				await attached.host.tunnel.drained();
				let full = false;
				while (!full) {
					const next = attached.backlog.shift();
					if (next === undefined) break;
					full = !attached.host.tunnel.send(next.line);
				}
				if (!full) return;
			}
		} catch (error) {
			logger.debug("MCP host tunnel write failed", { path: `mcp:${this.#name}`, error });
		} finally {
			attached.draining = false;
		}
	}

	#receive(attached: Attached, line: string): void {
		try {
			const message: unknown = JSON.parse(line);
			if (!isRecord(message)) return;
			const id = message.id;
			if (typeof message.method === "string") {
				if (isRequestId(id)) {
					if (message.method === MCP_CREDENTIALS_METHOD) {
						void this.#answerCredentials(attached, id, message.params);
						return;
					}
					// 2026-07-28 has no server-to-client requests; asks arrive as `input_required` results.
					this.#writeLine(
						attached,
						encodeJsonLine({
							jsonrpc: "2.0",
							id,
							error: { code: MCPErrorCode.MethodNotFound, message: "Method not found" },
						}),
					);
					return;
				}
				this.#notified(attached, message.method, message.params);
				return;
			}
			if (!isRequestId(id)) return;
			const pending = this.#pending.get(id);
			if (!pending) return;
			if (message.error === undefined) pending.resolve(message.result);
			else pending.reject(this.#responseError(message.error));
		} catch (error) {
			logger.debug("MCP host message dropped", { path: `mcp:${this.#name}`, error });
		}
	}

	#responseError(error: unknown): MCPTransportError {
		if (!isRecord(error) || typeof error.code !== "number" || typeof error.message !== "string") {
			return new MCPTransportError({
				transport: this.#kind,
				stage: "decode",
				failure: "malformed_response",
				message: "MCP host sent a malformed error response",
				retryable: false,
			});
		}
		const rpc: JsonRpcError = { code: error.code, message: error.message, data: error.data };
		return decodeHostError(rpc) ?? createMCPJsonRpcError(this.#kind, rpc);
	}

	#notified(attached: Attached, method: string, params: unknown): void {
		// A retired attachment only finishes its requests; its unit's status and notifications are not the link's.
		if (attached !== this.#attached && method !== MCPNotificationMethods.PROGRESS) return;
		if (method === MCP_STATUS_METHOD) {
			const status = UpstreamStatus(params);
			if (status instanceof type.errors) return;
			this.#status = status;
			this.onStatus?.(status);
			return;
		}
		if (method === MCPNotificationMethods.PROGRESS) {
			routeProgressNotification(method, params, token => this.#pending.get(token)?.onProgress);
			return;
		}
		if (method === CANCELLED_METHOD) {
			// The host's only cancellation: it tore down one of this link's listen streams.
			const requestId = isRecord(params) ? params.requestId : undefined;
			if (isRequestId(requestId)) {
				this.#pending.get(requestId)?.reject(this.#closedError("MCP host ended the subscription"));
			}
			return;
		}
		if (method === MCP_SUBSCRIPTION_ACKNOWLEDGED) {
			const listen = subscriptionIdOf(params);
			if (listen !== undefined) this.#pending.get(listen)?.acknowledged?.();
		}
		this.onNotification?.(method, params);
	}

	/**
	 * Refresh the credentials the attachment of `generation` was refused with
	 * and move the link to them: one recovery for every request refused on the
	 * same credentials. False when nothing was refreshed.
	 *
	 * `resumed` is the id of an accepted request whose stream the server
	 * refused to resume. How the link moves is decided when the credentials
	 * arrive, not by which request asked first: while one of those requests
	 * still waits, the link adopts them without failing anything in flight;
	 * otherwise a refresh any refused request joined retargets as always. Only
	 * a refresh that resumed requests alone asked for is dropped once all of
	 * them settled: its credentials came too late.
	 */
	#refreshAuth(generation: number, resumed?: number): Promise<boolean> {
		// These credentials were minted by a recovery that is still under way; minting again would not end.
		if (generation !== this.#generation || generation === this.#recovering) return Promise.resolve(false);
		const running = this.#authRefresh;
		if (running?.generation === generation) {
			if (resumed === undefined) running.waiters.reissue = true;
			else (running.waiters.resumed ??= new Set()).add(resumed);
			return running.outcome;
		}
		const spec = this.#spec;
		const waiters: RefreshWaiters =
			resumed === undefined ? { reissue: true } : { resumed: new Set([resumed]), reissue: false };
		const outcome = (async () => {
			const refreshed = await this.#refreshedSpec(generation, spec);
			if (!refreshed) return false;
			let resuming = false;
			if (waiters.resumed) {
				for (const id of waiters.resumed) resuming ||= this.#pending.has(id);
			}
			if (resuming) {
				this.#adopt(refreshed);
				return true;
			}
			if (!waiters.reissue) return false;
			await this.#retarget(refreshed, undefined, true);
			return true;
		})().finally(() => {
			if (this.#authRefresh?.outcome === outcome) this.#authRefresh = undefined;
		});
		this.#authRefresh = { generation, outcome, waiters };
		return outcome;
	}

	/**
	 * Move the link's later work to `spec`, credentials refreshed to resume a
	 * request, without the retarget that fails what is in flight: requests
	 * already written finish on the retired attachment, which closes after the
	 * last of them. Its subscriptions end, as on any re-attach.
	 */
	#adopt(spec: McpRemoteSpec): void {
		const replaced = this.#spec;
		const previous = this.#attached;
		const generation = ++this.#generation;
		this.#spec = spec;
		this.#attached = undefined;
		if (previous) {
			const listens: (string | number)[] = [];
			for (const [id, pending] of this.#pending) {
				if (pending.attached === previous && pending.acknowledged) listens.push(id);
			}
			const reason = "MCP server connection was replaced";
			const ended = this.#closedError(reason);
			for (const id of listens) this.#pending.get(id)?.reject(ended);
			previous.refreshed = spec;
			this.#closeIfDone(previous);
			if (previous.requests > 0) {
				for (const requestId of listens) {
					this.#writeLine(
						previous,
						encodeJsonLine({ jsonrpc: "2.0", method: CANCELLED_METHOD, params: { requestId, reason } }),
					);
				}
			}
		}
		void this.#retake(generation, undefined, undefined, replaced, true).catch(() => {});
	}

	/**
	 * Answer the host's {@link MCP_CREDENTIALS_METHOD} about a request of
	 * `attached`: `{ headers }` to resume its stream with, else `{}`.
	 */
	async #answerCredentials(attached: Attached, id: string | number, params: unknown): Promise<void> {
		const requestId = isRecord(params) ? params.requestId : undefined;
		const pending = typeof requestId === "number" ? this.#pending.get(requestId) : undefined;
		let headers: Record<string, string> | undefined;
		if (typeof requestId === "number" && pending?.attached === attached) {
			try {
				headers = await this.#resumeCredentials(requestId, pending);
			} catch {
				logger.debug("MCP credential refresh for a resume failed", { path: `mcp:${this.#name}` });
			}
		}
		if (this.#isOpen(attached)) {
			this.#writeLine(attached, encodeJsonLine({ jsonrpc: "2.0", id, result: headers ? { headers } : {} }));
		}
	}

	/**
	 * Headers to resume `pending`, the accepted request `id`, with: those its
	 * attachment obtained already, else one refresh of the refused credentials
	 * shared with every request refused on them. None when the request settles
	 * first: credentials that come later are not sent for it, and adopted only
	 * when another request still waits for them.
	 */
	async #resumeCredentials(id: number, pending: PendingRequest): Promise<Record<string, string> | undefined> {
		const attached = pending.attached;
		if (!attached.refreshed) {
			if (attached !== this.#attached) return undefined;
			const ended = Promise.withResolvers<boolean>();
			pending.ended = () => ended.resolve(false);
			if (!(await Promise.race([this.#refreshAuth(this.#generation, id), ended.promise]))) return undefined;
		}
		return this.#pending.get(id) === pending ? attached.refreshed?.headers : undefined;
	}

	/**
	 * Re-probe the server whose modern attachment of `generation` rejected this
	 * revision, and move the link to its handshake-era unit when the probe
	 * confirms one: one recovery for every request rejected on the same
	 * attachment. It belongs to the link, not to a caller, so a request that
	 * gives up meanwhile cannot leave the link detached. Never rejects.
	 */
	#recoverEra(generation: number): Promise<void> {
		const access = this.#access;
		if (!access || generation !== this.#generation) return Promise.resolve();
		const running = this.#eraRecovery;
		if (running?.generation === generation) return running.outcome;
		const spec = this.#spec;
		const outcome = (async () => {
			try {
				const { era } = await access.resolve(spec);
				if (era !== "legacy" || generation !== this.#generation) return;
				await this.#retarget(spec, undefined, false, era);
			} catch (error) {
				// Whoever was rejected still reports the server's own answer.
				logger.debug("MCP era recovery failed", { path: `mcp:${this.#name}`, error });
			}
		})().finally(() => {
			if (this.#eraRecovery?.outcome === outcome) this.#eraRecovery = undefined;
		});
		this.#eraRecovery = { generation, outcome };
		return outcome;
	}

	/**
	 * Wait for work other callers share for as long as this caller's own signal
	 * and deadline allow. Giving up leaves the work running for the others.
	 */
	async #awaitShared<T>(
		shared: Promise<T>,
		signal: AbortSignal | undefined,
		timeoutMs: number,
		startedAt: number,
	): Promise<T> {
		if (signal?.aborted) throw abortReason(signal);
		const { promise: gaveUp, reject } = Promise.withResolvers<never>();
		const onAbort = (): void => {
			if (signal) reject(abortReason(signal));
		};
		let timer: NodeJS.Timeout | undefined;
		if (isMCPTimeoutEnabled(timeoutMs)) {
			const remaining = startedAt + timeoutMs - Date.now();
			if (remaining <= 0) throw this.#timeoutError(timeoutMs);
			timer = setTimeout(() => reject(this.#timeoutError(timeoutMs)), remaining);
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([shared, gaveUp]);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	async #exchange<T>(
		method: string,
		params: Record<string, unknown> | undefined,
		options: MCPRequestOptions | undefined,
		deadline: MCPRequestDeadline,
		ran: { generation: number },
	): Promise<T> {
		const signal = options?.signal;
		const startedAt = Date.now();
		try {
			if (this.#activating) await this.#awaitShared(this.#activating, signal, deadline.timeoutMs, startedAt);
			// A newer attachment may start being taken while this one is awaited.
			while (this.#retaking) await this.#awaitShared(this.#retaking, signal, deadline.timeoutMs, startedAt);
			if (
				this.#activationCatalog &&
				method !== "server/discover" &&
				method !== "tools/list" &&
				method !== LISTEN_METHOD
			) {
				await this.#awaitShared(this.#activationCatalog, signal, deadline.timeoutMs, startedAt);
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			throw error instanceof MCPTransportError
				? unsentMCPTransportError(error)
				: normalizeMCPTransportError(error, { transport: this.#kind, stage: "connect", requestSent: false });
		}
		const attached = this.#attached;
		if (!attached) throw this.#notConnected();
		if (signal?.aborted) throw abortReason(signal);

		const id = ++this.#lastId;
		const generation = this.#generation;
		ran.generation = generation;
		const progressSink = options?.onProgress;
		let line: string;
		try {
			line = encodeJsonLine({
				jsonrpc: "2.0",
				id,
				method,
				params: withRequestMeta(progressSink ? withProgressToken(params, id) : params, options?.capabilities),
			});
		} catch (error) {
			// Nothing was sent and sending it again cannot go better.
			throw new MCPTransportError({
				transport: this.#kind,
				stage: "send",
				failure: "unknown",
				message: `MCP request could not be serialized: ${error instanceof Error ? error.message : String(error)}`,
				retryable: false,
				requestSent: false,
				cause: error,
			});
		}

		const { promise, resolve, reject } = Promise.withResolvers<T>();
		let timer: NodeJS.Timeout | undefined;
		let expiresAt = Number.POSITIVE_INFINITY;
		let settled = false;
		let sent = false;

		const settle = (error?: Error, value?: unknown): boolean => {
			if (settled) return false;
			settled = true;
			clearTimeout(timer);
			timer = undefined;
			signal?.removeEventListener("abort", onAbort);
			this.#pending.delete(id);
			pending.ended?.();
			attached.requests--;
			this.#closeIfDone(attached);
			if (error) reject(error);
			else resolve(value as T);
			return true;
		};

		/** Settle with `error`; a request still in the tunnel's backlog never reached the host. */
		const fail = (error: Error): boolean =>
			settle(
				error instanceof MCPTransportError && attached.backlog.some(entry => entry.id === id)
					? unsentMCPTransportError(error)
					: error,
			);

		const sendCancellation = (reason: string): void => {
			// A retired attachment that carries nothing else is closed, which cancels everything on it.
			if (!sent || !this.#isOpen(attached)) return;
			// Still waiting for the tunnel: withdraw it, so the host never runs what its caller gave up on.
			const queued = attached.backlog.findIndex(entry => entry.id === id);
			if (queued !== -1) {
				attached.backlog.splice(queued, 1);
				return;
			}
			this.#writeLine(
				attached,
				encodeJsonLine({ jsonrpc: "2.0", method: CANCELLED_METHOD, params: { requestId: id, reason } }),
			);
		};

		const onAbort = (): void => {
			if (signal && settle(abortReason(signal))) sendCancellation("Request cancelled by the client");
		};

		// Progress restarts the deadline, never past the request's hard cap.
		const armTimer = (): void => {
			const now = Date.now();
			const delay = Math.min(deadline.timeoutMs, startedAt + deadline.maxTotalMs - now);
			expiresAt = now + delay;
			if (delay <= 0) return;
			const limit = delay < deadline.timeoutMs ? deadline.maxTotalMs : deadline.timeoutMs;
			clearTimeout(timer);
			timer = setTimeout(() => {
				if (fail(this.#timeoutError(limit))) sendCancellation(`Request timed out after ${limit}ms`);
			}, delay);
		};

		const pending: PendingRequest = {
			attached,
			onProgress: progressSink
				? progress => {
						if (timer) armTimer();
						progressSink(progress);
					}
				: undefined,
			// Until acknowledged a listen is a request like any other; afterwards it is a stream one side ends.
			acknowledged:
				method === LISTEN_METHOD
					? () => {
							clearTimeout(timer);
							timer = undefined;
							this.#pending.markListening(id);
						}
					: undefined,
			resolve: value => {
				settle(undefined, value);
			},
			reject: error => {
				fail(error);
			},
		};
		this.#pending.set(id, pending);
		attached.requests++;
		if (isMCPTimeoutEnabled(deadline.timeoutMs)) armTimer();
		signal?.addEventListener("abort", onAbort, { once: true });

		try {
			options?.onRequestId?.(id);
			this.#writeLine(attached, line, id);
			sent = true;
		} catch (error) {
			settle(
				new MCPTransportError({
					transport: this.#kind,
					stage: "send",
					failure: "closed",
					message: `MCP host tunnel rejected the request: ${error instanceof Error ? error.message : String(error)}`,
					retryable: true,
					requestSent: false,
					cause: error,
				}),
			);
		}

		try {
			return await promise;
		} catch (error) {
			if (
				attached.era !== "modern" ||
				!(error instanceof MCPTransportError) ||
				error.rpc?.code !== MCPErrorCode.UnsupportedProtocolVersion
			) {
				throw error;
			}
			// The request is not replayed: its caller waits only so that its next one finds the link moved.
			const recovery = this.#recoverEra(generation);
			const remaining = expiresAt - Date.now();
			if (remaining > 0) {
				try {
					await this.#awaitShared(recovery, signal, Number.isFinite(remaining) ? remaining : 0, Date.now());
				} catch {
					// Out of time: the server's own answer below is still what this request came to.
				}
			}
			if (signal?.aborted) throw abortReason(signal);
			throw error;
		}
	}
}
