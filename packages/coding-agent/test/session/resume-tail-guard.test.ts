/**
 * `c-resume-guard`: after a resume that read a session from its newest compaction on, each feature that reads the
 * older entries reads them first and gives the result it gives after a resume that read the session whole; a full
 * rewrite, a tree, a branch copy and a replication snapshot without them fail with the fence's error and change
 * nothing; after a full rewrite that patched an entry before the cut, the next resume reads the session whole; a
 * collab host sends its guests no record copy of an entry it does not replicate; appends, a compaction and a close
 * after the partial resume write the entries, ids and order the same steps write after a full one; and a new entry
 * id never equals an older entry's. Ids and the clock are fixed, and each open starts from the same bytes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { selectRpcEntries } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-compat";
import type { SessionEntry, SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import type { ResumeHistoryObservation } from "./resume-tail-observer";
import {
	assistant,
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	type OpenedSession,
	openAgentSession,
	pathSince,
	REOPEN_IDS,
	shapeOf,
	user,
} from "./resume-tail-fixture";

/** A tree as ids, children in order. */
function treeShape(nodes: readonly SessionTreeNode[]): unknown[] {
	return nodes.map(node => [node.entry.id, node.label ?? null, treeShape(node.children)]);
}

interface Fixture {
	dir: string;
	file: string;
	bytes: Uint8Array<ArrayBuffer>;
	olderRequest: string;
}

async function fixture(dir: string): Promise<Fixture> {
	const undo = deterministic();
	const { file, olderRequest } = await generateEveryKindSession(dir);
	undo();
	return { dir, file, bytes: await Bun.file(file).bytes(), olderRequest };
}

/** Open the fixture's bytes by `storage` as a plain manager, ids and clock fixed; asserts the path it took. */
async function openManager(f: Fixture, storage: SessionStorage, expected: "partial" | "full"): Promise<SessionManager> {
	await Bun.write(f.file, f.bytes);
	const before = { ...SessionManager.transcriptLoads };
	const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
	expect(pathSince(before)).toBe(expected);
	return manager;
}

