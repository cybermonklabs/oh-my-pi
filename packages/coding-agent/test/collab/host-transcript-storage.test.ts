/**
 * A collab guest pages a subagent's transcript from the host with
 * `fetch-transcript`. The host reads it through its session's storage: under
 * `session.storage: sql` the transcript is a row with no file behind it, and a
 * host that stats and reads the filesystem (or another storage) answers with
 * an error instead of the transcript's bytes.
 */
import { SQL } from "bun";
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { FETCH_TRANSCRIPT_FROM_BYTE_REFUSAL, importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost, TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

/** Storage the host session's manager reports; each test points it at its backend. */
let hostStorage: SessionStorage = new FileSessionStorage();

/** File storage that counts the session reads made through it. */
class CountingFileStorage extends FileSessionStorage {
	reads = 0;

	override readText(path: string): Promise<string> {
		this.reads++;
		return super.readText(path);
	}

	override readTextFrom(path: string, offset: number, maxBytes?: number): Promise<{ text: string; size: number }> {
		this.reads++;
		return super.readTextFrom(path, offset, maxBytes);
	}
}

/** Only the members CollabHost touches while a guest joins and fetches. */
function makeHostContext(): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: {
			getStorage: () => hostStorage,
			getSessionId: () => "sess-transcript-storage",
			getSessionFile: () => "/tmp/sess-transcript-storage.jsonl",
			getCwd: () => "/tmp",
			snapshotForReplication: () => ({
				header: {
					type: "session",
					id: "sess-transcript-storage",
					timestamp: new Date().toISOString(),
					cwd: "/tmp",
				},
				entries: [],
			}),
			onEntryAppended: undefined,
		},
		session: {
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "test",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => () => {},
			emitNotice: () => {},
			promptCustomMessage: () => Promise.resolve(),
			abort: () => Promise.resolve(),
		},
		eventBus: undefined,
		statusLine: {
			setCollabStatus: () => {},
			facts: () => ({ context: { tokens: 0, window: 0, percent: null } }),
		},
		showStatus: () => {},
		collabHost: undefined,
	} as unknown as InteractiveModeContext;
}

/** A raw guest that yields only the `welcome` and `transcript` frames these tests assert on. */
async function joinAsGuest(link: string): Promise<{ socket: CollabSocket; nextFrame(): Promise<CollabFrame> }> {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) throw new Error(parsed.error);
	const key = await importRoomKey(parsed.key);
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
	const queue: CollabFrame[] = [];
	const waiters: ((frame: CollabFrame) => void)[] = [];
	socket.onFrame = frame => {
		if (frame.t !== "welcome" && frame.t !== "transcript") return;
		const waiter = waiters.shift();
		if (waiter) waiter(frame);
		else queue.push(frame);
	};
	socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name: "transcript-reader" });
	socket.connect();
	return {
		socket,
		nextFrame: () => {
			const queued = queue.shift();
			if (queued) return Promise.resolve(queued);
			const { promise, resolve } = Promise.withResolvers<CollabFrame>();
			waiters.push(resolve);
			return promise;
		},
	};
}

let host: CollabHost;

beforeAll(async () => {
	installInMemoryRelay();
	host = new CollabHost(makeHostContext());
	// Port is irrelevant: the fake transport routes by the `role` query param.
	await host.start("ws://localhost:8787");
});

afterAll(async () => {
	uninstallInMemoryRelay();
	await host.stop("test done");
});

