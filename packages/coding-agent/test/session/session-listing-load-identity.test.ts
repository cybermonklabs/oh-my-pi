import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import {
	getRecentSessions,
	listAllSessions,
	listAllSessionsForPicker,
	listRecentSessions,
	listSessions,
	listSessionsForPicker,
	type SessionInfo,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { probeSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { recordSessionTitle } from "@oh-my-pi/pi-coding-agent/session/session-index";
import {
	defaultSessionStorage,
	MemorySessionStorage,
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
	const { storage, seedWith } = await fixture(scope, kind, url);
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(storage);
	scope.defer(() => setDefaultSessionStorage(previous));
	const dir = SessionManager.getDefaultSessionDir("/", undefined, storage),
		file = path.join(dir, name);
	// Stored as another process stored it: a store that claims sessions writes no id-less session it holds no claim on.
	await seedWith([file], async writer => {
		await writer.writeText(file, body);
		if (title) await writer.updateSessionTitle(file, title);
	});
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

const listingSlot = (title = "slot title") => serializeTitleSlot({ title, source: "user", updatedAt: "t0" });
const listingHeader = (extra: Record<string, unknown> = {}, pretty = false) =>
	JSON.stringify(
		{
			type: "session",
			version: 3,
			id: Y,
			cwd: "/",
			timestamp: "2026-12-06T00:00:00.000Z",
			title: "header title",
			...extra,
		},
		null,
		pretty ? 1 : undefined,
	) + "\n";

/** Assert the current identity and exact title at every listing surface, not merely the presence of a row. */
async function expectFileListings(
	scope: AsyncDisposableStack,
	body: string,
	expected: { id?: string; title?: string; openedTitle?: string },
): Promise<void> {
	const { storage, dir, file } = await fileSession(scope, "boundary.jsonl", body);
	const probe = (await probeSessionFile(file, storage)).header;
	expect(probe?.id).toBe(expected.id);
	const row = (sessions: SessionInfo[]) => {
		const session = sessions.find(candidate => candidate.path === file);
		return session ? { id: session.id, title: session.title } : undefined;
	};
	const wanted = expected.id ? { id: expected.id, title: expected.title } : undefined;
	const picker = await listSessionsForPicker(dir, storage, new Set());
	const pickerAll = await listAllSessionsForPicker(storage, new Set());
	const managerPicker = await SessionManager.listForPicker("/", dir, storage);
	const managerPickerAll = await SessionManager.listAllForPicker(storage);
	for (const listing of [picker, pickerAll, managerPicker, managerPickerAll]) {
		expect(row(listing.sessions)).toEqual(wanted);
		expect(row(await listing.complete)).toEqual(wanted);
	}
	for (const sessions of [
		await listSessions(dir, storage),
		await listAllSessions(storage),
		await SessionManager.list("/", dir, storage),
		await SessionManager.listAll(storage),
		await listRecentSessions({ sessionDir: dir, limit: 5 }),
	]) {
		expect(row(sessions)).toEqual(wanted);
	}
	const welcome = await getRecentSessions(dir, 5, storage);
	expect(welcome.map(session => ({ path: session.path, name: session.name }))).toEqual(
		expected.id ? [{ path: file, name: expected.title ?? "boundary prompt" }] : [],
	);
	const acp = new AcpAgent({} as AgentSideConnection, async () => {
		throw new Error("Unexpected session construction while listing");
	});
	const rpc = await acp.listSessions({ cwd: "/" });
	const rpcAll = await acp.extMethod("_omp/sessions/listAll", {});
	const rpcRows = (sessions: Array<{ sessionId: string; title?: string | null }>) =>
		sessions.map(session => ({ id: session.sessionId, title: session.title }));
	expect(rpcRows(rpc.sessions)).toEqual(wanted ? [wanted] : []);
	expect(rpcRows(rpcAll.sessions as Array<{ sessionId: string; title?: string | null }>)).toEqual(
		wanted ? [wanted] : [],
	);
	expect(await acpLoads([Y])).toEqual({
		[Y]: expected.id ? "selected" : expect.stringContaining("ACP session not found"),
	});
	if (expected.id) {
		const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
		try {
			expect(manager.getSessionId()).toBe(expected.id);
			expect(manager.getSessionName()).toBe(expected.openedTitle ?? expected.title);
			expect(manager.getSessionName()).toBe(probe?.title);
		} finally {
			await manager.close();
		}
	} else {
		await expect(SessionManager.open(file, dir, storage, { suppressBreadcrumb: true })).rejects.toThrow(
			"the session header is missing or malformed",
		);
	}
}

function withTranscriptSize(body: string, bytes: number): string {
	return body + " ".repeat(bytes - Buffer.byteLength(body));
}

const nestedListingHeader = () =>
	`{\n"nested":\n${listingHeader({ id: X, title: "nested title" }).trimEnd()},\n"pad":"${"p".repeat(5000)}",\n"type":"session","version":3,"id":"${Y}","cwd":"/","title":"outer title","timestamp":"2026-12-06T00:00:00.000Z"\n}\n`;

// Each pair changes only whether the actual loader streams it. Neither an inner object nor a field name is a header.
for (const [name, makeHeader] of [
	["pretty-cross-head", () => listingHeader({ pad: "p".repeat(5000) }, true)],
	["pretty-cross-nested", nestedListingHeader],
	["header-past-probe", () => listingHeader({ pad: "p".repeat(1024 * 1024 + 100) }, true)],
] as const) {
	for (const [mode, bytes] of [
		["whole", STREAMED_BYTES - 1],
		["streamed", STREAMED_BYTES + 2],
	] as const) {
		it(`${mode} ${name}: all listing consumers adopt the outer header and slot title`, async () => {
			await using scope = new AsyncDisposableStack();
			const body = withTranscriptSize(listingSlot() + makeHeader() + turn("boundary prompt"), bytes);
			await expectFileListings(scope, body, { id: Y, title: "slot title" });
		});
	}
}

// The exact seven inherited title failures, plus their ordinary, completed-head and clearing controls.
const adoptedTitleCases: Array<[string, () => string, string | undefined, string?]> = [
	["ordinary", () => listingSlot() + listingHeader(), "slot title"],
	["minified-cross-head", () => listingSlot() + listingHeader({ pad: "p".repeat(5000) }), "slot title"],
	["minified-cross-bom", () => "\uFEFF" + listingSlot() + listingHeader({ pad: "p".repeat(5000) }), "slot title"],
	[
		"minified-header-past-probe",
		() => listingSlot() + listingHeader({ pad: "p".repeat(1024 * 1024 + 100) }),
		"slot title",
	],
	[
		"minified-cross-no-slot",
		() =>
			JSON.stringify({
				type: "session",
				version: 3,
				id: Y,
				cwd: "/",
				pad: "p".repeat(5000),
				title: "late header title",
				timestamp: "2026-12-06T00:00:00.000Z",
			}) + "\n",
		"late header title",
	],
	[
		"streamed-bom-after-slot",
		() => withTranscriptSize(listingSlot() + "\uFEFF" + listingHeader(), STREAMED_BYTES + 1),
		"slot title",
	],
	[
		"streamed-bom-before-and-after-slot",
		() => withTranscriptSize("\uFEFF" + listingSlot() + "\uFEFF" + listingHeader(), STREAMED_BYTES + 1),
		"slot title",
	],
	["pretty-cross-no-slot", () => listingHeader({ pad: "p".repeat(5000) }, true), "header title"],
	["pretty-cross-empty-slot", () => listingSlot("") + listingHeader({ pad: "p".repeat(5000) }, true), undefined],
	[
		"pretty-cross-blank-slot",
		() => listingSlot("   ") + listingHeader({ pad: "p".repeat(5000) }, true),
		undefined,
		"   ",
	],
];
for (const bytes of [4094, 4095, 4096, 4097, 4098]) {
	adoptedTitleCases.push([
		`header-end-${bytes}`,
		() => {
			const empty = listingSlot() + listingHeader({ pad: "" });
			return listingSlot() + listingHeader({ pad: "p".repeat(bytes - Buffer.byteLength(empty)) });
		},
		"slot title",
	]);
}
for (const [name, makeHeader, title, openedTitle] of adoptedTitleCases) {
	it(`${name}: every listed title equals the title the real open adopts`, async () => {
		await using scope = new AsyncDisposableStack();
		const compaction =
			JSON.stringify({
				type: "compaction",
				id: "c1",
				parentId: "u1",
				timestamp: "2026-12-06T00:00:02.000Z",
				firstKeptEntryId: "u1",
				summary: "compacted",
				shortSummary: "not the session title",
				tokensBefore: 1,
			}) + "\n";
		await expectFileListings(scope, makeHeader() + turn("boundary prompt") + compaction, {
			id: Y,
			title,
			openedTitle,
		});
	});
}

for (const [name, makeBody] of [
	["truncated-header", () => listingHeader().slice(0, -20)],
	["malformed-header", () => listingHeader().replace('"cwd"', "cwd") + turn("boundary prompt")],
	["padless-title", () => '{"type":"title","v":1,"title":"bad slot","updatedAt":"t0"}\n' + listingHeader()],
	["double-bom-header", () => "\uFEFF\uFEFF" + listingHeader()],
	["bom-before-and-after-slot", () => "\uFEFF" + listingSlot() + "\uFEFF" + listingHeader()],
	["bom-before-header-whitespace", () => " \uFEFF" + listingHeader()],
	["damaged-before-slot", () => "{damaged}\n" + listingSlot() + listingHeader()],
] as const) {
	it(`${name}: a rejected load has no list, picker, recent or ACP identity`, async () => {
		await using scope = new AsyncDisposableStack();
		await expectFileListings(scope, makeBody(), {});
	});
}

for (const [name, makeBody, title] of [
	["leading-bom", () => "\uFEFF" + listingSlot() + listingHeader(), "slot title"],
	["damaged-first", () => "{damaged}\n" + listingHeader(), "header title"],
	["damaged-first-long-recovery", () => "{damaged}\n" + " ".repeat(5000) + listingHeader(), "header title"],
	[
		"pretty-crlf-cross",
		() => (listingSlot() + listingHeader({ pad: "p".repeat(5000) }, true)).replaceAll("\n", "\r\n"),
		"slot title",
	],
] as const) {
	it(`${name}: recovery controls retain the loaded identity and exact title`, async () => {
		await using scope = new AsyncDisposableStack();
		await expectFileListings(scope, makeBody() + turn("boundary prompt"), { id: Y, title });
	});
}

it("memory listings reject padless, invalid and truncated headers while valid padded slots stay ranked", async () => {
	const storage = new MemorySessionStorage();
	const dir = "/sessions/project";
	const valid = path.join(dir, "valid.jsonl");
	storage.writeTextSync(valid, listingSlot() + listingHeader() + turn("boundary prompt"));
	storage.writeTextSync(path.join(dir, "truncated.jsonl"), listingHeader().slice(0, -20));
	storage.writeTextSync(path.join(dir, "malformed.jsonl"), listingHeader().replace('"cwd"', "cwd"));
	storage.writeTextSync(
		path.join(dir, "padless.jsonl"),
		'{"type":"title","v":1,"title":"bad slot","updatedAt":"t0"}\n' + listingHeader(),
	);
	const sessions = await listSessions(dir, storage);
	expect(sessions.map(session => ({ path: session.path, id: session.id, title: session.title }))).toEqual([
		{ path: valid, id: Y, title: "slot title" },
	]);
	expect((await probeSessionFile(valid, storage)).header?.title).toBe("slot title");
	for (const file of ["truncated.jsonl", "malformed.jsonl", "padless.jsonl"]) {
		expect((await probeSessionFile(path.join(dir, file), storage)).header).toBeUndefined();
	}
});

for (const variant of ["rejected-header", "changed-title", "cleared-title", "pinned-empty"] as const) {
	it(`indexed ${variant}: initial and completed picker rows and welcome use validated bytes`, async () => {
		await using scope = new AsyncDisposableStack();
		const original = listingSlot("old title") + listingHeader() + turn("boundary prompt");
		const { storage, dir, file } = await fileSession(scope, `2026-12-06T00-00-00-000Z_${Y}.jsonl`, original);
		recordSessionTitle(Y, "old title");
		const currentTitle = variant === "changed-title" ? "new title" : "";
		const body =
			variant === "rejected-header"
				? listingSlot("new title") + "\uFEFF" + listingHeader() + turn("boundary prompt")
				: listingSlot(currentTitle) + listingHeader() + (variant === "pinned-empty" ? "" : turn("boundary prompt"));
		await storage.writeText(file, body);
		const pinned = variant === "pinned-empty" ? new Set([Y]) : new Set<string>();
		const expected =
			variant === "rejected-header" ? [] : [{ id: Y, title: variant === "changed-title" ? "new title" : undefined }];
		const view = (sessions: SessionInfo[]) => sessions.map(session => ({ id: session.id, title: session.title }));
		for (const picker of [
			await listSessionsForPicker(dir, storage, pinned),
			await listAllSessionsForPicker(storage, pinned),
		]) {
			expect(view(picker.sessions)).toEqual(expected);
			expect(view(await picker.complete)).toEqual(expected);
		}
		const welcome = await getRecentSessions(dir, 5, storage);
		expect(welcome.map(session => session.name)).toEqual(
			variant === "rejected-header" || variant === "pinned-empty"
				? []
				: [variant === "changed-title" ? "new title" : "boundary prompt"],
		);
		if (variant === "pinned-empty") {
			const unpinned = await listSessionsForPicker(dir, storage, new Set());
			expect(unpinned.sessions).toEqual([]);
			expect(await unpinned.complete).toEqual([]);
		}
	});
}

for (const surface of ["directory", "indexed-picker"] as const) {
	it(`cold ${surface} rows use one head/tail slice each, including leading BOMs`, async () => {
		await using scope = new AsyncDisposableStack();
		const { storage } = await fixture(scope, "file", "file");
		const dir = SessionManager.getDefaultSessionDir("/", undefined, storage);
		for (let index = 0; index < 80; index++) {
			const id = `${Y.slice(0, -2)}${String(index).padStart(2, "0")}`;
			const file = path.join(dir, `2026-12-06T00-00-00-000Z_${id}.jsonl`);
			const assistant = JSON.stringify({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop" },
			});
			const body =
				(index % 2 === 0 ? "\uFEFF" : "") +
				listingSlot() +
				listingHeader({ id }) +
				turn("boundary prompt") +
				assistant +
				"\n";
			await storage.writeText(file, body);
			recordSessionTitle(id, "stale indexed title");
		}
		const slices = spyOn(storage, "readTextSlices");
		const lines = spyOn(storage, "scanLines");
		const text = spyOn(storage, "readText");
		const chunks = spyOn(storage, "readChunks");
		scope.defer(() => {
			slices.mockRestore();
			lines.mockRestore();
			text.mockRestore();
			chunks.mockRestore();
		});
		if (surface === "directory") {
			expect((await listSessions(dir, storage)).map(session => session.title)).toEqual(Array(80).fill("slot title"));
		} else {
			const listing = await listSessionsForPicker(dir, storage, new Set());
			expect(listing.sessions.map(session => session.title)).toEqual(Array(80).fill("slot title"));
			expect((await listing.complete).map(session => session.title)).toEqual(Array(80).fill("slot title"));
		}
		expect(slices.mock.calls).toHaveLength(80);
		for (const call of slices.mock.calls) expect(call.slice(1, 3)).toEqual([4096, 32768]);
		expect(lines).not.toHaveBeenCalled();
		expect(text).not.toHaveBeenCalled();
		expect(chunks).not.toHaveBeenCalled();
	});
}

for (const [mode, bytes] of [
	["whole", STREAMED_BYTES - 1],
	["streamed", STREAMED_BYTES + 2],
] as const) {
	it(`${mode} complete non-header record: an ordinary turn cannot acquire a later header's identity`, async () => {
		await using scope = new AsyncDisposableStack();
		const body = listingSlot() + turn("boundary prompt") + listingHeader();
		await expectFileListings(scope, withTranscriptSize(body, bytes), {});
	});
}
