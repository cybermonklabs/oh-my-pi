import { expect, it } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { startLocalRelay } from "../../../collab-web/scripts/local-relay";
import { generateRoomKey, importRoomKey, open } from "../../src/collab/crypto";
import { COLLAB_PROTO, type CollabFrame, unpackEnvelope } from "../../src/collab/protocol";
import { CollabSocket } from "../../src/collab/relay-client";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

it("serves a joining guest, stops serving it on departure, and serves the next one", async () => {
	const relay = startLocalRelay();
	const key = await importRoomKey(generateRoomKey());
	const wsUrl = `${relay.url}/r/servinglifecycle`;
	const host = new CollabSocket({ wsUrl, role: "host", key });
	const ready = Promise.withResolvers<void>();
	const peers: number[] = [];
	const greeted: Promise<void>[] = [];
	host.onOpen = ready.resolve;
	host.onFrame = (frame, peer) => {
		if (frame.t !== "hello") return;
		peers.push(peer);
		host.send({ t: "error", message: `served ${peer}` }, peer);
	};

	function joinGuest(name: string): CollabSocket {
		const guest = new CollabSocket({ wsUrl, role: "guest", key });
		const seen = Promise.withResolvers<void>();
		guest.onOpen = () => guest.send({ t: "hello", proto: COLLAB_PROTO, name });
		guest.onFrame = frame => {
			if (frame.t === "error") seen.resolve();
		};
		greeted.push(seen.promise);
		guest.connect();
		return guest;
	}

	const settle = async (predicate: () => boolean, message: string): Promise<void> => {
		const deadline = Date.now() + 3_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error(message);
			await Bun.sleep(5);
		}
	};

	let first: CollabSocket | undefined;
	let second: CollabSocket | undefined;
	try {
		host.connect();
		await ready.promise;

		first = joinGuest("first");
		await greeted[0];
		const firstPeer = peers[0]!;
		// The happy path must not depend on any admission signal: a guest that has
		// only said hello is served, and its targeted frame arrived above.
		expect(firstPeer).toBeGreaterThan(0);
		expect(host.isServing(firstPeer)).toBe(true);

		first.close();
		await settle(() => !host.isServing(firstPeer), "host kept serving a departed peer");

		second = joinGuest("second");
		await greeted[1];
		const secondPeer = peers[1]!;
		expect(secondPeer).not.toBe(firstPeer);
		expect(host.isServing(secondPeer)).toBe(true);
		expect(host.isServing(firstPeer)).toBe(false);
	} finally {
		second?.close();
		first?.close();
		host.close();
		relay.stop();
	}
}, 10000);

function observeWrites(transport: "Bun loopback" | "in-memory relay", receive: (bytes: Uint8Array) => void) {
	if (transport === "in-memory relay") {
		const relay = installInMemoryRelay();
		const forward = relay.forward.bind(relay);
		relay.forward = (socket, bytes) => {
			receive(bytes);
			forward(socket, bytes);
		};
		return { url: "ws://127.0.0.1:8788/r/reentrant-write", stop: uninstallInMemoryRelay };
	}
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, listener) {
			if (listener.upgrade(request)) return;
			return new Response("expected WebSocket", { status: 400 });
		},
		websocket: {
			message(_socket, data) {
				if (typeof data !== "string") receive(new Uint8Array(data));
			},
		},
	});
	return { url: `ws://127.0.0.1:${server.port}/r/reentrant-write`, stop: () => server.stop(true) };
}