describe("collab host transcript fetch storage", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function serve(kind: "file" | "sql", text: string, fileStorage = new FileSessionStorage()) {
		const previous = defaultSessionStorage();
		let storage: SessionStorage = fileStorage;
		if (kind === "sql") {
			const client = new SQL("sqlite::memory:");
			storage = await SqlSessionStorage.create({ client });
			cleanups.push(() => client.end());
		}
		// The process default stays file storage: the host must read its session's.
		setDefaultSessionStorage(new FileSessionStorage());
		hostStorage = storage;
		cleanups.push(() => {
			setDefaultSessionStorage(previous);
			hostStorage = new FileSessionStorage();
		});
		const dir = TempDir.createSync("@omp-collab-transcript-storage-");
		cleanups.push(() => dir.removeSync());
		const id = `Sub-${kind}-${crypto.randomUUID()}`;
		const sessionFile = dir.join("main", `${id}.jsonl`);
		await storage.writeText(sessionFile, text);
		const file: Record<string, string> = {};
		if (kind === "file") {
			const stat = await fs.stat(sessionFile, { bigint: true });
			for (const field of ["dev", "ino", "birthtimeNs"] as const) {
				if (stat[field] > 0n) file[field] = String(stat[field]);
			}
		}
		const registry = AgentRegistry.global();
		const ref = registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile });
		cleanups.push(() => {
			registry.unregister(id, ref);
		});
		const guest = await joinAsGuest(host.link);
		cleanups.push(() => guest.socket.close());
		const welcome = await guest.nextFrame();
		if (welcome.t !== "welcome") throw new Error(`expected welcome, got ${welcome.t}`);
		let reqId = 0;
		return {
			file,
			async fetchPage(fromByte: number | string) {
				guest.socket.send({
					t: "fetch-transcript",
					reqId: ++reqId,
					agentId: id,
					fromByte,
				} as unknown as CollabFrame);
				const reply = await guest.nextFrame();
				if (reply.t !== "transcript") throw new Error(`expected transcript, got ${reply.t}`);
				return reply;
			},
		};
	}

	for (const kind of ["file", "sql"] as const) {
		it(`serves the bytes of a transcript held by ${kind} storage`, async () => {
			const text = `${JSON.stringify({ type: "session", id: "sub", cwd: "/tmp" })}\n${JSON.stringify({ type: "message", content: "héllo 😀" })}\n`;
			const { fetchPage, file } = await serve(kind, text);

			expect(await fetchPage(0)).toEqual({
				t: "transcript",
				reqId: 1,
				text,
				newSize: Buffer.byteLength(text),
				file,
			});
			// A guest caught up to the end gets nothing new and the size it already has.
			expect(await fetchPage(Buffer.byteLength(text))).toEqual({
				t: "transcript",
				reqId: 2,
				text: "",
				newSize: Buffer.byteLength(text),
				file,
			});
		});

		it(`pages a ${kind} transcript larger than the reply cap on whole lines`, async () => {
			// 16032-byte lines of 4-byte characters: the 4 MiB cap falls inside line 262,
			// three bytes into a character.
			const line = `${JSON.stringify({ type: "message", content: "😀".repeat(4_000) })}\n`;
			const text = line.repeat(Math.ceil((TRANSCRIPT_READ_CAP * 1.5) / Buffer.byteLength(line)));
			const { fetchPage } = await serve(kind, text);

			const first = await fetchPage(0);
			expect(first.error).toBeUndefined();
			expect(first.newSize).toBeLessThanOrEqual(TRANSCRIPT_READ_CAP);
			expect(first.text.endsWith("\n")).toBe(true);
			expect(Buffer.byteLength(first.text)).toBe(first.newSize);
			const rest = await fetchPage(first.newSize);
			expect(rest.newSize).toBe(Buffer.byteLength(text));
			expect(first.text + rest.text).toBe(text);
		});
	}

	// If this regresses, a guest's fetch-transcript whose fromByte is not a safe integer goes unanswered (the guest
	// waits out its 10 or 20 s timeout and gets nothing) or reaches the storage read.
	it("answers a fetch-transcript whose fromByte is not a safe integer with an error at once, reading nothing, then serves the next", async () => {
		const text = `${JSON.stringify({ type: "session", id: "sub", cwd: "/tmp" })}\n`;
		const storage = new CountingFileStorage();
		const { fetchPage, file } = await serve("file", text, storage);
		let fileOpens = 0;
		const realOpen = fs.open.bind(fs);
		const spy = spyOn(fs, "open").mockImplementation((...args) => {
			fileOpens++;
			return realOpen(...args);
		});
		try {
			const refusals = [await fetchPage(1.5), await fetchPage(Number.NaN)];
			const readsAfterRefusals = storage.reads + fileOpens;

			expect({ refusals, readsAfterRefusals, next: await fetchPage(0), reads: storage.reads + fileOpens }).toEqual({
				refusals: [1, 2].map(reqId => ({
					t: "transcript",
					reqId,
					text: "",
					newSize: 0,
					error: FETCH_TRANSCRIPT_FROM_BYTE_REFUSAL,
				})),
				readsAfterRefusals: 0,
				next: { t: "transcript", reqId: 3, text, newSize: Buffer.byteLength(text), file },
				reads: 1,
			});
		} finally {
			spy.mockRestore();
		}
	}, 5_000);

	// If this regresses, the host's refusal echoes the offset a peer sent, so a guest makes it send back as much as
	// the guest sends it.
	it("answers a fetch-transcript whose fromByte is a long string with the fixed short reason, reading nothing, then serves the next", async () => {
		const text = `${JSON.stringify({ type: "session", id: "sub", cwd: "/tmp" })}\n`;
		const storage = new CountingFileStorage();
		const { fetchPage, file } = await serve("file", text, storage);
		let fileOpens = 0;
		const realOpen = fs.open.bind(fs);
		const spy = spyOn(fs, "open").mockImplementation((...args) => {
			fileOpens++;
			return realOpen(...args);
		});
		try {
			const refusal = await fetchPage("x".repeat(256 * 1024));
			const readsAfterRefusal = storage.reads + fileOpens;

			expect({
				refusal,
				short: JSON.stringify(refusal).length < 256,
				readsAfterRefusal,
				next: await fetchPage(0),
				reads: storage.reads + fileOpens,
			}).toEqual({
				refusal: { t: "transcript", reqId: 1, text: "", newSize: 0, error: FETCH_TRANSCRIPT_FROM_BYTE_REFUSAL },
				short: true,
				readsAfterRefusal: 0,
				next: { t: "transcript", reqId: 2, text, newSize: Buffer.byteLength(text), file },
				reads: 1,
			});
		} finally {
			spy.mockRestore();
		}
	}, 5_000);
});
