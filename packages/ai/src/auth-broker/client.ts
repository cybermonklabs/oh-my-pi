/**
 * HTTP client for the omp auth-broker server.
 *
 * Used by {@link RemoteAuthCredentialStore} (snapshot pulls) and by
 * `omp auth-broker status` (liveness checks). All endpoints except
 * `/v1/healthz` require a bearer token.
 */

import { type } from "@oh-my-pi/omptype";
import { isRecord, logger, readSseEvents, VERSION } from "@oh-my-pi/pi-utils";
import type { AuthCredential, DisabledCredentialSummary, OAuthRefreshReason } from "../auth-storage";
import { AuthBrokerError, AuthBrokerStreamUnsupportedError } from "../error";
import { redactAuthBrokerBearers } from "./credential-file-bearers";
import type {
	ClientUsageReportRequest,
	ClientUsageReportResponse,
	ClientUsageSummaryResponse,
	CredentialBlockDeleteRequest,
	CredentialBlockRequest,
	CredentialBlockResponse,
	CredentialBlocksDeleteResponse,
	CredentialDisableIfMatchesRequest,
	CredentialDisableRequest,
	CredentialDisableResponse,
	CredentialRefreshResponse,
	CredentialUploadRequest,
	CredentialUploadResponse,
	DisabledCredentialsResponse,
	HealthzResponse,
	SnapshotResponse,
	SnapshotStreamEvent,
	UsageHistoryResponse,
	UsageResponse,
	UsageStaleResponse,
} from "./types";
import {
	AUTH_BROKER_BEARER_REJECTED_HEADER,
	AUTH_BROKER_CAPABILITIES_HEADER,
	AUTH_BROKER_CAPABILITY_BEARER_RETIRED,
	AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES,
	AUTH_BROKER_CLIENT_VERSION_HEADER,
	AUTH_BROKER_VERSION_HEADER,
} from "./types";
import { parseGenerationTag } from "./protocol";
import {
	clientUsageReportResponseSchema,
	clientUsageSummaryResponseSchema,
	credentialBlockResponseSchema,
	credentialBlocksDeleteResponseSchema,
	credentialDisableResponseSchema,
	credentialRefreshResponseSchema,
	credentialUploadResponseSchema,
	disabledCredentialsResponseSchema,
	healthzResponseSchema,
	snapshotResponseSchema,
	snapshotStreamEventSchema,
	usageHistoryResponseSchema,
	usageResponseSchema,
	usageStaleResponseSchema,
} from "./wire-schemas";

/** Response schema per endpoint, keyed by the name `#request` callers pass. */
const RESPONSE_SCHEMAS = {
	clientUsageReportResponseSchema,
	clientUsageSummaryResponseSchema,
	credentialBlockResponseSchema,
	credentialBlocksDeleteResponseSchema,
	credentialDisableResponseSchema,
	credentialRefreshResponseSchema,
	credentialUploadResponseSchema,
	disabledCredentialsResponseSchema,
	healthzResponseSchema,
	usageHistoryResponseSchema,
	usageResponseSchema,
	usageStaleResponseSchema,
} as const;

type AuthBrokerResponseSchemaName = keyof typeof RESPONSE_SCHEMAS;

interface BearerRecovery {
	source: () => Promise<string>;
	used: boolean;
	/** Set when `source` threw during recovery: a credential problem, not a transport failure. */
	failed?: boolean;
}

/**
 * Whether `response` is a 401 the broker marked, for a request whose bearer comes from a source and that has not
 * been sent again yet. Decided in the continuation of the fetch, so any other answer, and every answer in static
 * mode, is handled there as on a client without a source.
 */
function recoversBearer(recovery: BearerRecovery | undefined, response: Response): recovery is BearerRecovery {
	return (
		recovery !== undefined &&
		!recovery.used &&
		response.status === 401 &&
		response.headers.get(AUTH_BROKER_BEARER_REJECTED_HEADER) === "1"
	);
}

