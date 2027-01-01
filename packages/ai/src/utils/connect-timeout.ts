import * as net from "node:net";
import type { FetchImpl } from "../types";
import { getStandardProxyForUrl } from "./proxy";

/** Carries the code Bun gives a socket it could not open, so each retry classifier reads it as transient. */
export function connectTimeoutError(peer: URL, timeoutMs: number): Error {
	return Object.assign(new Error(`FailedToOpenSocket: no connection to ${peer.host} within ${timeoutMs / 1000}s`), {
		code: "FailedToOpenSocket",
	});
}

/** The addresses a request can connect to. Bun's fetch reads the standard proxy variables by rules of its own. */
function connectPeers(url: URL, init: RequestInit | undefined): URL[] {
	const proxy = init && "proxy" in init ? init.proxy : undefined;
	return [url, proxy, getStandardProxyForUrl(url)].flatMap(peer => {
		const parsed = peer instanceof URL ? peer : typeof peer === "string" ? URL.parse(peer) : null;
		return parsed ? [parsed] : [];
	});
}

/**
 * `fetch` that fails when its connection does not come up within `timeoutMs`. Bun's fetch has no such limit and does
 * not say when it connected, so a request without a response after half the time has a second connection to the same
 * address tried. Only when nothing answers that one either does the request end: a refusal is the request's own to
 * report, and a slow answer is no reason to end it.
 */
export async function fetchConnectingWithin(
	timeoutMs: number,
	fetch: FetchImpl,
	input: string | URL | Request,
	init: RequestInit | undefined,
): Promise<Response> {
	if (init && "unix" in init && init.unix) return fetch(input, init);
	const url = new URL(input instanceof Request ? input.url : input);
	const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined);
	const expired = new AbortController();
	const probes: net.Socket[] = [];
	const disarm = (): void => {
		clearTimeout(probeTimer);
		clearTimeout(limitTimer);
		for (const probe of probes.splice(0)) probe.destroy();
	};
	const limitTimer = setTimeout(() => expired.abort(connectTimeoutError(url, timeoutMs)), timeoutMs);
	const probeTimer = setTimeout(() => {
		for (const peer of connectPeers(url, init)) {
			const port = Number(peer.port) || (peer.protocol === "https:" ? 443 : 80);
			const probe = net.connect({ host: peer.hostname.replace(/^\[|\]$/g, ""), port });
			probe.once("connect", disarm);
			probe.once("error", disarm);
			probes.push(probe);
		}
	}, timeoutMs / 2);
	try {
		const signal = caller ? AbortSignal.any([caller, expired.signal]) : expired.signal;
		return await fetch(input, { ...init, signal });
	} catch (error) {
		throw expired.signal.aborted && !caller?.aborted ? expired.signal.reason : error;
	} finally {
		disarm();
	}
}
