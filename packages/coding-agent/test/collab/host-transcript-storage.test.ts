/**
 * A collab guest pages a subagent's transcript from the host with
 * `fetch-transcript`. The host reads it through its session's storage: under
 * `session.storage: sql` the transcript is a row with no file behind it, and a
 * host that stats and reads the filesystem (or another storage) answers with
 * an error instead of the transcript's bytes.
 */
import { SQL } from "bun";
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { FETCH_TRANSCRIPT_FROM_BYTE_REFUSAL, importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import {
	COLLAB_PROTO,
	type CollabFrame,
	parseCollabLink,
	TRANSCRIPT_READ_CAP,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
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
import { LEASE_BACKENDS, openLeaseDb } from "../session/sql-session-lease-fixture";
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
			invalidate: () => {},
			getCachedContextBreakdown: () => ({ usedTokens: 0, contextWindow: 0 }),
		},
		ui: { requestRender: () => {} },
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

	async function serve(kind: "file" | "sql", text: string, initialStorage: SessionStorage = new FileSessionStorage()) {
		const previous = defaultSessionStorage();
		let storage = initialStorage;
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
		// A peer may send any JSON as the offset; the wire type admits only a number, so the frame goes out cast.
		return async (fromByte: number | string) => {
			guest.socket.send({ t: "fetch-transcript", reqId: ++reqId, agentId: id, fromByte } as unknown as CollabFrame);
			const reply = await guest.nextFrame();
			if (reply.t !== "transcript") throw new Error(`expected transcript, got ${reply.t}`);
			return reply;
		};
	}

	for (const kind of ["file", "sql"] as const) {
		it(`serves the bytes of a transcript held by ${kind} storage`, async () => {
			const text = `${JSON.stringify({ type: "session", id: "sub", cwd: "/tmp" })}\n${JSON.stringify({ type: "message", content: "héllo 😀" })}\n`;
			const fetchPage = await serve(kind, text);

			expect(await fetchPage(0)).toEqual({ t: "transcript", reqId: 1, text, newSize: Buffer.byteLength(text) });
			// A guest caught up to the end gets nothing new and the size it already has.
			expect(await fetchPage(Buffer.byteLength(text))).toEqual({
				t: "transcript",
				reqId: 2,
				text: "",
				newSize: Buffer.byteLength(text),
			});
		});

		it(`pages a ${kind} transcript larger than the reply cap on whole lines`, async () => {
			// 16032-byte lines of 4-byte characters: the 4 MiB cap falls inside line 262,
			// three bytes into a character.
			const line = `${JSON.stringify({ type: "message", content: "😀".repeat(4_000) })}\n`;
			const text = line.repeat(Math.ceil((TRANSCRIPT_READ_CAP * 1.5) / Buffer.byteLength(line)));
			const fetchPage = await serve(kind, text);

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

	for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
		it.skipIf(!url)(`projects a conflict after the first collaboration page on ${adapter}`, async () => {
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
			const storage = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const disputed = "COLLAB_DISPUTED_BODY";
			const disputedPatch = "COLLAB_DISPUTED_PATCH";
			const visible = "COLLAB_VISIBLE_BODY";
			const visiblePatch = "COLLAB_VISIBLE_PATCH";
			const sessionId = "01a1f900-0000-7000-8000-0000000000a4";
			const timestamp = "2026-01-01T00:00:00.000Z";
			const jsonl = (entry: object) => `${JSON.stringify(entry)}\n`;
			const note = (id: string, parentId: string | null, content: string) => ({
				type: "message",
				id,
				parentId,
				timestamp,
				message: { role: "user", content, timestamp: 1 },
			});
			const part = "x".repeat(64 * 1024);
			const padding = Array.from({ length: TRANSCRIPT_READ_CAP / part.length + 1 }, (_, index) =>
				note(`pad-${index}`, index === 0 ? "visible" : `pad-${index - 1}`, part),
			);
			const text = [
				{ type: "session", version: 3, id: sessionId, timestamp, cwd: "/tmp" },
				note("held", null, disputed),
				note("visible", "held", visible),
				...padding,
				{
					type: "custom",
					customType: "fork_conflict",
					id: "conflict",
					parentId: padding.at(-1)!.id,
					timestamp,
					data: { conflictId: "c1", entryId: "held", journal: { path: "left.jsonl", sessionId }, linePosition: 1 },
				},
				{
					type: "custom",
					customType: "entry_patch",
					id: "patch",
					parentId: "conflict",
					timestamp,
					data: {
						patches: [
							{ entryId: "held", message: { content: disputedPatch } },
							{ entryId: "visible", message: { content: visiblePatch } },
						],
					},
				},
			]
				.map(jsonl)
				.join("");
			const fetchPage = await serve("file", text, storage);
			const first = await fetchPage(0);
			expect(first.error).toBeUndefined();
			expect(first.text).not.toContain(disputed);
			expect(first.text).toContain("withheld_entry");
			expect(first.text).toContain(visible);
			expect(first.text).not.toContain('"id":"conflict"');
			if (!first.projectionRevision || first.nextByte === undefined) {
				throw new Error("UNKNOWN: host did not return a projected cursor");
			}
			expect(first.nextByte).toBeGreaterThan(0);
			expect(first.nextByte).toBeLessThan(first.newSize);

			const rest = await fetchPage(first.nextByte);
			expect(rest.error).toBeUndefined();
			expect(rest.projectionRevision).toBe(first.projectionRevision);
			expect(rest.nextByte).toBe(rest.newSize);
			expect(rest.text).toContain('"id":"conflict"');
			expect(rest.text).toContain(visiblePatch);
			expect(rest.text).not.toContain(disputedPatch);
		});
	}

	for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
		it.skipIf(!url)(
			`does not serve a discarded collaboration page after an equal-size rewrite on ${adapter}`,
			async () => {
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url!);
				const storage: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const sessionId = "01a1f900-0000-7000-8000-0000000000a5";
				const timestamp = "2026-01-01T00:00:00.000Z";
				const line = (entry: object) => `${JSON.stringify(entry)}\n`;
				const header = line({ type: "session", version: 3, id: sessionId, timestamp, cwd: "/tmp/é" });
				const note = (id: string, parentId: string | null, content: string) =>
					line({ type: "message", id, parentId, timestamp, message: { role: "user", content, timestamp: 1 } });
				const record = (id: string, parentId: string, customType: string, data: object) =>
					line({ type: "custom", id, parentId, timestamp, customType, data });
				const disputed = "COLLAB_RACED_DISPUTED_BODY";
				const patched = "COLLAB_RACED_DISPUTED_PATCH";
				const accepted = "COLLAB_RACED_ACCEPTED_BODY";
				const visible = "COLLAB_RACED_VISIBLE_NEIGHBOR";
				const conflict = record("conflict", "patch", "fork_conflict", {
					conflictId: "c1",
					entryId: "held",
					journal: { path: "left.jsonl", sessionId },
					linePosition: 1,
				});
				const neighbor = note("visible", "held", visible);
				const patch = record("patch", "visible", "entry_patch", {
					patches: [{ entryId: "held", message: { content: patched } }],
				});
				const resolution = record("resolved", "conflict", "fork_conflict_resolved", {
					conflictId: "c1",
					entryId: "held",
					choice: "replace",
				});
				const before = header + note("held", null, disputed) + neighbor + patch + conflict;
				const after =
					header +
					note("held", null, accepted) +
					neighbor +
					record("patch", "visible", "entry_patch", { patches: [] }) +
					conflict +
					resolution;
				const size = Math.max(Buffer.byteLength(before), Buffer.byteLength(after));
				const pad = (text: string) => `${text}${"\n".repeat(size - Buffer.byteLength(text))}`;
				const fetchPage = await serve("file", pad(before), storage);
				const readFrom = storage.readTextFrom?.bind(storage);
				if (!readFrom) throw new Error("UNKNOWN: could not instrument the host's storage read");
				const start = Buffer.byteLength(header);
				let rewrote = false;
				const spy = spyOn(storage, "readTextFrom").mockImplementation(async (path, offset, maxBytes) => {
					const page = await readFrom(path, offset, maxBytes);
					if (!rewrote && offset === start) {
						expect(page.text).toContain(patched);
						await storage.writeText(path, pad(after));
						await storage.drain();
						await storage.refresh?.({ paths: [path] });
						expect((await readFrom(path, offset)).size).toBe(page.size);
						rewrote = true;
					}
					return page;
				});
				try {
					const page = await fetchPage(start);
					expect(rewrote).toBe(true);
					expect(page.error).toBeUndefined();
					expect(page.text).toContain(visible);
					expect(page.text).not.toContain(disputed);
					expect(page.text).not.toContain(patched);
					expect(page.text).toContain(accepted);
					expect(page.newSize).toBe(size);
					expect(page.nextByte).toBe(size);
					expect(page.projectionRevision).toBeTruthy();
				} finally {
					spy.mockRestore();
				}
			},
		);
	}

	// If this regresses, a guest's fetch-transcript whose fromByte is not a safe integer goes unanswered (the guest
	// waits out its 10 or 20 s timeout and gets nothing) or reaches the storage read.
	it("answers a fetch-transcript whose fromByte is not a safe integer with an error at once, reading nothing, then serves the next", async () => {
		const text = `${JSON.stringify({ type: "session", id: "sub", cwd: "/tmp" })}\n`;
		const storage = new CountingFileStorage();
		const fetchPage = await serve("file", text, storage);
		const refusals = [await fetchPage(1.5), await fetchPage(Number.NaN)];
		const readsAfterRefusals = storage.reads;

		expect({ refusals, readsAfterRefusals, next: await fetchPage(0), reads: storage.reads }).toEqual({
			refusals: [1, 2].map(reqId => ({
				t: "transcript",
				reqId,
				text: "",
				newSize: 0,
				error: FETCH_TRANSCRIPT_FROM_BYTE_REFUSAL,
			})),
			readsAfterRefusals: 0,
			next: { t: "transcript", reqId: 3, text, newSize: Buffer.byteLength(text) },
			reads: 1,
		});
	}, 5_000);

	// If this regresses, the host's refusal echoes the offset a peer sent, so a guest makes it send back as much as
	// the guest sends it.
	it("answers a fetch-transcript whose fromByte is a long string with the fixed short reason, reading nothing, then serves the next", async () => {
		const text = `${JSON.stringify({ type: "session", id: "sub", cwd: "/tmp" })}\n`;
		const storage = new CountingFileStorage();
		const fetchPage = await serve("file", text, storage);
		const refusal = await fetchPage("x".repeat(256 * 1024));
		const readsAfterRefusal = storage.reads;

		expect({
			refusal,
			short: JSON.stringify(refusal).length < 256,
			readsAfterRefusal,
			next: await fetchPage(0),
			reads: storage.reads,
		}).toEqual({
			refusal: { t: "transcript", reqId: 1, text: "", newSize: 0, error: FETCH_TRANSCRIPT_FROM_BYTE_REFUSAL },
			short: true,
			readsAfterRefusal: 0,
			next: { t: "transcript", reqId: 2, text, newSize: Buffer.byteLength(text) },
			reads: 1,
		});
	}, 5_000);
});
