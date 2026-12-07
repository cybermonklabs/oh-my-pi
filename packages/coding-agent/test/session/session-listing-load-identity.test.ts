import { expect, it } from "bun:test";
import * as path from "node:path";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { listSessions, listSessionsForPicker } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { probeSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { configs, fixture, header, turn, X, Y } from "./sol8-fixture";

/** At least the size from which `SessionManager` streams a stored transcript instead of reading it whole. */
const STREAMED_BYTES = 8 * 1024 * 1024;

/** A short physical title line, not the 256-byte slot a store lays over the head for display. */
const SHORT_TITLE = JSON.stringify({ type: "title", v: 1, title: "s", updatedAt: "t0", pad: "" }) + "\n";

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

/** `body` stored as `name` in the default session directory of `/`, with a title the store keeps beside it. */
async function titledSession(scope: AsyncDisposableStack, kind: string, url: string, name: string, body: string) {
	const { storage } = await fixture(scope, kind, url);
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(storage);
	scope.defer(() => setDefaultSessionStorage(previous));
	const dir = SessionManager.getDefaultSessionDir("/", undefined, storage),
		file = path.join(dir, name);
	await storage.writeText(file, body);
	await storage.updateSessionTitle(file, { title: "explicit override", source: "user", updatedAt: "t1" });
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
			const actual = { kind, listed: listed?.id, picked: picked?.id, opened, loads };
			console.log("LOAD_IDENTITY_LONG", JSON.stringify(actual));
			expect(opened).toEqual({ id: X });
			expect(actual).toEqual({
				kind,
				listed: X,
				picked: X,
				opened: { id: X },
				loads: { [X]: "selected" },
			});
		},
		60_000,
	);
}

/**
 * The 256-byte title slot file storage keeps in the transcript itself once the session has the title
 * {@link titledSession} gives. The two titled file bodies below start with it: rewriting the head of a file that
 * does not start with such a slot would overwrite its header.
 */
const RETITLED_SLOT = serializeTitleSlot({ title: "explicit override", source: "user", updatedAt: "t1" });

/** `body` stored as `name` in the default session directory of `/` on file storage, the default storage meanwhile. */
async function fileSession(scope: AsyncDisposableStack, name: string, body: string) {
	const { storage } = await fixture(scope, "file", "file");
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(storage);
	scope.defer(() => setDefaultSessionStorage(previous));
	const dir = SessionManager.getDefaultSessionDir("/", undefined, storage),
		file = path.join(dir, name);
	await storage.writeText(file, body);
	return { storage, dir, file };
}

// If this regresses, the listing, the picker and ACP name a session under the header behind the byte-order mark (Y),
// which its open does not adopt: ACP's load of Y picks a file whose open fails.
it("a file listing leaves out a session whose header follows a byte-order mark after its title slot", async () => {
	await using scope = new AsyncDisposableStack();
	const body = RETITLED_SLOT + "\uFEFF" + header(Y, "/") + turn("marked header turn");
	const { storage, dir, file } = await fileSession(scope, "marked-header.jsonl", body);
	const listed = (await listSessions(dir, storage)).find(session => session.path === file);
	const picker = await listSessionsForPicker(dir, storage, new Set());
	const picked = (await picker.complete).find(session => session.path === file);
	const loads = await acpLoads([Y]);
	const opened = await openedAs(scope, file, dir, storage);
	const acp = new AcpAgent({} as AgentSideConnection, async () => {
		throw new Error("Unexpected session construction while listing");
	});
	const acpList = await acp.listSessions({ cwd: "/" });
	const acpAll = await acp.extMethod("_omp/sessions/listAll", {});
	expect(acpList.sessions.some(session => session.sessionId === Y)).toBe(false);
	expect(acpAll).toMatchObject({
		sessions: expect.not.arrayContaining([expect.objectContaining({ sessionId: Y })]),
	});
	expect(opened.id).toBeUndefined();
	expect({ listed: listed?.id, picked: picked?.id, loads }).toEqual({
		listed: undefined,
		picked: undefined,
		loads: { [Y]: expect.stringContaining("ACP session not found") },
	});
}, 60_000);

// If this regresses, the listing, the picker and ACP leave out a session whose pretty-printed header runs past the
// 4 KiB head they read, though its open adopts that header: ACP's load of Y finds nothing.
it("a file listing names a session whose pretty-printed header ends past the 4 KiB head, with its title", async () => {
	await using scope = new AsyncDisposableStack();
	const pretty = JSON.stringify(
		{ type: "session", version: 3, id: Y, cwd: "/", timestamp: "2026-12-06T00:00:00.000Z", pad: "p".repeat(5000) },
		null,
		1,
	);
	const body = RETITLED_SLOT + pretty + "\n" + turn("pretty header turn");
	const { storage, dir, file } = await fileSession(scope, "pretty-header.jsonl", body);
	const listed = (await listSessions(dir, storage)).find(session => session.path === file);
	const picker = await listSessionsForPicker(dir, storage, new Set());
	const picked = (await picker.complete).find(session => session.path === file);
	const loads = await acpLoads([Y]);
	const opened = await openedAs(scope, file, dir, storage);
	expect(opened).toEqual({ id: Y });
	expect({ listed: listed?.id, title: listed?.title, picked: picked?.id, opened, loads }).toEqual({
		listed: Y,
		title: "explicit override",
		picked: Y,
		opened: { id: Y },
		loads: { [Y]: "selected" },
	});
}, 60_000);

// If this regresses, the listing, the picker and ACP leave out a session whose file starts with a byte-order mark
// and a header longer than the 4 KiB head they read, though its load, which reads the file without the mark, adopts
// that header: ACP's load of X finds nothing.
it("a file listing names a session that starts with a byte-order mark and a header past the 4 KiB head", async () => {
	await using scope = new AsyncDisposableStack();
	const body = "\uFEFF" + header(X, "/", "p".repeat(5000)) + turn("marked long header turn");
	const { storage, dir, file } = await fileSession(scope, "marked-long-header.jsonl", body);
	const listed = (await listSessions(dir, storage)).find(session => session.path === file);
	const picker = await listSessionsForPicker(dir, storage, new Set());
	const picked = (await picker.complete).find(session => session.path === file);
	const loads = await acpLoads([X]);
	const loaded = (await probeSessionFile(file, storage)).header?.id;
	expect(loaded).toBe(X);
	expect({ listed: listed?.id, picked: picked?.id, loaded, loads }).toEqual({
		listed: X,
		picked: X,
		loaded: X,
		loads: { [X]: "selected" },
	});
}, 60_000);
