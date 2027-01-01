import * as net from "node:net";
import type { FetchImpl } from "../types";
import { getStandardProxyForUrl } from "./proxy";

/** Carries the code Bun gives a socket it could not open, so each retry classifier reads it as transient. */
export function connectTimeoutError(peer: URL, timeoutMs: number): Error {
	return Object.assign(new Error(`FailedToOpenSocket: no connection to ${peer.host} within ${timeoutMs / 1000}s`), {
		code: "FailedToOpenSocket",
	});
}

/** Steps of the second half of the limit, see {@link fetchConnectingWithin}. */
const PROBE_STEPS = 5;

/**
 * The addresses to try for a request: the proxy it goes through, else its own. With `NO_PROXY` set it is both: Bun
 * reads that list by rules of its own (`*.host`, address ranges), so either can be the one.
 */
function connectPeers(url: URL, init: RequestInit | undefined): URL[] {
	const given = init && "proxy" in init ? init.proxy : undefined;
	const named = given ?? getStandardProxyForUrl(url);
	const proxy = named instanceof URL ? named : typeof named === "string" ? URL.parse(named) : null;
	if (!proxy) return [url];
	return given === undefined && (Bun.env.NO_PROXY || Bun.env.no_proxy) ? [url, proxy] : [proxy];
}

/**
 * `fetch` that fails when its connection does not come up within `timeoutMs`. Bun's fetch has no such limit and does
 * not say when it connected, so a request without a response after half the time has a second connection to the same
 * address tried. Only when nothing answers that one either does the request end: a refusal is the request's own to
 * report, and a slow answer is no reason to end it.
 *
 * Bun sends the request on a thread of its own, so the server can have it while this one is busy, and a busy event loop
 * runs the timers that are due before it looks at a socket. So the second try has its half from when it began, in steps:
 * a busy stretch costs it one step, however long it was.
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
		clearTimeout(timer);
		for (const probe of probes.splice(0)) probe.destroy();
	};
	const step = (left: number): void => {
		if (left === 0) expired.abort(connectTimeoutError(url, timeoutMs));
		else timer = setTimeout(step, timeoutMs / 2 / PROBE_STEPS, left - 1);
	};
	let timer = setTimeout(() => {
		const peers = connectPeers(url, init);
		let open = peers.length;
		for (const peer of peers) {
			const port = Number(peer.port) || (peer.protocol === "https:" ? 443 : 80);
			const probe = net.connect({ host: peer.hostname.replace(/^\[|\]$/g, ""), port });
			probe.once("connect", disarm);
			probe.once("error", () => {
				if (--open === 0) disarm();
			});
			probes.push(probe);
		}
		step(PROBE_STEPS);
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
