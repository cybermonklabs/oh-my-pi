/**
 * A synchronous storage call that misses its deadline is latency, not the storage thread's death
 * (`session/remote-session-storage.ts`, `thread/rpc.ts`): the client asks the thread for a sign of life (its
 * `ping` handler), and only a thread that answers neither sets the shared death word, which ends the process for
 * every session in it (`session/storage-thread-host.ts` `die`).
 *
 * The test plays the storage thread: it decides which call waits how long for its reply, so one client's store
 * call takes longer than the deadline while the thread goes on serving every other client. The control is the
 * second case: a thread that answers nothing at all, whose client must set the death word.
 *
 * The deadline is a real wall-clock bound, read with `performance.now()` inside a worker's blocking
 * `Atomics.wait`: no fake clock reaches it, so the slow case waits out the real minute. Every other wait here is
 * on a signal, not on a duration.
 */
import { afterEach, expect, it } from "bun:test";
import { STORAGE_SYNC_DEADLINE_MS } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import type { StorageCapabilities, StorageClientEnds } from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";

const CLIENT = new URL("./fixtures/storage-thread-deadline-client.ts", import.meta.url).href;

/** Only the members these cases call; a client mirrors exactly the opened store's. */
const CAPABILITIES: StorageCapabilities = {
	methods: ["existsSync"],
	defersSyncPublish: false,
	sharedWithoutLease: false,
	idLookupFallback: undefined,
	blobTier: false,
	blobTierMethods: [],
};

interface Called {
	type: "called";
	label: string;
	ok: boolean;
	value: unknown;
	error?: { name: string; message: string };
	ms: number;
	death: number;
	syncFailures: number;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const stop of cleanups.splice(0)) stop();
});

/**
 * The storage thread's side of one client's link, served by this thread: `ping` is answered at once, and the
 * `slowCall`th `op` waits `slowMs` for its reply (the injected slowness; product code is untouched). With `mute`
 * nothing is answered at all. `served` counts the frames it saw, and `sawSlow` settles when the slow one arrived.
 */
function serveClient(death: SharedArrayBuffer, options: { slowCall?: number; slowMs?: number; mute?: boolean }) {
	const frames = new MessageChannel();
	const replies = new MessageChannel();
	const counter = new SharedArrayBuffer(4);
	const word = new Int32Array(counter);
	const served = { ops: 0, pings: 0 };
	const slowArrived = Promise.withResolvers<void>();
	const reply = (id: number, value: unknown): void => {
		replies.port2.postMessage({ id, ok: true, v: value, raw: true });
		Atomics.add(word, 0, 1);
		Atomics.notify(word, 0);
	};
	frames.port2.addEventListener("message", event => {
		// The link's own wire form (`thread/rpc.ts`): this end plays the storage thread, so it reads frames raw.
		const frame = (event as MessageEvent).data as { t: string; id: number; m: string };
		if (frame.t !== "sync") return;
		if (frame.m === "ping") {
			served.pings++;
			if (!options.mute) reply(frame.id, frame.id);
			return;
		}
		served.ops++;
		if (options.mute) return;
		if (served.ops === options.slowCall) {
			// The one slow reply this case is about: a store call that takes longer than the client's deadline.
			const timer = setTimeout(() => reply(frame.id, true), options.slowMs ?? 0);
			cleanups.push(() => clearTimeout(timer));
			slowArrived.resolve();
			return;
		}
		reply(frame.id, true);
	});
	frames.port2.start();
	replies.port2.start();
	const ends: StorageClientEnds = {
		framePort: frames.port1,
		replyPort: replies.port1,
		counter,
		death,
		client: "w-deadline",
	};
	cleanups.push(() => {
		frames.port2.close();
		replies.port2.close();
	});
	return { ends, transfer: [frames.port1, replies.port1], served, slowArrived: slowArrived.promise };
}