/** `feature` on an `AgentSession` over the fixture, once after a partial resume and once after a full one. */
async function onBothPaths<T>(f: Fixture, feature: (opened: OpenedSession) => Promise<T>): Promise<[T, T]> {
	const results: T[] = [];
	for (const [storage, expected] of [
		[new FileSessionStorage(), "partial"],
		[new FullReadStorage(), "full"],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const opened = await openAgentSession(f.file, f.dir, storage);
		try {
			expect(opened.path).toBe(expected);
			expect(opened.manager.isHistoryLoaded()).toBe(expected === "full");
			results.push(await feature(opened));
		} finally {
			await opened.close();
			undo();
		}
	}
	return [results[0]!, results[1]!];
}

/** The entries `manager` holds, bodies included, as the file would write them. */
function entriesJson(manager: SessionManager): string {
	return JSON.stringify(manager.getEntries());
}

describe("c-resume-guard: features after a partial resume", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("give the results of a full resume: tree, branch switch, rewind, fork, export, --restore, replication", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-guard-");
		const f = await fixture(dir.path());

		// A branch switch onto an entry before the cut (`/tree`, an RPC or extension navigation).
		const [navPartial, navFull] = await onBothPaths(f, async ({ session, manager }) => {
			const result = await session.navigateTree(f.olderRequest);
			return JSON.stringify({ result, leaf: manager.getLeafId(), messages: session.messages });
		});
		expect(navPartial).toBe(navFull);

		// The tree views and the RPC `get_tree` read the whole tree.
		const [treePartial, treeFull] = await onBothPaths(f, async ({ manager }) => {
			await manager.loadHistory();
			return JSON.stringify(treeShape(manager.getTree()));
		});
		expect(treePartial).toBe(treeFull);

		// Rewind to an older request (the user message selector): a new session with the path up to it.
		const [rewindPartial, rewindFull] = await onBothPaths(f, async ({ session, manager }) => {
			const result = await session.branch(f.olderRequest);
			return JSON.stringify({ result, entries: manager.getEntries(), leaf: manager.getLeafId() });
		});
		expect(rewindPartial).toBe(rewindFull);

		// Fork: a new session file with every entry.
		const [forkPartial, forkFull] = await onBothPaths(f, async ({ session, manager }) => {
			expect(await session.fork()).toBe(true);
			return entriesJson(manager);
		});
		expect(forkPartial).toBe(forkFull);

		// HTML export, which share uploads.
		const [htmlPartial, htmlFull] = await onBothPaths(f, async ({ session }) => {
			const out = path.join(f.dir, "export.html");
			await session.exportToHtml(out);
			return Bun.file(out).text();
		});
		expect(htmlPartial).toBe(htmlFull);

		// `--restore` reads the branch and the spawn records anywhere in the session.
		const [restorePartial, restoreFull] = await onBothPaths(f, async ({ session, manager }) => {
			const outcome = await restoreSession(session, { storage: manager.getStorage() });
			return JSON.stringify({ outcome, loaded: manager.isHistoryLoaded() });
		});
		expect(restorePartial).toBe(restoreFull);

		// Replication (a collab guest's join): the snapshot holds every entry.
		const [replicaPartial, replicaFull] = await onBothPaths(f, async ({ manager }) => {
			await manager.loadHistory();
			const snapshot = manager.snapshotForReplication();
			return JSON.stringify(snapshot.entries);
		});
		expect(replicaPartial).toBe(replicaFull);
	}, 300_000);

	it("give the RPC entry listings of a full resume", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-rpc-");
		const f = await fixture(dir.path());
		const preparedOutput = dir.join("rpc-prepared.jsonl");
		const preparer = await startRpc(f.file, f.dir, preparedOutput, true);
		await preparer.stop();
		const preparations = Bun.JSONL.parse(await Bun.file(preparedOutput).text()) as ResumeHistoryObservation[];
		const prepared = preparations.find(observation => observation.phase === "prepared");
		if (!prepared?.recordDigest)
			throw new Error("The actual RPC child must build a record under its own declarations");
		f.bytes = await Bun.file(f.file).bytes();
		const undo = deterministic(REOPEN_IDS);
		const full = await openManager(f, new FullReadStorage(), "full");
		const expected = {
			entries: shapeOf(selectRpcEntries(full.getEntries(), full.getLeafId()).entries),
			tree: treeShape(full.getTree()),
			// `get_branch_messages` lists every request the session holds, in file order, on any branch.
			branchRequests: full
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string"
						? [entry.message.content]
						: [],
				),
		};
		await full.close();
		undo();
		await Bun.write(f.file, f.bytes);

		const output = dir.join("rpc-observed.jsonl");
		const rpc = await startRpc(f.file, f.dir, output);
		try {
			const observations = Bun.JSONL.parse(await Bun.file(output).text()) as ResumeHistoryObservation[];
			const startup = observations.filter(observation => observation.phase === "session_start");
			expect(startup).toHaveLength(1);
			expect(startup[0]).toMatchObject({
				loaded: false,
				loads: { partial: 1, full: 0, history: 0 },
				fences: 0,
				recordDigest: prepared.recordDigest,
			});
			// startRpc awaited this local command after every startup hook, without issuing a model request.
			expect(observations.at(-1)).toMatchObject({
				phase: "status",
				loaded: false,
				loads: { partial: 1, full: 0, history: 0 },
				fences: 0,
				recordDigest: prepared.recordDigest,
			});
			const listed = await rpc.getEntries();
			const { tree } = await rpc.getTree();
			const branch = await rpc.getBranchMessages();
			expect(shapeOf(listed.entries).slice(0, expected.entries.length)).toEqual(expected.entries);
			const fileIds = new Set(listed.entries.slice(0, expected.entries.length).map(entry => entry.id));
			expect(treeShape(within(tree, fileIds))).toEqual(expected.tree);
			expect(branch.map(message => message.text).slice(0, expected.branchRequests.length)).toEqual(
				expected.branchRequests,
			);
			await rpc.prompt("/resume-reader-status");
			const after = (Bun.JSONL.parse(await Bun.file(output).text()) as ResumeHistoryObservation[]).at(-1)!;
			expect(after).toMatchObject({
				phase: "status",
				loaded: true,
				loads: { partial: 1, full: 0, history: 1 },
				fences: 0,
			});
		} finally {
			await rpc.stop();
		}
	}, 120_000);

	it("refuse a full rewrite, a tree, a branch copy and a replication snapshot without the older entries, writing nothing", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-refuse-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		const fenceHits = SessionManager.historyFenceHits.total;
		// An on-demand load that does nothing: every full rewrite then meets the guard.
		vi.spyOn(manager, "loadHistory").mockResolvedValue(undefined);
		await expect(manager.rewriteEntries()).rejects.toBeInstanceOf(SessionHistoryNotLoadedError);
		expect(() => manager.getTree()).toThrow(SessionHistoryNotLoadedError);
		expect(() => manager.snapshotForReplication()).toThrow(SessionHistoryNotLoadedError);
		expect(() => manager.createBranchedSession(manager.getLeafId()!)).toThrow(SessionHistoryNotLoadedError);
		expect(SessionManager.historyFenceHits.total - fenceHits).toBe(4);
		expect(await Bun.file(f.file).bytes()).toEqual(f.bytes);
		vi.restoreAllMocks();
		await manager.close();
		expect(await Bun.file(f.file).bytes()).toEqual(f.bytes);
	}, 60_000);

	it("rewrite the file as a full resume rewrites it", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-rewrite-");
		const f = await fixture(dir.path());
		const written: Uint8Array[] = [];
		for (const [storage, expected] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			const undo = deterministic(REOPEN_IDS);
			const manager = await openManager(f, storage, expected);
			await manager.rewriteEntries();
			await manager.close();
			undo();
			written.push(await Bun.file(f.file).bytes());
		}
		expect(Buffer.from(written[0]!).equals(Buffer.from(written[1]!))).toBe(true);
	}, 60_000);

	it("append turns, compact and close as after a full resume: a full open reads the same entries, ids and order", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-append-");
		const f = await fixture(dir.path());
		const written: string[] = [];
		const recorded: boolean[] = [];
		for (const [storage, expected] of [
			[new FileSessionStorage(), "partial"],
			[new FullReadStorage(), "full"],
		] as const) {
			const manager = await openManager(f, storage, expected);
			// Ids count from the first append: the two loads draw differently from the generator before it.
			const undo = deterministic(REOPEN_IDS);
			manager.appendMessage(user("after the resume"));
			const kept = manager.appendMessage(assistant("answer after the resume", "anthropic"));
			manager.appendMessage(user("one more"));
			const compactionId = manager.appendCompaction("summary three", undefined, kept, 1000);
			manager.appendMessage(user("after the new compaction"));
			await manager.close();
			const reread = await openManager(
				{ ...f, bytes: await Bun.file(f.file).bytes() },
				new FullReadStorage(),
				"full",
			);
			// The entries, ids and order, the new compaction's resume record aside.
			const entries = reread.getEntries().map(entry => {
				if (entry.id !== compactionId || entry.type !== "compaction") return entry;
				recorded.push(entry.resume !== undefined);
				const { resume: _resume, ...rest } = entry;
				return rest;
			});
			written.push(JSON.stringify(entries));
			await reread.close();
			undo();
		}
		expect(written[0]).toBe(written[1]);
		// The next compaction composes the prior states with the intervening entries on both paths.
		expect(recorded).toEqual([true, true]);
		const reopened = await SessionManager.open(f.file, f.dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		expect(reopened.isHistoryLoaded()).toBe(false);
		await reopened.close();
	}, 120_000);

	it("mints another id when the generator first gives an older entry's id", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-ids-");
		const f = await fixture(dir.path());
		const manager = await openManager(f, new FileSessionStorage(), "partial");
		// The id set may hold the older request's id: its entry is fenced until the older entries are read.
		expect(() => manager.getEntry(f.olderRequest)).toThrow(SessionHistoryNotLoadedError);
		const fresh = "0000aaaa";
		const uuids = [`00000000-0000-4000-8000-0000${f.olderRequest}`, `00000000-0000-4000-8000-0000${fresh}`];
		vi.spyOn(crypto, "randomUUID").mockImplementation(
			() => uuids.shift() as `${string}-${string}-${string}-${string}-${string}`,
		);
		const id = manager.appendMessage(user("a new request"));
		expect(id).not.toBe(f.olderRequest);
		expect(id).toBe(fresh);
		vi.restoreAllMocks();
		await manager.close();
	}, 60_000);

	it("reads the session whole after a full rewrite that patched an entry before the cut, and gives the patched content", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-patched-");
		const f = await fixture(dir.path());
		const whole = await openManager(f, new FullReadStorage(), "full");
		// The first round's note, an extension's message on the path before the cut, which the records carry.
		const note = whole
			.getEntries()
			.find(
				entry =>
					entry.type === "custom_message" &&
					entry.customType === "test.resume-tail.note" &&
					entry.content === "note 1",
			);
		if (!note) throw new Error("Expected the first round's note");
		await whole.patchEntries([{ entryId: note.id, entry: { content: "note 1, patched" } }]);
		// A full rewrite writes the patch into the entry's line and leaves out the record of each compaction after it,
		// which describes the entry as it was.
		await whole.rewriteEntries();
		await whole.close();
		const rewritten = { ...f, bytes: await Bun.file(f.file).bytes() };
		const contentOf = (manager: SessionManager) => {
			const entry = manager.getEntries().find(candidate => candidate.id === note.id);
			return entry?.type === "custom_message" ? entry.content : undefined;
		};

		const reopened = await openManager(rewritten, new FileSessionStorage(), "full");
		const reopenedContent = contentOf(reopened);
		await reopened.close();
		const full = await openManager(rewritten, new FullReadStorage(), "full");
		const fullContent = contentOf(full);
		await full.close();

		expect(fullContent).toBe("note 1, patched");
		expect(reopenedContent).toBe(fullContent);
	}, 120_000);

	it("sends a collab guest no record copy of an entry the host does not replicate, as after a full resume", async () => {
		using dir = TempDir.createSync("@omp-resume-tail-collab-");
		const f = await fixture(dir.path());
		const welcomes: string[] = [];
		installInMemoryRelay();
		try {
			for (const [storage, expected] of [
				[new FileSessionStorage(), "partial"],
				[new FullReadStorage(), "full"],
			] as const) {
				const manager = await openManager(f, storage, expected);
				const host = new CollabHost(hostContext(manager));
				await host.start("ws://localhost:8788");
				try {
					welcomes.push(JSON.stringify(await joinedSnapshot(host.link)));
					expect(manager.isHistoryLoaded()).toBe(true);
				} finally {
					await host.stop("test done");
					await manager.close();
				}
			}
		} finally {
			uninstallInMemoryRelay();
		}
		expect(welcomes[0]).toBe(welcomes[1]);
		// The host sends no extension state and no credential pin, and no compaction's record, which copies them.
		for (const unsent of ['"resume":', "test.resume-tail.ext-state", "openai-pin", "anthropic-pin"]) {
			expect(welcomes[0]).not.toContain(unsent);
		}
		expect(welcomes[0]).toContain("the last answer");
	}, 120_000);
});

