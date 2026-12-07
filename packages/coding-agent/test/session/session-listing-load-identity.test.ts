import { expect, it } from "bun:test";
import * as path from "node:path";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import {
	getRecentSessions,
	listAllSessions,
	listRecentSessions,
	listSessions,
	listSessionsForPicker,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot, type SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { configs, fixture, header, turn, X, Y } from "./sol8-fixture";

/** At least the size from which `SessionManager` streams a stored transcript instead of reading it whole. */
const STREAMED_BYTES = 8 * 1024 * 1024;

/** A short physical title line, not the 256-byte slot a store lays over the head for display. */
const SHORT_TITLE = JSON.stringify({ type: "title", v: 1, title: "s", updatedAt: "t0", pad: "" }) + "\n";

/** The title {@link titledSession} sets beside the stored bytes unless told otherwise. */
const OVERRIDE: SessionTitleUpdate = { title: "explicit override", source: "user", updatedAt: "t1" };

/**
 * A transcript of {@link STREAMED_BYTES} whose stored bytes start with a byte-order mark, the short title line and
 * header X, all within the 256 bytes after the mark, then header Y. The title the store keeps beside the bytes
 * lays its slot over the head for display, which covers X and shows Y; the streamed load peels the title line,
 * its decoder dropping the mark, and adopts X.
 */
function streamedBoundary(): string {
	const lead = SHORT_TITLE + header(X, "/");
	const prefix = lead + " ".repeat(255 - Buffer.byteLength(lead)) + "\n";
	const body = "\uFEFF" + prefix + header(Y, "/") + turn("edge turn");
	return body + " ".repeat(STREAMED_BYTES - Buffer.byteLength(body)) + "\n";
}

/**
 * A transcript whose stored bytes start with the short title line and a message record within the first 256
 * bytes, then header Y: its load adopts no header, while the title slot laid over the head for display shows Y.
 */
function headerless(): string {
	const lead = SHORT_TITLE + turn("first record");
	return lead + " ".repeat(255 - Buffer.byteLength(lead)) + "\n" + header(Y, "/") + turn("edge turn");
}

/**
 * A transcript whose header X ends within its first 256 stored bytes, after `lead`, and whose first turn runs past
 * them: the slot a title kept beside the bytes lays over the head covers the whole header, so the display shows none.
 */
function coveredHeader(lead: string): string {
	const head = lead + header(X, "/");
	if (Buffer.byteLength(head) >= 256) throw new Error("the header must end within the title slot");
	return head + turn(`first turn ${"z".repeat(256)}`);
}

/**
 * `body` stored as `name` in the default session directory of `/`, with `title` set beside it; with `title` null, the
 * store keeps beside it the title it reads from the bytes themselves, if any.
 */
async function titledSession(
	scope: AsyncDisposableStack,
	kind: string,
	url: string,
	name: string,
	body: string,
	title: SessionTitleUpdate | null = OVERRIDE,
) {
	const { storage } = await fixture(scope, kind, url);
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(storage);
	scope.defer(() => setDefaultSessionStorage(previous));
	const dir = SessionManager.getDefaultSessionDir("/", undefined, storage),
		file = path.join(dir, name);
	await storage.writeText(file, body);
	if (title) await storage.updateSessionTitle(file, title);
	await storage.drain();
	return { storage, dir, file };
}

/** What ACP's `session/load` of each of `ids` answers, stopped once it picked a source, before it makes a session. */
async function acpLoads(ids: readonly string[]): Promise<Record<string, string>> {
	const marker = new Error("LOOKUP_REACHED_FACTORY");
	const acp = new AcpAgent({} as AgentSideConnection, async () => {
		throw marker;
	});
	const loads: Record<string, string> = {};
	for (const id of ids) {
		try {
			await acp.loadSession({ sessionId: id, cwd: "/", mcpServers: [] });
			loads[id] = "unexpected success";
		} catch (e) {
			loads[id] = e === marker ? "selected" : String(e);
		}
	}
	return loads;
}

/**
 * What ACP answers for the session `id`: whether `session/list` of `/` lists it, and what its `session/load`,
 * `session/resume` and `session/fork` answer, each stopped once it picked a source, before it makes a session.
 */
async function acpReach(id: string) {
	const marker = new Error("LOOKUP_REACHED_FACTORY");
	const acp = new AcpAgent({} as AgentSideConnection, async () => {
		throw marker;
	});
	const answer = (call: Promise<unknown>) =>
		call.then(
			() => "unexpected success",
			(e: unknown) => (e === marker ? "selected" : String(e)),
		);
	const request = { sessionId: id, cwd: "/", mcpServers: [] };
	return {
		listed: (await acp.listSessions({ cwd: "/" })).sessions.some(session => session.sessionId === id),
		load: await answer(acp.loadSession(request)),
		resume: await answer(acp.resumeSession(request)),
		fork: await answer(acp.unstable_forkSession(request)),
	};
}

/** The id `SessionManager.open` opens `file` as, or the error it opens none with. */
async function openedAs(
	scope: AsyncDisposableStack,
	file: string,
	dir: string,
	storage: SessionStorage,
): Promise<{ id?: string; error?: string }> {
	try {
		const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
		scope.defer(() => manager.close());
		return { id: manager.getSessionId() };
	} catch (error) {
		return { error: String(error) };
	}
}

for (const [kind, url] of configs) {
	if (kind === "file") continue;
	// If this regresses, the picker and ACP list the session under the id its title slot shows (Y): ACP's load of
	// Y opens a session whose id is X, ACP's load of X finds nothing, and the picker's claim of the row claims Y.
	it.skipIf(!url)(
		`a listing on ${kind} names a streamed session by the header its load adopts`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { storage, dir, file } = await titledSession(scope, kind, url!, "edge.jsonl", streamedBoundary());
			const listed = (await listSessions(dir, storage)).find(session => session.path === file);
			const picker = await listSessionsForPicker(dir, storage, new Set());
			const picked = (await picker.complete).find(session => session.path === file);
			const loads = await acpLoads([X, Y]);
			const opened = await openedAs(scope, file, dir, storage);
			const actual = { kind, listed: listed?.id, title: listed?.title, picked: picked?.id, opened, loads };
			console.log("LOAD_IDENTITY", JSON.stringify(actual));
			expect(opened).toEqual({ id: X });
			expect(actual).toEqual({
				kind,
				listed: X,
				title: "explicit override",
				picked: X,
				opened: { id: X },
				loads: { [X]: "selected", [Y]: expect.stringContaining("ACP session not found") },
			});
		},
		120_000,
	);
	// If this regresses, the picker and ACP list a session no open can adopt under the header its title slot shows:
	// ACP's load of Y picks a file whose open fails.
	it.skipIf(!url)(
		`a listing on ${kind} leaves out a session whose load adopts no header, whatever its title slot shows`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { storage, dir, file } = await titledSession(scope, kind, url!, "headerless.jsonl", headerless());
			const listed = (await listSessions(dir, storage)).find(session => session.path === file);
			const loads = await acpLoads([Y]);
			const opened = await openedAs(scope, file, dir, storage);
			const actual = { kind, listed: listed?.id, opened, loads };
			console.log("LOAD_IDENTITY_NONE", JSON.stringify(actual));
			expect(opened.id).toBeUndefined();
			expect(actual).toEqual({
				kind,
				listed: undefined,
				opened,
				loads: { [Y]: expect.stringContaining("ACP session not found") },
			});
		},
		60_000,
	);
	// If this regresses, the listing and the picker leave out a session whose header line runs past the 1 MiB stored
	// head they read, though its title slot shows that header and its open adopts it: ACP's load of X finds nothing.
	// The 4 KiB display head cuts that header line too: if the title regresses, the listing names the session by no
	// title, though its title slot names one and its open takes it.
	it.skipIf(!url)(
		`a listing on ${kind} names a session whose header runs past 1 MiB by the header its load adopts`,
		async () => {
			await using scope = new AsyncDisposableStack();
			// A title slot, header X padded past 1 MiB, then a turn, below the size from which a load streams: the
			// open reads it whole and adopts X, while no stored head of up to 1 MiB holds the end of X.
			const body =
				serializeTitleSlot({ title: "ordinary", updatedAt: "t0" }) +
				header(X, "/", "p".repeat(1024 * 1024)) +
				turn("long header turn");
			const { storage, dir, file } = await titledSession(scope, kind, url!, "long-header.jsonl", body);
			const listed = (await listSessions(dir, storage)).find(session => session.path === file);
			const picker = await listSessionsForPicker(dir, storage, new Set());
			const picked = (await picker.complete).find(session => session.path === file);
			const loads = await acpLoads([X]);
			const opened = await openedAs(scope, file, dir, storage);
			const actual = { kind, listed: listed?.id, title: listed?.title, picked: picked?.id, opened, loads };
			console.log("LOAD_IDENTITY_LONG", JSON.stringify(actual));
			expect(opened).toEqual({ id: X });
			expect(actual).toEqual({
				kind,
				listed: X,
				title: "explicit override",
				picked: X,
				opened: { id: X },
				loads: { [X]: "selected" },
			});
		},
		60_000,
	);
	for (const { shape, body, title, shown } of [
		// Renaming a session that starts with its header keeps a title beside the bytes, whose slot covers the header.
		{ shape: "a renamed header-first session", body: coveredHeader(""), title: OVERRIDE, shown: "explicit override" },
		// A short title line as written gives the store a title it keeps beside the bytes, with no rename.
		{ shape: "a short title line as written", body: coveredHeader(SHORT_TITLE), title: null, shown: "s" },
	]) {
		// If this regresses, a session whose header the title slot covers is listed nowhere, though it opens as X and
		// `--resume X` finds it: the listings, the picker, recent sessions and their titles leave it out, ACP's
		// `session/list` omits it, and ACP's load, resume and fork of X answer that no session X exists.
		it.skipIf(!url)(
			`a listing on ${kind} names ${shape}, whose header its title slot covers, by the header its load adopts`,
			async () => {
				await using scope = new AsyncDisposableStack();
				const { storage, dir, file } = await titledSession(scope, kind, url!, "covered.jsonl", body, title);
				const listed = (await listSessions(dir, storage)).find(session => session.path === file);
				const all = (await listAllSessions(storage)).find(session => session.path === file);
				const picker = await listSessionsForPicker(dir, storage, new Set());
				const picked = (await picker.complete).find(session => session.path === file);
				const recents = await listRecentSessions({ sessionDir: dir, limit: 5 });
				const recent = recents.find(session => session.path === file);
				const named = (await getRecentSessions(dir, 5, storage)).find(session => session.path === file)?.name;
				const acp = await acpReach(X);
				const opened = await openedAs(scope, file, dir, storage);
				const actual = {
					kind,
					shape,
					listed: listed?.id,
					title: listed?.title,
					all: all?.id,
					picked: picked?.id,
					recent: recent?.id,
					named,
					acp,
					opened,
				};
				console.log("LOAD_IDENTITY_COVERED", JSON.stringify(actual));
				expect(opened).toEqual({ id: X });
				expect(actual).toEqual({
					kind,
					shape,
					listed: X,
					title: shown,
					all: X,
					picked: X,
					recent: X,
					named: shown,
					acp: { listed: true, load: "selected", resume: "selected", fork: "selected" },
					opened: { id: X },
				});
			},
			60_000,
		);
	}
}