for (const transport of ["Bun loopback", "in-memory relay"] as const) {
	for (const cancelDuringWrite of [true, false]) {
		it(`writes subsequent peers when a write callback ${cancelDuringWrite ? "cancels" : "keeps"} its batch (${transport})`, async () => {
			const key = await importRoomKey(generateRoomKey());
			const tail = Promise.withResolvers<void>();
			const envelopes: { peer: number; payload: Uint8Array }[] = [];
			const relay = observeWrites(transport, bytes => {
				const envelope = unpackEnvelope(bytes);
				if (!envelope) throw new Error("Expected a complete relay envelope");
				envelopes.push({ peer: envelope.peerId, payload: envelope.payload });
				if (envelope.peerId === 12) tail.resolve();
			});
			const socket = new CollabSocket({ wsUrl: relay.url, role: "host", key });
			const opened = Promise.withResolvers<void>();
			socket.onOpen = opened.resolve;
			const notice: CollabFrame = {
				t: "event",
				event: { type: "notice", level: "info", message: "first directed frame" },
			};
			const chunk: CollabFrame = { t: "snapshot-chunk", entries: [], final: true };
			const state: CollabFrame = {
				t: "state",
				state: {
					cwd: "/",
					isStreaming: false,
					queuedMessageCount: 0,
					participants: [{ name: "host", role: "host" }],
				},
			};
			const marker: CollabFrame = {
				t: "event",
				event: { type: "notice", level: "info", message: "last marker" },
			};
			const written: number[] = [];
			let dropped = 0;
			try {
				socket.connect();
				await withTimeout(opened.promise, 4_000, "relay did not connect");
				expect(
					socket.sendBatch([notice, chunk], 7, [], frame => {
						written.push(7);
						if (frame === notice && cancelDuringWrite) dropped = socket.dropPeer(7);
					}),
				).toBe(true);
				socket.send(state, 11, () => written.push(11));
				socket.send(marker, 12, () => written.push(12));
				await withTimeout(tail.promise, 4_000, "relay did not receive the later marker");
				expect(socket.isOpen).toBe(true);
				expect(dropped).toBe(cancelDuringWrite ? 1 : 0);
				const targets = envelopes.map(envelope => envelope.peer);
				const expectedTargets = cancelDuringWrite ? [7, 11, 12] : [7, 7, 11, 12];
				expect(targets, `Relay wrote targets ${JSON.stringify(targets)}`).toEqual(expectedTargets);
				expect(written).toEqual(expectedTargets);
				expect(await Promise.all(envelopes.map(envelope => open(key, envelope.payload)))).toEqual(
					cancelDuringWrite ? [notice, state, marker] : [notice, chunk, state, marker],
				);
			} finally {
				socket.close();
				await relay.stop();
			}
		});
	}
}

for (const closeNow of [true, false]) {
	it(`writes a frame once when its write callback closes the socket ${closeNow ? "at once" : "in a microtask"}`, async () => {
		const key = await importRoomKey(generateRoomKey());
		const serverClosed = Promise.withResolvers<void>();
		const received: Uint8Array[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, listener) {
				if (listener.upgrade(request)) return;
				return new Response("expected WebSocket", { status: 400 });
			},
			websocket: {
				message(_socket, data) {
					if (typeof data !== "string") received.push(new Uint8Array(data));
				},
				close() {
					serverClosed.resolve();
				},
			},
		});
		const socket = new CollabSocket({ wsUrl: `ws://127.0.0.1:${server.port}/r/close-on-write`, role: "host", key });
		const opened = Promise.withResolvers<void>();
		socket.onOpen = opened.resolve;
		const notice: CollabFrame = { t: "event", event: { type: "notice", level: "info", message: "write then close" } };
		let callbacks = 0;
		try {
			socket.connect();
			await withTimeout(opened.promise, 4_000, "relay did not connect");
			socket.send(notice, 7, () => {
				callbacks++;
				if (closeNow) socket.close();
				// A microtask runs before the drain resumes after the write.
				else queueMicrotask(() => socket.close());
			});
			await withTimeout(serverClosed.promise, 4_000, "relay did not see the close");
			const frames = await Promise.all(
				received.map(async bytes => {
					const envelope = unpackEnvelope(bytes);
					if (!envelope) throw new Error("Expected a complete relay envelope");
					return { peer: envelope.peerId, frame: await open(key, envelope.payload) };
				}),
			);
			expect(callbacks).toBe(1);
			expect(frames).toEqual([{ peer: 7, frame: notice }]);
		} finally {
			socket.close();
			await server.stop(true);
		}
	});
}