/** The interactive-mode context a collab host over `manager` reads; the TUI and the agent are stubbed. */
function hostContext(manager: SessionManager): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: manager,
		session: {
			isStreaming: false,
			isSessionTransitioning: false,
			queuedMessageCount: 0,
			sessionName: "resumed",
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

/** The entries of the welcome snapshot a guest that joins `link` receives, in order. */
async function joinedSnapshot(link: string): Promise<SessionEntry[]> {
	const parsed = parseCollabLink(link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	try {
		const entries: SessionEntry[] = [];
		const done = Promise.withResolvers<void>();
		socket.onFrame = (frame: CollabFrame) => {
			if (frame.t === "error") done.reject(new Error(frame.message));
			if (frame.t !== "snapshot-chunk") return;
			entries.push(...frame.entries);
			if (frame.final) done.resolve();
		};
		socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name: "guest", writeToken });
		socket.connect();
		await done.promise;
		return entries;
	} finally {
		socket.close();
	}
}

/**
 * An RPC-mode CLI resuming `file` in a process of its own, with no store or home of this process, through the RPC
 * client (which negotiates the protocol that carries responses past one frame).
 */
async function startRpc(file: string, dir: string, observations: string, prepare = false): Promise<RpcClient> {
	const home = path.join(dir, "rpc-home");
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "..", "..", "src", "cli.ts")],
		cwd: dir,
		env: {
			HOME: home,
			PI_CODING_AGENT_DIR: path.join(home, "agent"),
			XDG_CONFIG_HOME: path.join(home, "config"),
			XDG_DATA_HOME: path.join(home, "data"),
			XDG_CACHE_HOME: path.join(home, "cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			OMP_TEST_RESUME_OBSERVATIONS: observations,
			OMP_TEST_RESUME_PREPARE_RECORD: prepare ? "1" : "0",
		},
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		args: [
			"--session",
			file,
			"--no-extensions",
			"--no-skills",
			"--no-tools",
			"--extension",
			path.join(import.meta.dir, "resume-tail-observer.ts"),
		],
	});
	try {
		await client.start();
		await client.prompt("/resume-reader-status");
		return client;
	} catch (error) {
		await client.stop();
		throw error;
	}
}

/** `nodes` with only the entries `keep` names: the entries the file held, without those a process added since. */
function within(nodes: readonly SessionTreeNode[], keep: ReadonlySet<string>): SessionTreeNode[] {
	return nodes
		.filter(node => keep.has(node.entry.id))
		.map(node => ({ ...node, children: within(node.children, keep) }));
}
