/**
 * Event-loop meter of a pooled subagent worker (`subagent-meter-worker.ts`). A short timer records each stretch in
 * which the worker's loop did not run, on the wall clock main reads too. Over the {@link METER_CHANNEL} channel a test
 * asks for the longest such stretch inside a window of its own, or has the worker make a blocking call to main. A test
 * imports only this file's types: importing its values would start a meter on main.
 */
import { AgentRegistry } from "../../src/registry/agent-registry";

/** Name of the channel a test and the worker's meter talk over. */
const METER_CHANNEL = "omp-test-subagent-meter";

/** A test's request: the longest stretch without a tick inside `[from, to]`, or the worker's blocking read of `id`. */
export type MeterRequest =
	| { kind: "measure"; nonce: string; from: number; to: number }
	| { kind: "block"; nonce: string; id: string };

/** The meter's answer to the request `nonce`: the stretch in ms, or 0 once the blocking read returned. */
export interface MeterReply {
	nonce: string;
	value: number;
}

/** Tick of the meter. */
const TICK_MS = 5;

/** Stretches shorter than this are timer jitter, not a wait. */
const KEPT_MS = 20;

const stretches: Array<{ from: number; to: number }> = [];
let last = Date.now();
setInterval(() => {
	const now = Date.now();
	if (now - last >= KEPT_MS) stretches.push({ from: last, to: now });
	last = now;
}, TICK_MS).unref();

function isRequest(value: unknown): value is MeterRequest {
	if (typeof value !== "object" || value === null || typeof Reflect.get(value, "nonce") !== "string") return false;
	const kind: unknown = Reflect.get(value, "kind");
	if (kind === "block") return typeof Reflect.get(value, "id") === "string";
	if (kind !== "measure") return false;
	return typeof Reflect.get(value, "from") === "number" && typeof Reflect.get(value, "to") === "number";
}

/** The longest part of `[from, to]` the worker's loop spent without a tick, the stretch open now included. */
function longestInside(from: number, to: number): number {
	let longest = 0;
	for (const stretch of [...stretches, { from: last, to: Date.now() }]) {
		longest = Math.max(longest, Math.min(stretch.to, to) - Math.max(stretch.from, from));
	}
	return longest;
}

const channel = new BroadcastChannel(METER_CHANNEL);
channel.addEventListener("message", (event: MessageEvent<unknown>) => {
	const request = event.data;
	if (!isRequest(request)) return;
	if (request.kind === "block") {
		// A read of main's registry in the blocking form: the worker's loop stops until main answers.
		AgentRegistry.global().get(request.id);
		channel.postMessage({ nonce: request.nonce, value: 0 } satisfies MeterReply);
		return;
	}
	channel.postMessage({ nonce: request.nonce, value: longestInside(request.from, request.to) } satisfies MeterReply);
});
