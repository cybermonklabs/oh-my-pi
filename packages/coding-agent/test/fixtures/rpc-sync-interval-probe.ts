/**
 * A held lookup that misses its deadline on a link whose other end lives (it answers the liveness probe and every
 * other lookup), then a second lookup, with the link's interval reader given by the caller: what each call ended
 * with, the probes sent, the death word, what the sayer saw, and each warning that the interval could not be read.
 *
 * Run as a script, with the interval as its one argument (`NaN`, `0`, `40`, ...), it prints the outcome as one JSON
 * line and exits. A row runs it so in a process of its own when the code under test can block the calling thread for
 * good: no timer of a blocked thread fires, so only a bound outside it (the row's, which kills the process) ends it.
 */
import { MessageChannel } from "node:worker_threads";
import { type RpcEndpoint, RpcLink, type RpcMethod } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { logger } from "@oh-my-pi/pi-utils";

type LookupApi = { lookup: RpcMethod<[string], string>; ping: RpcMethod<[number], number> };

/** The warning a synchronous call's wait gives when its link's interval reader throws or answers no usable time. */
export const INTERVAL_UNREAD = "RPC sync wait could not read its interval";

export interface HeldThenAnswered {
	/** The name of what the held call threw. */
	held: string | undefined;
	/** The second call's answer, or `threw: <message>`. */
	next: string;
	probes: number;
	death: number;
	seen: { begins: unknown[]; says: number; ends: number; probes: number };
	/** The warnings {@link INTERVAL_UNREAD}. */
	unread: number;
}

export function heldThenAnswered(everyMs: () => number): HeldThenAnswered {
	const channel = new MessageChannel();
	const counter = new Int32Array(new SharedArrayBuffer(4));
	const death = new Int32Array(new SharedArrayBuffer(4));
	const seen = { begins: [] as unknown[], says: 0, ends: 0, probes: 0 };
	const endpoint: RpcEndpoint = {
		listen: () => () => {},
		send: frame => {
			if (frame.t !== "sync" || frame.a[0] === "held") return;
			if (frame.m === "ping") seen.probes++;
			const value = frame.m === "ping" ? frame.a[0] : `answer:${String(frame.a[0])}`;
			channel.port2.postMessage({ id: frame.id, ok: true, raw: true, v: value });
			Atomics.add(counter, 0, 1);
			Atomics.notify(counter, 0);
		},
	};
	const link = new RpcLink<Record<string, never>, LookupApi>(endpoint, {
		name: "near",
		sync: { port: channel.port1, counter },
		death,
		syncTimeoutMs: 220,
		syncProbe: { method: "ping", boundMs: 300 },
		syncWaits: {
			everyMs,
			begin: (_method, args) => {
				seen.begins.push(args[0]);
				return { say: () => void seen.says++, end: () => void seen.ends++ };
			},
		},
	});
	let unread = 0;
	const stopCounting = logger.registerLogSink(event => {
		if (event.level === "warn" && event.message === INTERVAL_UNREAD) unread++;
	});
	try {
		let held: string | undefined;
		try {
			link.callSync("lookup", "held");
		} catch (error) {
			held = error instanceof Error ? error.name : String(error);
		}
		let next: string;
		try {
			next = link.callSync("lookup", "control");
		} catch (error) {
			next = `threw: ${error instanceof Error ? error.message : String(error)}`;
		}
		return { held, next, probes: seen.probes, death: Atomics.load(death, 0), seen, unread };
	} finally {
		stopCounting();
		link.close();
		channel.port1.close();
		channel.port2.close();
	}
}

if (import.meta.main) {
	const interval = Number(process.argv[2]);
	process.stdout.write(`${JSON.stringify(heldThenAnswered(() => interval))}\n`);
	process.exit(0);
}
