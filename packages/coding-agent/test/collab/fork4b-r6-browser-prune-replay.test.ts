/**
 * The collaboration browser keeps journal order (design 6, section 13): a collab guest pages a subagent's transcript
 * from the host with `fetch-transcript`, and the agent drawer's poll (`decideTranscriptPoll` with one
 * `EntryPatchReplay`) shows the effective tool result after the journal's `entry_patch` and `tool_result_prune`
 * records in file order, also when the tool result and the prune arrive in different replies.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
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
import { applyRecordsForReader } from "@oh-my-pi/pi-coding-agent/session/withheld";
import { TempDir } from "@oh-my-pi/pi-utils";
import { EntryPatchReplay } from "@oh-my-pi/pi-utils/entry-patches";
import { repaintPatchedRows, type TranscriptLine } from "../../../collab-web/src/lib/entry-patch-rows";
import { decideTranscriptPoll } from "../../../collab-web/src/lib/transcript-poll";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

/** Storage the host session's manager reports. */
let hostStorage: SessionStorage = new FileSessionStorage();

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

describe("collab browser transcript rows after journal replay", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** Register a subagent whose transcript file holds `text`, join as a guest, and return its page fetch. */
	async function serve(text: string) {
		const previous = defaultSessionStorage();
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		hostStorage = storage;
		cleanups.push(() => {
			setDefaultSessionStorage(previous);
			hostStorage = new FileSessionStorage();
		});
		const dir = TempDir.createSync("@omp-fork4b-r6-browser-prune-");
		cleanups.push(() => dir.removeSync());
		const id = `Sub-${crypto.randomUUID()}`;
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
		const fetchPage = async (fromByte: number | string) => {
			guest.socket.send({ t: "fetch-transcript", reqId: ++reqId, agentId: id, fromByte } as unknown as CollabFrame);
			const reply = await guest.nextFrame();
			if (reply.t !== "transcript") throw new Error(`expected transcript, got ${reply.t}`);
			return reply;
		};
		return Object.assign(fetchPage, { sessionFile });
	}

	const timestamp = "2025-01-01T00:00:00.000Z";
	const head = [
		{ type: "session", id: "sub", cwd: "/tmp", version: 3, timestamp },
		{
			type: "message",
			id: "result",
			parentId: null,
			timestamp,
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "reviewOutput",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "original output" }],
			},
		},
	] as object[];
	const patch = (text: string) => ({
		type: "custom",
		customType: "entry_patch",
		id: `patch-${text.length}`,
		parentId: "result",
		timestamp,
		data: { patches: [{ entryId: "result", message: { content: [{ type: "text", text }] } }] },
	});
	const prune = {
		type: "custom",
		customType: "tool_result_prune",
		id: "prune",
		parentId: "result",
		timestamp,
		data: { results: [{ entryId: "result", notice: "prune notice", prunedAt: 10 }] },
	};
	const lines = (rows: readonly object[]) => rows.map(row => `${JSON.stringify(row)}\n`).join("");
	const shownText = (row: unknown) =>
		(row as { message?: { content?: { text?: string }[] } } | undefined)?.message?.content?.[0]?.text;

	for (const order of ["prune only", "patch then prune", "prune then patch", "patch only"] as const) {
		it(`renders the effective output from the host reply (${order})`, async () => {
			const transcript = [...head];
			if (order === "patch then prune" || order === "patch only") transcript.push(patch("patched output"));
			if (order !== "patch only") transcript.push(prune);
			if (order === "prune then patch") transcript.push(patch("patched output"));
			const expected = order.endsWith("prune") || order === "prune only" ? "prune notice" : "patched output";
			const records = applyRecordsForReader(
				structuredClone(transcript) as Parameters<typeof applyRecordsForReader>[0],
			);
			const effective = records.find(entry => entry.id === "result");
			expect(effective).toMatchObject({ message: { content: [{ type: "text", text: expected }] } });
			const fetchPage = await serve(lines(transcript));
			const reply = await fetchPage(0);
			expect(reply.error).toBeUndefined();
			const decision = decideTranscriptPoll(
				{ kind: "rows", text: reply.text, newSize: reply.newSize },
				"",
				new EntryPatchReplay<TranscriptLine>(),
			);
			if (decision.action !== "advance") throw new Error("UNKNOWN: browser skipped host reply");
			const shown = decision.fresh.find(entry => entry.id === "result");
			if (!shown) throw new Error("UNKNOWN: tool result absent from browser transcript rows");
			expect(shownText(shown)).toBe(expected);
			// A record is never a row.
			expect(decision.fresh.map(entry => entry.id)).toEqual(["result"]);
		});
	}

	// The prune arrives in a later reply than the tool result: the drawer's one replay holds the result from the
	// first reply and repaints it with the records of the next, in file order.
	for (const [order, first, later, expected] of [
		["prune only", [], [prune], "prune notice"],
		["patch then prune", [patch("patched output")], [prune], "prune notice"],
		["prune then patch", [], [prune, patch("later patch")], "later patch"],
		["patch only", [], [patch("later patch")], "later patch"],
	] as const) {
		it(`repaints the earlier row when the records arrive in a later reply (${order})`, async () => {
			const fetchPage = await serve(lines([...head, ...first]));
			const replay = new EntryPatchReplay<TranscriptLine>();
			const firstReply = await fetchPage(0);
			expect(firstReply.error).toBeUndefined();
			const firstDecision = decideTranscriptPoll(
				{ kind: "rows", text: firstReply.text, newSize: firstReply.newSize },
				"",
				replay,
			);
			if (firstDecision.action !== "advance") throw new Error("UNKNOWN: browser skipped the first host reply");
			let rows = [...firstDecision.fresh];
			// Control: the first reply shows the result as the file holds it so far.
			expect(shownText(rows.find(row => row.id === "result"))).toBe(
				first.length ? "patched output" : "original output",
			);
			await fs.appendFile(fetchPage.sessionFile, lines(later));
			const secondReply = await fetchPage(firstReply.newSize);
			expect(secondReply.error).toBeUndefined();
			if (secondReply.text.length === 0) throw new Error("UNKNOWN: the second host reply read no bytes");
			const secondDecision = decideTranscriptPoll(
				{ kind: "rows", text: secondReply.text, newSize: secondReply.newSize },
				firstDecision.carry,
				replay,
			);
			if (secondDecision.action !== "advance") throw new Error("UNKNOWN: browser skipped the second host reply");
			rows = [...repaintPatchedRows(rows, secondDecision.changed), ...secondDecision.fresh];
			expect(secondDecision.fresh).toEqual([]);
			expect(rows.map(row => row.id)).toEqual(["result"]);
			expect(shownText(rows[0])).toBe(expected);
		});
	}
});
