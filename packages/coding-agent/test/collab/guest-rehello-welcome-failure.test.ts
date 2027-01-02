/**
 * A guest that already joined says hello again (the host asked it to resync, as after an overload; a relay
 * reconnect does the same), and the host cannot build that welcome once, so it answers with an error. The guest
 * shows the reason and keeps its welcome timer: when the timer ends it says hello again and is back in the room.
 * Before, the error cleared the timer, and the guest dropped every later frame until the person left.
 */
import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import { generateRoomKey, importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { COLLAB_PROTO, formatCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cleanupCollab, guestContext, onCleanup } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	installInMemoryRelay();
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
});

afterEach(async () => {
	await cleanupCollab();
	mock.restore();
	resetSettingsForTest();
});

async function until(condition: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (condition()) return;
		await Bun.sleep(5);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

it("a joined guest whose hello meets one failed welcome says hello again when its welcome timer ends", async () => {
	const roomId = "rehello-welcome-failure-room";
	const roomKey = generateRoomKey();
	const host = new CollabSocket({
		wsUrl: `ws://localhost:8788/r/${roomId}`,
		role: "host",
		key: await importRoomKey(roomKey),
	});
	onCleanup(() => host.close());
	let hellos = 0;
	const welcome = (peer: number) => {
		host.send(
			{
				t: "welcome",
				proto: COLLAB_PROTO,
				header: { type: "session", id: `${roomId}-session`, timestamp: "2026-06-26T00:00:00Z", cwd: "/tmp" },
				state: {
					isStreaming: false,
					queuedMessageCount: 0,
					sessionName: "host session",
					cwd: "/tmp",
					participants: [{ name: "Host", role: "host" }],
				},
				agents: [],
				entryCount: 0,
			},
			peer,
		);
	};
	let guestPeer = 0;
	const opened = Promise.withResolvers<void>();
	host.onOpen = () => opened.resolve();
	host.onFrame = (frame, fromPeer) => {
		if (frame.t !== "hello") return;
		hellos++;
		guestPeer = fromPeer;
		// The second hello meets the one failed welcome build.
		if (hellos === 2)
			host.send({ t: "error", message: "the host could not send the session: Error: boom" }, fromPeer);
		else welcome(fromPeer);
	};
	host.connect();
	await opened.promise;

	const errors: string[] = [];
	const statuses: string[] = [];
	const ctx = guestContext({
		showError: (message: string) => {
			errors.push(message);
		},
		showStatus: (message: string) => {
			statuses.push(message);
		},
	} as never);
	const guest = new CollabGuestLink(ctx);
	onCleanup(() => guest.leave("test cleanup").catch(() => {}));
	await guest.join(formatCollabLink("ws://localhost:8788", roomId, roomKey));
	expect(hellos).toBe(1);

	// From here the guest's 30 s welcome timer runs for 300 ms.
	const realSetTimeout = globalThis.setTimeout;
	spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number) =>
		realSetTimeout(handler, ms === 30_000 ? 300 : ms)) as never);
	// The host asks the joined guest to resync, as it does after an overload.
	host.send({ t: "error", message: "resync please", resync: true }, guestPeer);
	await until(() => errors.length > 0, "the failed welcome's error");
	expect(hellos).toBe(2);
	expect(errors).toEqual(["Collab host: the host could not send the session: Error: boom"]);

	// The welcome timer has not ended yet: the guest waits for it.
	expect(hellos).toBe(2);
	await until(() => statuses.at(-1) === "Reconnected to collab session", "the guest to be back in the room");
	expect(hellos).toBe(3);
}, 20_000);