/** The caller's signal, which also ends `timeoutMs` from now. */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/**
 * Read the bearer from `source` until `signal` ends: the caller's signal, with a timeout when the read has one.
 * A stalled read must not outlive either, and a read whose `signal` has already ended does not start. Whichever
 * comes first decides the outcome: the source's bearer or its error, which propagates as it is, or the end of
 * `signal`, an {@link AuthBrokerError} that says whether the caller aborted or the timeout passed. The read keeps
 * running after `signal` ends, and its outcome stays observed.
 *
 * A caller signal aborts the composite `signal` at once, so the caller ended the read exactly when its own signal
 * is aborted by then; a caller abort after the timeout changes nothing. The listener is added before the source
 * runs, since a source may abort the caller itself before it returns; `ended` races first, so that abort, which
 * came first, decides. A source that throws before it returns reaches the race like one whose promise rejects.
 */
async function readBearer(
	source: () => Promise<string>,
	signal: AbortSignal | undefined,
	callerSignal: AbortSignal | undefined,
): Promise<string> {
	if (!signal) return source();
	const ending = (): AuthBrokerError =>
		new AuthBrokerError(callerSignal?.aborted ? "Auth broker request aborted" : "Auth broker bearer read timed out", {
			cause: signal.reason,
		});
	if (signal.aborted) throw ending();
	const ended = Promise.withResolvers<never>();
	const onAbort = (): void => ended.reject(ending());
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const read = Promise.try(source);
		void read.catch(() => {});
		return await Promise.race([ended.promise, read]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export interface AuthBrokerClientOptions {
	/** Base URL (e.g. `https://broker.tailnet:8765`). Trailing slashes are trimmed. */
	url: string;
	/** Bearer, or an async source read before each authenticated request or stream connection. */
	token: string | (() => Promise<string>);
	/** Per-request timeout in milliseconds. Default 10s. */
	timeoutMs?: number;
	/** Retry connection errors this many times. Default 1. */
	maxRetries?: number;
	/** Override fetch (used in tests). Default global `fetch`. */
	fetchImpl?: typeof fetch;
}

/**
 * Whether a 404 body is the broker's own unknown-route answer
 * (`{"error":"No route: …"}`), which every broker version returns for an
 * endpoint it lacks. A reverse proxy with no route yet (e.g. while the broker
 * container starts) answers 404 with its own body; that is transient, not a
 * missing endpoint.
 */
export function isBrokerNoRouteBody(body: string | undefined): boolean {
	if (!body) return false;
	try {
		const parsed: unknown = JSON.parse(body);
		return isRecord(parsed) && typeof parsed.error === "string" && parsed.error.startsWith("No route: ");
	} catch {
		return false;
	}
}

export interface FetchSnapshotOptions {
	ifGenerationGt?: number;
	waitMs?: number;
	signal?: AbortSignal;
}

export type FetchSnapshotResult =
	| { status: 200; snapshot: SnapshotResponse; generation: number }
	| { status: 304; generation: number };

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 1;

export class AuthBrokerClient {
	readonly #baseUrl: string;
	readonly #token: AuthBrokerClientOptions["token"];
	readonly #timeoutMs: number;
	readonly #maxRetries: number;
	readonly #fetch: typeof fetch;
	/**
	 * Set when the broker URL answers an HTTP error. A reverse proxy or CDN that a stale DNS answer
	 * routed a pooled keep-alive connection to keeps answering it after DNS and the broker recover,
	 * and draining the error body returns that socket to the pool (#19236). The next request goes out
	 * with `Connection: close`, so the pooled connection it rides is dropped after it; the request
	 * after that connects anew (fresh DNS) and that connection is pooled until the next error.
	 */
	#dropConnection = false;
	/** Last broker version seen in a response header; a change to a version unlike ours warns once. */
	#brokerVersion: string | undefined;
	/**
	 * Every bearer this client has sent, longest first, so a bearer that contains another is replaced whole: its
	 * static token, or each one its source gave. An error keeps none of them, the retired ones included.
	 */
	#sentBearers: readonly string[] = [];

	constructor(opts: AuthBrokerClientOptions) {
		this.#baseUrl = opts.url.replace(/\/+$/, "");
		this.#token = opts.token;
		this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
		this.#fetch = opts.fetchImpl ?? fetch;
		if (typeof opts.token === "string") this.#sent(opts.token);
	}

	/** `bearer`, remembered as one this client sends, so its errors replace it ({@link #scrub}). */
	#sent(bearer: string): string {
		if (bearer && !this.#sentBearers.includes(bearer)) {
			this.#sentBearers = [...this.#sentBearers, bearer].sort((a, b) => b.length - a.length);
		}
		return bearer;
	}

	/**
	 * `text` with each bearer this client has sent replaced by a mask that holds none of them, nor an observed
	 * credential-file bearer; the result holds no sent bearer, also none formed across the mask and the text beside it
	 * ({@link redactAuthBrokerBearers}).
	 */
	#scrub(text: string): string {
		return redactAuthBrokerBearers(text, this.#sentBearers);
	}

	/**
	 * `error` as a caller may log it. An error whose printed form holds a bearer this client sent becomes an
	 * {@link AuthBrokerError} with the same message and status, scrubbed, and no cause; any other
	 * error is returned as it is, so retry and abort checks see the same object.
	 */
	#scrubbed(error: unknown): unknown {
		if (this.#sentBearers.length === 0) return error;
		const printed = Bun.inspect(error);
		if (!this.#sentBearers.some(bearer => printed.includes(bearer))) return error;
		const message = error instanceof Error ? error.message : String(error);
		const answered = error instanceof AuthBrokerError ? error : undefined;
		return new AuthBrokerError(this.#scrub(message), {
			status: answered?.status,
			body: answered?.body === undefined ? undefined : this.#scrub(answered.body),
		});
	}

	/**
	 * An error for a failed broker call. A reason phrase, a body, a schema summary or a parser
	 * message comes from the broker or a proxy in front of it and can echo the bearer, and callers
	 * log these errors: the bearer is replaced before the error leaves the client.
	 */
	#error(message: string, opts: { status?: number; body?: string; cause?: unknown } = {}): AuthBrokerError {
		return new AuthBrokerError(this.#scrub(message), {
			status: opts.status,
			body: opts.body === undefined ? undefined : this.#scrub(opts.body),
			cause: this.#scrubbed(opts.cause),
		});
	}

	/**
	 * Read a response body. A connection that drops mid-body is a transport
	 * failure like a refused connection, so it carries no HTTP status (callers
	 * retry those) even though the status line arrived.
	 */
	async #readBody(response: Response): Promise<string> {
		try {
			return await response.text();
		} catch (cause) {
			throw this.#error("Auth broker response body was cut off", { cause });
		}
	}

	healthz(signal?: AbortSignal): Promise<HealthzResponse> {
		return this.#request<HealthzResponse>("GET", "/v1/healthz", {
			schema: "healthzResponseSchema",
			auth: false,
			signal,
		});
	}

	async fetchSnapshot(opts: FetchSnapshotOptions = {}): Promise<FetchSnapshotResult> {
		return this.#fetchSnapshotResult(opts);
	}
	async #fetchSnapshotResult(opts: FetchSnapshotOptions): Promise<FetchSnapshotResult> {
		const query = new URLSearchParams();
		if (opts.waitMs !== undefined) query.set("wait", String(opts.waitMs));
		const path = `/v1/snapshot${query.size > 0 ? `?${query.toString()}` : ""}`;
		const headers: Record<string, string> = {
			[AUTH_BROKER_CAPABILITIES_HEADER]: AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES,
		};
		if (opts.ifGenerationGt !== undefined) headers["If-None-Match"] = `"${opts.ifGenerationGt}"`;
		const timeoutMs =
			opts.waitMs !== undefined && opts.waitMs > 0 ? Math.max(this.#timeoutMs, opts.waitMs + 1000) : undefined;
		const response = await this.#fetchRaw("GET", path, {
			auth: true,
			headers,
			signal: opts.signal,
			timeoutMs,
		});
		const etagGeneration = parseGenerationTag(response.headers.get("etag"));
		if (response.status === 304) {
			return { status: 304, generation: etagGeneration ?? opts.ifGenerationGt ?? 0 };
		}
		const text = await this.#readBody(response);
		const raw = this.#parseJson(text, response.status);
		const validated = snapshotResponseSchema(raw);
		if (validated instanceof type.errors) {
			throw this.#error("Auth broker response failed schema validation", {
				status: response.status,
				body: validated.summary,
			});
		}
		const snapshot = validated as SnapshotResponse;
		return { status: 200, snapshot, generation: etagGeneration ?? snapshot.generation };
	}

	/**
	 * Subscribe to the broker's SSE snapshot stream. The first frame is always
	 * a full `snapshot`; subsequent frames are `entry` upserts / refreshes or
	 * `removed` deletes. Caller controls lifecycle via `opts.signal`.
	 *
	 * Throws {@link AuthBrokerStreamUnsupportedError} when the broker itself
	 * answers 404 — older brokers predate this endpoint and the caller should
	 * fall back to long-polling for the remainder of its lifetime. Any other 404
	 * (a proxy without a route yet) is an ordinary {@link AuthBrokerError}.
	 *
	 * A client whose bearer comes from a source announces {@link AUTH_BROKER_CAPABILITY_BEARER_RETIRED}. When
	 * the broker sends `retired` (only after the snapshot, and it closes the stream after it) the stream ends
	 * without an error, and the caller reconnects at once with the source's current bearer.
	 *
	 * A failed connect or read can quote the broker or a proxy: it reaches the caller scrubbed ({@link #scrubbed}).
	 */
	async *openSnapshotStream(opts: { signal?: AbortSignal } = {}): AsyncGenerator<SnapshotStreamEvent> {
		try {
			yield* this.#snapshotStream(opts);
		} catch (error) {
			throw this.#scrubbed(error);
		}
	}

	async *#snapshotStream(opts: { signal?: AbortSignal }): AsyncGenerator<SnapshotStreamEvent> {
		if (opts.signal?.aborted) {
			throw this.#error("Auth broker request aborted", { cause: opts.signal.reason });
		}
		const url = `${this.#baseUrl}/v1/snapshot/stream`;
		const token = this.#token;
		const bearer = typeof token === "string" ? token : this.#sent(await readBearer(token, opts.signal, opts.signal));
		const headers: Record<string, string> = {
			[AUTH_BROKER_CLIENT_VERSION_HEADER]: VERSION,
			Accept: "text/event-stream",
			Authorization: `Bearer ${bearer}`,
			[AUTH_BROKER_CAPABILITIES_HEADER]:
				typeof token === "string"
					? AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES
					: `${AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES},${AUTH_BROKER_CAPABILITY_BEARER_RETIRED}`,
		};
		// No timeout: this connection is intentionally long-lived. Caller's signal
		// is the only cancel path.
		const init = {
			method: "GET",
			headers: this.#withConnection(headers),
			signal: opts.signal,
			redirect: typeof token === "string" ? undefined : ("error" as const),
		};
		const recovery: BearerRecovery | undefined =
			typeof token === "string" ? undefined : { source: token, used: false };
		const first = await this.#fetch(url, init);
		const response = recoversBearer(recovery, first)
			? await this.#recoverRejectedBearer(url, init, first, recovery, opts.signal)
			: first;
		if (!response.ok) this.#dropConnection = true;
		if (response.status === 404) {
			// Drain the body so the socket can be reused; tiny payload.
			const text = await response.text().catch(() => "");
			if (isBrokerNoRouteBody(text)) throw new AuthBrokerStreamUnsupportedError();
			throw this.#error(`Auth broker stream failed: ${response.status} ${response.statusText}`, {
				status: response.status,
				body: text,
			});
		}
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			throw this.#error(`Auth broker stream failed: ${response.status} ${response.statusText}`, {
				status: response.status,
				body: text,
			});
		}
		if (!response.body) {
			throw this.#error("Auth broker stream response had no body", { status: response.status });
		}
		const contentType = response.headers.get("content-type")?.toLowerCase();
		if (contentType?.split(";", 1)[0].trim() !== "text/event-stream") {
			await response.body.cancel().catch(() => {});
			throw this.#error("Auth broker stream returned non-SSE response", {
				status: response.status,
				body: contentType ?? "",
			});
		}
		this.#noteBrokerVersion(response.headers);

		let sawFirstEvent = false;
		let retired = false;
		for await (const sse of readSseEvents(response.body, opts.signal)) {
			if (sse.event === null && sse.data === "") continue; // keepalive comment frames
			if (recovery && sse.event === "retired") {
				if (!sawFirstEvent) {
					throw this.#error("Auth broker stream did not start with snapshot", { body: sse.data });
				}
				retired = true;
				break;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(sse.data);
			} catch (err) {
				throw this.#error("Auth broker stream returned malformed JSON", {
					body: sse.data,
					cause: err,
				});
			}
			const validated = snapshotStreamEventSchema(parsed);
			if (validated instanceof type.errors) {
				throw this.#error("Auth broker stream event failed schema validation", {
					body: validated.summary,
				});
			}
			const event = validated as SnapshotStreamEvent;
			if (!sawFirstEvent) {
				sawFirstEvent = true;
				if (event.kind !== "snapshot") {
					throw this.#error("Auth broker stream did not start with snapshot", { body: sse.data });
				}
			}
			yield event;
		}
		if (retired) return;
		if (!opts.signal?.aborted) {
			throw this.#error(
				sawFirstEvent
					? "Auth broker stream ended unexpectedly"
					: "Auth broker stream ended before initial snapshot",
				{ status: response.status },
			);
		}
	}

	/**
	 * Fetch broker usage, optionally for one provider, with a timeout sized
	 * for serialized same-provider account probes.
	 */
	fetchUsage(
		options: { signal?: AbortSignal; maxAccountsPerProvider?: number; provider?: string } = {},
	): Promise<UsageResponse> {
		const requestedAccountCount = options.maxAccountsPerProvider;
		const accountCount =
			typeof requestedAccountCount === "number" && Number.isFinite(requestedAccountCount)
				? Math.max(1, Math.floor(requestedAccountCount))
				: 1;
		const perAccountTimeoutMs = Math.max(DEFAULT_TIMEOUT_MS, this.#timeoutMs);
		const timeoutMs = perAccountTimeoutMs * (accountCount + 1);
		const query = options.provider !== undefined ? `?${new URLSearchParams({ provider: options.provider })}` : "";
		return this.#request<UsageResponse>("GET", `/v1/usage${query}`, {
			schema: "usageResponseSchema",
			signal: options.signal,
			timeoutMs,
		});
	}

	/** Recorded usage-limit snapshots from the broker host, oldest first. */
	fetchUsageHistory(
		query?: { sinceMs?: number; provider?: string },
		signal?: AbortSignal,
	): Promise<UsageHistoryResponse> {
		const params = new URLSearchParams();
		if (query?.sinceMs !== undefined) params.set("sinceMs", String(query.sinceMs));
		if (query?.provider) params.set("provider", query.provider);
		const path = `/v1/usage/history${params.size > 0 ? `?${params.toString()}` : ""}`;
		return this.#request<UsageHistoryResponse>("GET", path, { schema: "usageHistoryResponseSchema", signal });
	}

	/**
	 * Report batched observed request usage for per-install burn tracking. A
	 * `relayed` report (the auth-gateway's, for its callers) carries no
	 * `x-omp-version`: that header names this process, and the broker records it
	 * on the report's `clients` row.
	 */
	reportClientUsage(
		report: ClientUsageReportRequest,
		signal?: AbortSignal,
		opts: { relayed?: boolean } = {},
	): Promise<ClientUsageReportResponse> {
		return this.#request<ClientUsageReportResponse>("POST", "/v1/usage/observed", {
			body: report,
			schema: "clientUsageReportResponseSchema",
			signal,
			relayed: opts.relayed,
		});
	}

	/** Per-client token burn aggregates recorded by the broker host. */
	fetchClientUsageSummary(query?: { sinceMs?: number }, signal?: AbortSignal): Promise<ClientUsageSummaryResponse> {
		const params = new URLSearchParams();
		if (query?.sinceMs !== undefined) params.set("sinceMs", String(query.sinceMs));
		const path = `/v1/usage/clients${params.size > 0 ? `?${params.toString()}` : ""}`;
		return this.#request<ClientUsageSummaryResponse>("GET", path, {
			schema: "clientUsageSummaryResponseSchema",
			signal,
		});
	}

	notifyUsageStale(provider?: string, signal?: AbortSignal): Promise<UsageStaleResponse> {
		const params = new URLSearchParams();
		if (provider) params.set("provider", provider);
		const path = `/v1/usage/stale${params.size > 0 ? `?${params.toString()}` : ""}`;
		return this.#request<UsageStaleResponse>("POST", path, {
			schema: "usageStaleResponseSchema",
			signal,
		});
	}

	async refreshCredential(
		id: number,
		signal?: AbortSignal,
		reason?: OAuthRefreshReason,
	): Promise<CredentialRefreshResponse> {
		const suffix = reason ? `?reason=${reason}` : "";
		return this.#request<CredentialRefreshResponse>("POST", `/v1/credential/${id}/refresh${suffix}`, {
			schema: "credentialRefreshResponseSchema",
			signal,
		});
	}

	async disableCredential(id: number, cause: string, signal?: AbortSignal): Promise<CredentialDisableResponse> {
		const body: CredentialDisableRequest = { cause };
		return this.#request<CredentialDisableResponse>("POST", `/v1/credential/${id}/disable`, {
			body,
			schema: "credentialDisableResponseSchema",
			signal,
		});
	}

	/**
	 * Compare-and-set disable: the broker disables the row only while it still
	 * matches `expectedData` (the serialized credential this client mirrors).
	 * `"mismatch"` when the broker refused (409) because the row changed. Against
	 * brokers predating the route (404 no-route), falls back to the unconditional
	 * {@link disableCredential} and reports `"disabled"`.
	 */
	async disableCredentialIfMatches(
		id: number,
		expectedData: string,
		cause: string,
		signal?: AbortSignal,
	): Promise<"disabled" | "mismatch"> {
		const body: CredentialDisableIfMatchesRequest = { cause, expectedData };
		try {
			await this.#request<CredentialDisableResponse>("POST", `/v1/credential/${id}/disable-if-matches`, {
				body,
				schema: "credentialDisableResponseSchema",
				signal,
			});
			return "disabled";
		} catch (error) {
			if (!(error instanceof AuthBrokerError)) throw error;
			if (error.status === 409) return "mismatch";
			if (error.status !== 404 || !isBrokerNoRouteBody(error.body)) throw error;
		}
		await this.disableCredential(id, cause, signal);
		return "disabled";
	}

	/**
	 * Disabled-credential tombstones (identity + cause, no token material).
	 * Returns an empty list against brokers predating `GET
	 * /v1/credentials/disabled` (404).
	 */
	async listDisabledCredentials(provider?: string, signal?: AbortSignal): Promise<DisabledCredentialSummary[]> {
		const params = new URLSearchParams();
		if (provider) params.set("provider", provider);
		const path = `/v1/credentials/disabled${params.size > 0 ? `?${params.toString()}` : ""}`;
		try {
			const response = await this.#request<DisabledCredentialsResponse>("GET", path, {
				schema: "disabledCredentialsResponseSchema",
				signal,
			});
			return response.disabled;
		} catch (error) {
			if (error instanceof AuthBrokerError && error.status === 404) return [];
			throw error;
		}
	}

	async uploadCredential(
		provider: string,
		credential: AuthCredential,
		signal?: AbortSignal,
	): Promise<CredentialUploadResponse> {
		const body: CredentialUploadRequest = { provider, credential };
		return this.#request<CredentialUploadResponse>("POST", "/v1/credential", {
			body,
			schema: "credentialUploadResponseSchema",
			signal,
		});
	}

	async upsertCredentialBlock(
		id: number,
		block: CredentialBlockRequest,
		signal?: AbortSignal,
	): Promise<CredentialBlockResponse> {
		const body: CredentialBlockRequest = block;
		return this.#request<CredentialBlockResponse>("POST", `/v1/credential/${id}/block`, {
			body,
			schema: "credentialBlockResponseSchema",
			signal,
		});
	}

	async deleteCredentialBlock(
		id: number,
		block: CredentialBlockDeleteRequest,
		signal?: AbortSignal,
	): Promise<CredentialBlocksDeleteResponse> {
		return this.#request<CredentialBlocksDeleteResponse>("DELETE", `/v1/credential/${id}/block`, {
			body: block,
			schema: "credentialBlocksDeleteResponseSchema",
			signal,
		});
	}

	async deleteCredentialBlocks(id: number, signal?: AbortSignal): Promise<CredentialBlocksDeleteResponse> {
		return this.#request<CredentialBlocksDeleteResponse>("DELETE", `/v1/credential/${id}/blocks`, {
			schema: "credentialBlocksDeleteResponseSchema",
			signal,
		});
	}

	async #request<t>(
		method: "GET" | "POST" | "DELETE",
		path: string,
		opts: {
			schema: AuthBrokerResponseSchemaName;
			auth?: boolean;
			body?: unknown;
			signal?: AbortSignal;
			relayed?: boolean;
			timeoutMs?: number;
		},
	): Promise<t> {
		const response = await this.#fetchRaw(method, path, opts);
		const text = await this.#readBody(response);
		const raw = this.#parseJson(text, response.status);
		const validated = RESPONSE_SCHEMAS[opts.schema](raw);
		if (validated instanceof type.errors) {
			throw this.#error("Auth broker response failed schema validation", {
				status: response.status,
				body: validated.summary,
			});
		}
		return validated as t;
	}

	/** `headers`, with `Connection: close` once after an error answer; see {@link #dropConnection}. */
	#withConnection(headers: Record<string, string>): Record<string, string> {
		if (!this.#dropConnection) return headers;
		this.#dropConnection = false;
		return { ...headers, Connection: "close" };
	}

	#parseJson(text: string, status: number): unknown {
		try {
			return text.length === 0 ? null : JSON.parse(text);
		} catch (parseError) {
			throw this.#error("Auth broker returned malformed JSON", {
				status,
				body: text,
				cause: parseError,
			});
		}
	}

	/**
	 * Send `init` once more with the bearer `recovery` reads now, after `response`, a 401 that the broker marked
	 * ({@link recoversBearer}): it rejected the bearer before any mutation the request asked for ran. The reread and
	 * the replay each end with `callerSignal`, and also `timeoutMs` after they start when a timeout is given: the
	 * first attempt may have spent its own, as a snapshot long-poll does when the broker rejects it at the end of its
	 * wait. A source that fails sets `recovery.failed`, and its error propagates scrubbed ({@link #scrubbed}): a
	 * caller's source can quote a bearer this client sent before.
	 *
	 * The rejection is an error answer, so the next request, also one sent while the bearer is read again, drops its
	 * pooled connection. The replay does not wait for the rejection's body, and it is always sent with
	 * `Connection: close`.
	 */
	async #recoverRejectedBearer(
		url: string,
		init: RequestInit & { headers: Record<string, string> },
		response: Response,
		recovery: BearerRecovery,
		callerSignal: AbortSignal | undefined,
		timeoutMs?: number,
	): Promise<Response> {
		this.#dropConnection = true;
		let bearer: string;
		try {
			const readSignal = timeoutMs === undefined ? callerSignal : withTimeout(callerSignal, timeoutMs);
			bearer = this.#sent(await readBearer(recovery.source, readSignal, callerSignal));
		} catch (error) {
			recovery.failed = true;
			void response.body?.cancel().catch(() => {});
			throw this.#scrubbed(error);
		}
		const authorization = `Bearer ${bearer}`;
		if (authorization === init.headers.Authorization || callerSignal?.aborted) return response;
		recovery.used = true;
		void response.body?.cancel().catch(() => {});
		const signal = timeoutMs === undefined ? callerSignal : withTimeout(callerSignal, timeoutMs);
		const headers = { ...this.#withConnection(init.headers), Authorization: authorization, Connection: "close" };
		return this.#fetch(url, { ...init, headers, signal });
	}

	/**
	 * A client whose bearer comes from a source reads it before each attempt, with a timeout of its own (a slow
	 * read must not spend the transport's, which a long-poll needs whole), follows no redirect, and does not retry
	 * a mutation whose transport failed after an unknown outcome. Each attempt, and the replay after a marked
	 * bearer rejection, gets its own timeout from when it is sent. A bearer source that fails while recovering a
	 * rejection is reported without a retry. A source's error leaves scrubbed ({@link #scrubbed}), before an attempt
	 * or while recovering: a caller's source can quote a bearer this client sent before.
	 */
	async #fetchRaw(
		method: "GET" | "POST" | "DELETE",
		path: string,
		opts: {
			auth?: boolean;
			body?: unknown;
			signal?: AbortSignal;
			/** Sent for another client: omit this process's version header. */
			relayed?: boolean;
			headers?: Record<string, string>;
			timeoutMs?: number;
		},
	): Promise<Response> {
		const auth = opts.auth ?? true;
		const url = `${this.#baseUrl}${path}`;
		const headers: Record<string, string> = { Accept: "application/json", ...opts.headers };
		if (!opts.relayed) headers[AUTH_BROKER_CLIENT_VERSION_HEADER] = VERSION;
		const token = this.#token;
		if (auth && typeof token === "string") headers.Authorization = `Bearer ${token}`;
		let payload: string | undefined;
		if (opts.body !== undefined) {
			payload = JSON.stringify(opts.body);
			headers["Content-Type"] = "application/json";
		}

		// Fast-fail when the caller's signal is already aborted — avoids spinning
		// up a fetch + timer that the first `await` would just abort anyway.
		if (opts.signal?.aborted) {
			throw this.#error("Auth broker request aborted", { cause: opts.signal.reason });
		}

		const recovery: BearerRecovery | undefined =
			auth && typeof token !== "string" ? { source: token, used: false } : undefined;
		const maxRetries = recovery && method !== "GET" ? 0 : this.#maxRetries;
		const timeoutMs = opts.timeoutMs ?? this.#timeoutMs;

		let lastError: unknown;
		for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
			if (recovery) {
				let bearer: string;
				try {
					bearer = this.#sent(await readBearer(recovery.source, withTimeout(opts.signal, timeoutMs), opts.signal));
				} catch (error) {
					throw this.#scrubbed(error);
				}
				headers.Authorization = `Bearer ${bearer}`;
			}
			const signal = withTimeout(opts.signal, timeoutMs);
			try {
				const init = {
					method,
					headers: this.#withConnection(headers),
					body: payload,
					signal,
					redirect: typeof token === "string" ? undefined : ("error" as const),
				};
				const first = await this.#fetch(url, init);
				const response = recoversBearer(recovery, first)
					? await this.#recoverRejectedBearer(url, init, first, recovery, opts.signal, timeoutMs)
					: first;
				this.#noteBrokerVersion(response.headers);
				if (!response.ok && response.status !== 304) {
					this.#dropConnection = true;
					let text = "";
					try {
						text = await response.text();
					} catch (cause) {
						throw this.#error(`Auth broker request failed: ${response.status} ${response.statusText}`, {
							status: response.status,
							cause,
						});
					}
					throw this.#error(`Auth broker request failed: ${response.status} ${response.statusText}`, {
						status: response.status,
						body: text,
					});
				}
				return response;
			} catch (error) {
				lastError = error;
				if (recovery?.failed) throw this.#scrubbed(error);
				// Caller-driven abort wins over retry — the caller said stop.
				if (opts.signal?.aborted) {
					if (error instanceof AuthBrokerError && error.status !== undefined) throw error;
					throw this.#error("Auth broker request aborted", { cause: opts.signal.reason });
				}
				if (error instanceof AuthBrokerError && error.status !== undefined) {
					// HTTP errors (4xx/5xx) don't retry — caller knows what to do.
					throw error;
				}
				if (attempt >= maxRetries) break;
			}
		}
		throw this.#error(`Auth broker request failed after ${maxRetries + 1} attempt(s)`, {
			cause: lastError,
		});
	}

	#noteBrokerVersion(headers: Headers): void {
		const brokerVersion = headers.get(AUTH_BROKER_VERSION_HEADER);
		if (!brokerVersion || brokerVersion === this.#brokerVersion) return;
		this.#brokerVersion = brokerVersion;
		if (brokerVersion === VERSION) return;
		logger.warn("auth-broker runs a different omp version than this client", {
			url: this.#baseUrl,
			brokerVersion: this.#scrub(brokerVersion),
			clientVersion: VERSION,
		});
	}
}