/** A worker client of `ends`, and a way to wait for its next answer. */
function client(name: string, ends: StorageClientEnds, transfer: MessagePort[], bounds?: Record<string, number>) {
	const worker = new Worker(CLIENT, { type: "module" });
	cleanups.push(() => worker.terminate());
	const answers: unknown[] = [];
	const waiters: ((answer: unknown) => void)[] = [];
	worker.addEventListener("message", (event: MessageEvent) => {
		const waiter = waiters.shift();
		if (waiter) waiter(event.data);
		else answers.push(event.data);
	});
	const next = (ms: number): Promise<unknown> => {
		const ready = answers.shift();
		if (ready !== undefined) return Promise.resolve(ready);
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => reject(new Error(`${name}: no answer in ${ms} ms`)), ms);
		waiters.push(answer => {
			clearTimeout(timer);
			resolve(answer);
		});
		return promise;
	};
	worker.postMessage({ type: "open", ends, capabilities: CAPABILITIES, ...bounds }, transfer);
	return {
		opened: next(15_000),
		call(label: string) {
			worker.postMessage({ type: "call", path: "/sessions/one.jsonl", label });
		},
		next,
	};
}

it("fails only its own caller when a store call takes longer than the sync deadline", async () => {
	// One shared death word, as the host gives every client of one thread.
	const death = new SharedArrayBuffer(4);
	const slow = serveClient(death, { slowCall: 1, slowMs: STORAGE_SYNC_DEADLINE_MS + 1_000 });
	const other = serveClient(death, {});
	const slowClient = client("w-slow", slow.ends, slow.transfer);
	const otherClient = client("w-other", other.ends, other.transfer);
	await Promise.all([slowClient.opened, otherClient.opened]);

	slowClient.call("slow");
	// The call is in flight (its frame reached the thread), so the next case runs beside it, not after it.
	await slow.slowArrived;
	otherClient.call("during");
	const during = (await otherClient.next(20_000)) as Called;
	expect({ label: during.label, ok: during.ok, value: during.value, death: during.death }).toEqual({
		label: "during",
		ok: true,
		value: true,
		death: 0,
	});

	const slowAnswer = (await slowClient.next(STORAGE_SYNC_DEADLINE_MS + 30_000)) as Called;
	expect({
		label: slowAnswer.label,
		ok: slowAnswer.ok,
		error: slowAnswer.error?.name,
		death: slowAnswer.death,
		syncFailures: slowAnswer.syncFailures,
		overDeadline: slowAnswer.ms >= STORAGE_SYNC_DEADLINE_MS,
	}).toEqual({
		label: "slow",
		ok: false,
		error: "RpcTimeoutError",
		// The thread lives: the death word stays clear and nothing fail-stopped the process.
		death: 0,
		syncFailures: 0,
		overDeadline: true,
	});
	// The instrument saw the probe: the client asked the thread for a sign of life and the thread answered.
	expect(slow.served.pings).toBeGreaterThan(0);

	// The slow client's own next call goes through, and so does the other client's.
	slowClient.call("after");
	const after = (await slowClient.next(20_000)) as Called;
	expect({ label: after.label, ok: after.ok, death: after.death }).toEqual({ label: "after", ok: true, death: 0 });
	otherClient.call("later");
	const later = (await otherClient.next(20_000)) as Called;
	expect({ label: later.label, ok: later.ok, death: later.death }).toEqual({ label: "later", ok: true, death: 0 });
}, 180_000);

it("declares the thread dead when it answers neither the call nor the probe after it (control)", async () => {
	const death = new SharedArrayBuffer(4);
	const mute = serveClient(death, { mute: true });
	const muteClient = client("w-mute", mute.ends, mute.transfer, { syncTimeoutMs: 1_000, syncProbeMs: 500 });
	await muteClient.opened;
	muteClient.call("mute");
	const answer = (await muteClient.next(30_000)) as Called;
	expect({
		label: answer.label,
		ok: answer.ok,
		error: answer.error?.name,
		death: answer.death,
		syncFailures: answer.syncFailures,
	}).toEqual({
		label: "mute",
		ok: false,
		error: "RpcTimeoutError",
		// Nothing answered: the client sets the shared word and the host's fail-stop runs.
		death: 1,
		syncFailures: 1,
	});
	// The probe was sent and went unanswered: the instrument that saw life in the first case can also see none.
	expect(mute.served.pings).toBeGreaterThan(0);
	// The shared word is the one every client of the thread reads.
	expect(Atomics.load(new Int32Array(death), 0)).toBe(1);
}, 60_000);

it("keeps the sync deadline at a minute", () => {
	expect(STORAGE_SYNC_DEADLINE_MS).toBe(60_000);
});
