import { describe, expect, it, vi } from "bun:test";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentMessagesResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type FileEntry,
	type SessionHeader,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type AgentTranscriptEntry,
	type AgentTranscriptSource,
	AgentTranscriptViewer,
	type AgentTranscriptWindow,
} from "@oh-my-pi/pi-tui/overlays/agent-transcript-viewer";
import { ensureTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type EntryPatch, entryAcceptsPatch, setPatchedFields } from "@oh-my-pi/pi-utils/entry-patches";
import { fakeRpcAgent } from "../helpers/fake-rpc-agent";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const TIMESTAMP = "2026-11-02T00:00:00.000Z";
const SESSION_ID = "01a1f100-0000-7000-8000-000000000b80";
const OTHER_SESSION_ID = "01a1f100-0000-7000-8000-000000000b81";
const HELD_ID = "4b710001";
const SAFE_ID = "4b710002";
const PADDING_ID = "4b710003";
const CONFLICT_RECORD_ID = "4b710004";
const SECOND_ID = "4b710005";
const SECOND_PATCH_ID = "4b710006";
const THIRD_ID = "4b710007";
const THIRD_PATCH_ID = "4b710008";
const RESOLUTION_ID = "4b710009";
const CONFLICT_ID = "reader-window-conflict";
const HELD = "ORIGINALDISPUTEDTEXT";
const SAFE = "FIRSTWINDOWPUBLIC";
const OTHER = "OTHERJOURNALPUBLIC";
const SECOND = "SECONDWINDOWPUBLIC";
const THIRD = "THIRDWINDOWPUBLIC";
const SECOND_HELD_PATCH = "DISPUTEDPATCHINSECONDWINDOW";
const THIRD_HELD_PATCH = "DISPUTEDPATCHINTHIRDWINDOW";
const SAFE_PATCHED = "FIRSTPUBLICREVISED";
const SECOND_PATCHED = "SECONDPUBLICREVISED";
const SECOND_PATCHED_AGAIN = "SECONDREVISEDONLATERPOLL";
const THIRD_PATCHED = "THIRDPUBLICREVISED";
const RESOLVED = "ACCEPTEDRESOLUTIONTEXT";

const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
type Backend = (typeof BACKENDS)[number];

function header(id: string, cwd: string): SessionHeader {
	return { type: "session", id, cwd, timestamp: TIMESTAMP, version: CURRENT_SESSION_VERSION };
}

function userFields(content: string): Omit<SessionMessageEntry, "id" | "parentId"> {
	return { type: "message", timestamp: TIMESTAMP, message: { role: "user", content, timestamp: 1 } };
}

function user(id: string, parentId: string | null, content: string): SessionMessageEntry {
	return { ...userFields(content), id, parentId };
}

function custom(id: string, parentId: string, customType: string, data: unknown): CustomEntry {
	return { type: "custom", customType, id, parentId, timestamp: TIMESTAMP, data };
}

function messagePatch(entryId: string, content: string): EntryPatch {
	return { entryId, message: { content } };
}

function jsonl(entries: readonly FileEntry[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

interface Journals {
	storage: SessionStorage;
	file: string;
	other: string;
	firstEnd: number;
	appendConflict(): Promise<number>;
	appendPatch(): Promise<number>;
	appendResolution(): Promise<number>;
}

async function withJournals(backend: Backend, run: (journals: Journals) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("@omp-fork4b-reader-windows-");
	await using db = backend.adapter === "file" ? undefined : await openLeaseDb(backend.adapter, backend.url ?? "");
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const writer = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const file = dir.join("sessions", `2026-11-02T00-00-00-000Z_${SESSION_ID}.jsonl`);
	const other = dir.join("sessions", `2026-11-02T00-00-00-000Z_${OTHER_SESSION_ID}.jsonl`);

	async function checkStored(at: string, expected: string): Promise<number> {
		await writer.drain();
		const raw = db ? (await db.row(at))?.content : await Bun.file(at).text();
		if (!raw) throw new Error(`UNKNOWN: no journal bytes for ${at} on ${backend.adapter}`);
		expect(raw).toBe(expected);
		await storage.refresh?.({ paths: [at] });
		return Buffer.byteLength(expected, "utf8");
	}

	const otherBody = jsonl([header(OTHER_SESSION_ID, dir.path()), user(HELD_ID, null, OTHER)]);
	await writer.writeText(other, otherBody);
	await checkStored(other, otherBody);
	let body = jsonl([
		header(SESSION_ID, dir.path()),
		user(HELD_ID, null, HELD),
		user(SAFE_ID, HELD_ID, SAFE),
		// The viewer keeps a 4096-character anchor. Keep the first entries before it without rendering padding.
		custom(PADDING_ID, SAFE_ID, "padding", "x".repeat(4600)),
	]);
	await writer.writeText(file, body);
	const firstEnd = await checkStored(file, body);

	async function append(entries: readonly FileEntry[]): Promise<number> {
		const tail = jsonl(entries);
		const appendWriter = writer.openWriter(file, { flags: "a" });
		try {
			await appendWriter.append(tail);
		} finally {
			await appendWriter.close();
		}
		body += tail;
		return checkStored(file, body);
	}

	await run({
		storage,
		file,
		other,
		firstEnd,
		appendConflict: () =>
			append([
				custom(CONFLICT_RECORD_ID, PADDING_ID, "fork_conflict", {
					conflictId: CONFLICT_ID,
					entryId: HELD_ID,
					journal: { path: other, sessionId: OTHER_SESSION_ID },
					linePosition: 1,
				}),
				user(SECOND_ID, CONFLICT_RECORD_ID, SECOND),
				custom(SECOND_PATCH_ID, SECOND_ID, "entry_patch", {
					patches: [
						messagePatch(HELD_ID, SECOND_HELD_PATCH),
						messagePatch(SAFE_ID, SAFE_PATCHED),
						messagePatch(SECOND_ID, SECOND_PATCHED),
					],
				}),
			]),
		appendPatch: () =>
			append([
				user(THIRD_ID, SECOND_PATCH_ID, THIRD),
				custom(THIRD_PATCH_ID, THIRD_ID, "entry_patch", {
					patches: [
						messagePatch(HELD_ID, THIRD_HELD_PATCH),
						messagePatch(SECOND_ID, SECOND_PATCHED_AGAIN),
						messagePatch(THIRD_ID, THIRD_PATCHED),
					],
				}),
			]),
		appendResolution: () =>
			append([
				custom(RESOLUTION_ID, THIRD_PATCH_ID, "fork_conflict_resolved", {
					conflictId: CONFLICT_ID,
					entryId: HELD_ID,
					choice: "replace",
					fields: userFields(RESOLVED),
				}),
			]),
	});
}

function entryAt(entries: readonly object[], id: string): object | undefined {
	return entries.find(entry => "id" in entry && entry.id === id);
}

function expectMessage(entries: readonly object[], id: string, content: string): void {
	expect(entryAt(entries, id)).toMatchObject({ type: "message", message: { role: "user", content } });
}

function expectPatchRecord(entries: readonly object[], id: string, earlier: EntryPatch, current: EntryPatch): void {
	expect(entryAt(entries, id)).toMatchObject({
		type: "custom",
		customType: "entry_patch",
		data: { patches: [{ entryId: HELD_ID, withheld: expect.stringContaining("/withheld") }, earlier, current] },
	});
}

function expectWithheld(read: { entries: readonly object[]; messages: readonly object[] }): void {
	const placeholder = entryAt(read.entries, HELD_ID);
	expect(placeholder).toMatchObject({ type: "custom_message", customType: "withheld_entry" });
	expect(placeholder && Reflect.get(placeholder, "content")).toContain("/withheld");
	expect(JSON.stringify(read.messages)).toContain("/withheld");
	expect(JSON.stringify(read)).not.toContain(HELD);
	expect(JSON.stringify(read)).not.toContain(SECOND_HELD_PATCH);
}

function rpcTransport(storage: SessionStorage) {
	const agent = fakeRpcAgent();
	return {
		requests: agent.requests,
		proc: {
			...agent.proc,
			stdin: {
				write(data: string | Uint8Array) {
					const written = agent.proc.stdin.write(data);
					const request = agent.requests.at(-1);
					if (request?.type === "get_subagent_messages" && typeof request.sessionFile === "string") {
						const fromByte = typeof request.fromByte === "number" ? request.fromByte : 0;
						void readRpcSubagentTranscript(request.sessionFile, fromByte, storage).then(
							response => agent.reply(request, response),
							(error: unknown) =>
								agent.emit({
									type: "response",
									id: request.id,
									command: request.type,
									success: false,
									error: String(error),
								}),
						);
					}
					return written;
				},
			},
		},
	};
}

const readRpcWindow: (
	file: string,
	offset: number,
	storage: SessionStorage,
	previousRevision?: string,
) => Promise<RpcSubagentMessagesResult> = readRpcSubagentTranscript;

function openViewer(
	cleanup: DisposableStack,
	registry: AgentRegistry,
	transcript: AgentTranscriptSource,
	agentId: string,
	file: string,
) {
	registry.register({
		id: agentId,
		displayName: agentId,
		kind: "sub",
		parentId: "Main",
		session: null,
		sessionFile: file,
		status: "parked",
	});
	const reads: { offset: number; result: Promise<string | AgentTranscriptWindow> }[] = [];
	const projected = transcript.readProjectedFrom;
	const viewer = new AgentTranscriptViewer({
		transcript: {
			...transcript,
			readFrom(path, offset) {
				const result = transcript.readFrom(path, offset);
				reads.push({ offset, result });
				return result;
			},
			...(projected && {
				readProjectedFrom(path: string, offset: number) {
					const result = projected.call(transcript, path, offset);
					reads.push({ offset, result });
					return result;
				},
			}),
		},
		agentId,
		registry,
		ui: { requestRender: () => {}, requestComponentRender: () => {}, terminal: { rows: 100 } } as never,
		cwd: "/tmp",
		expandKeys: [],
		hubKeys: [],
		requestRender: () => {},
		onClose: () => {},
		onHubClose: () => {},
	});
	cleanup.defer(() => viewer.dispose());
	return {
		reads,
		body: () =>
			viewer
				.render(120)
				.map(line => Bun.stripANSI(line))
				.join("\n"),
		async settle(from = 0) {
			// The viewer subscribed first. Its continuation may start a reread, which we also await.
			for (let i = from; i < reads.length; i++) await reads[i]!.result;
		},
	};
}

function parseTail(
	window: string | AgentTranscriptWindow,
	transcript: AgentTranscriptSource,
	skipBytes: number,
): AgentTranscriptEntry[] {
	if (typeof window !== "string") return window.entriesFrom(skipBytes);
	return transcript.parseEntries(Buffer.from(window, "utf8").subarray(skipBytes).toString("utf8"));
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`withheld transcript windows on ${backend.adapter} storage`, () => {
		it("RPC subagent server marks the cursor page for reread and projects mixed patch records", async () => {
			await withJournals(backend, async ({ storage, file, other, firstEnd, appendConflict, appendPatch }) => {
				const first = await readRpcSubagentTranscript(file, 0, storage);
				expect(first.nextByte).toBe(firstEnd);
				expectMessage(first.entries, HELD_ID, HELD);
				expectMessage(first.entries, SAFE_ID, SAFE);
				expect(JSON.stringify(first.messages)).toContain(HELD);

				const secondEnd = await appendConflict();
				const second = await readRpcSubagentTranscript(file, first.nextByte, storage);
				expect(second).toMatchObject({ fromByte: firstEnd, nextByte: secondEnd });
				expect(entryAt(second.entries, HELD_ID)).toBeUndefined();
				expect(entryAt(second.entries, CONFLICT_RECORD_ID)).toMatchObject({ customType: "fork_conflict" });
				expect(JSON.stringify(second)).not.toContain(SECOND_HELD_PATCH);
				expectPatchRecord(
					second.entries,
					SECOND_PATCH_ID,
					messagePatch(SAFE_ID, SAFE_PATCHED),
					messagePatch(SECOND_ID, SECOND_PATCHED),
				);
				expectMessage(second.entries, SECOND_ID, SECOND_PATCHED);
				expect(typeof Reflect.get(second, "projectionRevision")).toBe("string");
				expect(Reflect.get(second, "projectionRevision")).not.toBe(Reflect.get(first, "projectionRevision"));

				const previousRevision: unknown = Reflect.get(first, "projectionRevision");
				if (typeof previousRevision !== "string") {
					throw new Error("UNKNOWN: the server did not report a projection revision");
				}
				const reread = await readRpcWindow(file, first.nextByte, storage, previousRevision);
				expect(reread).toMatchObject({ reset: true, fromByte: 0, nextByte: secondEnd });
				expectWithheld(reread);
				expectMessage(reread.entries, SAFE_ID, SAFE_PATCHED);
				expectMessage((await readRpcSubagentTranscript(other, 0, storage)).entries, HELD_ID, OTHER);

				const thirdEnd = await appendPatch();
				const third = await readRpcSubagentTranscript(file, second.nextByte, storage);
				expect(third).toMatchObject({ fromByte: secondEnd, nextByte: thirdEnd, reset: false });
				expect(entryAt(third.entries, CONFLICT_RECORD_ID)).toBeUndefined();
				expect(JSON.stringify(third)).not.toContain(THIRD_HELD_PATCH);
				expectPatchRecord(
					third.entries,
					THIRD_PATCH_ID,
					messagePatch(SECOND_ID, SECOND_PATCHED_AGAIN),
					messagePatch(THIRD_ID, THIRD_PATCHED),
				);
				expectMessage(third.entries, THIRD_ID, THIRD_PATCHED);
				expect(Reflect.get(third, "projectionRevision")).toBe(Reflect.get(second, "projectionRevision"));

				const misaligned = await readRpcSubagentTranscript(file, firstEnd - 1, storage);
				expect(misaligned).toMatchObject({ reset: true, fromByte: 0, nextByte: thirdEnd });
				expectWithheld(misaligned);
				expect(JSON.stringify(misaligned)).not.toContain(THIRD_HELD_PATCH);
				expectMessage(misaligned.entries, SECOND_ID, SECOND_PATCHED_AGAIN);
			});
		});

		it("RPC client rereads a conflicted journal and returns later safe patches to the caller", async () => {
			await withJournals(backend, async journals => {
				const { storage, file, other, firstEnd, appendConflict, appendPatch, appendResolution } = journals;
				const transport = rpcTransport(storage);
				using client = new RpcClient({ spawn: () => transport.proc });
				await client.start();
				const read = (sessionFile: string, fromByte = 0) => client.getSubagentMessages({ sessionFile, fromByte });
				const offsets = () =>
					transport.requests.filter(request => request.sessionFile === file).map(request => request.fromByte);
				const first = await read(file);
				expect(first.nextByte).toBe(firstEnd);
				expectMessage(first.entries, HELD_ID, HELD);
				expect(JSON.stringify(first.messages)).toContain(HELD);

				const secondEnd = await appendConflict();
				const second = await read(file, first.nextByte);
				expect(second).toMatchObject({ reset: true, fromByte: 0, nextByte: secondEnd, entryPatches: [] });
				expect(offsets()).toEqual([0, firstEnd, 0]);
				expectWithheld(second);
				expectMessage(second.entries, SAFE_ID, SAFE_PATCHED);
				expectMessage(second.entries, SECOND_ID, SECOND_PATCHED);
				expect(entryAt(second.entries, SECOND_PATCH_ID)).toBeUndefined();
				expectMessage((await read(other)).entries, HELD_ID, OTHER);

				const thirdEnd = await appendPatch();
				const third = await read(file, second.nextByte);
				expect(third).toMatchObject({ reset: false, fromByte: secondEnd, nextByte: thirdEnd });
				expect(offsets()).toEqual([0, firstEnd, 0, secondEnd]);
				expect(entryAt(third.entries, THIRD_ID)).toMatchObject({ parentId: SECOND_ID });
				expectMessage(third.entries, THIRD_ID, THIRD_PATCHED);
				expect(third.entryPatches).toEqual([messagePatch(SECOND_ID, SECOND_PATCHED_AGAIN)]);
				for (const patch of third.entryPatches) {
					const target = entryAt(second.entries, patch.entryId);
					if (target && entryAcceptsPatch(target, patch)) setPatchedFields(target, patch);
				}
				expectMessage(second.entries, SECOND_ID, SECOND_PATCHED_AGAIN);
				expectWithheld(second);
				expect(JSON.stringify(third)).not.toContain(THIRD_HELD_PATCH);

				expectMessage((await read(other)).entries, HELD_ID, OTHER);
				const resolvedEnd = await appendResolution();
				const resolved = await read(file, third.nextByte);
				expect(resolved).toMatchObject({ reset: true, fromByte: 0, nextByte: resolvedEnd });
				expect(offsets()).toEqual([0, firstEnd, 0, secondEnd, thirdEnd, 0]);
				expectMessage(resolved.entries, HELD_ID, RESOLVED);
				expectMessage(resolved.entries, SECOND_ID, SECOND_PATCHED_AGAIN);
				expectMessage(resolved.entries, THIRD_ID, THIRD_PATCHED);
			});
		});

		it("Agent Hub replaces rendered text after a conflicting append and applies later safe patches", async () => {
			await ensureTheme();
			await withJournals(backend, async journals => {
				const { storage, file, other, firstEnd, appendConflict, appendPatch, appendResolution } = journals;
				const registry = new AgentRegistry();
				const { transcript } = createAgentHubRuntime({ storage, registry });
				if (!transcript) throw new Error("UNKNOWN: the Agent Hub transcript source is unavailable");
				using cleanup = new DisposableStack();
				vi.useFakeTimers();
				cleanup.defer(() => vi.useRealTimers());
				const view = openViewer(cleanup, registry, transcript, "Worker", file);
				await view.settle();
				expect(view.reads.map(read => read.offset)).toEqual([0]);
				expect(view.body()).toContain(HELD);
				expect(view.body()).toContain(SAFE);

				const secondEnd = await appendConflict();
				const secondStart = view.reads.length;
				vi.advanceTimersByTime(250);
				await view.settle(secondStart);
				const [secondTail, secondRead] = view.reads.slice(secondStart);
				if (!secondTail) throw new Error("UNKNOWN: Agent Hub did not read the appended conflict window");
				expect(secondTail.offset).toBeGreaterThan(0);
				expect(secondTail.offset).toBeLessThan(firstEnd);
				expect(view.body()).not.toContain(SECOND_HELD_PATCH);
				expect(view.body()).not.toContain(HELD);
				expect(secondRead?.offset).toBe(0);
				expect(view.body()).toContain("/withheld");
				expect(view.body()).toContain(SAFE_PATCHED);
				expect(view.body()).toContain(SECOND_PATCHED);
				const secondEntries = parseTail(await secondTail.result, transcript, firstEnd - secondTail.offset);
				expectPatchRecord(
					secondEntries,
					SECOND_PATCH_ID,
					messagePatch(SAFE_ID, SAFE_PATCHED),
					messagePatch(SECOND_ID, SECOND_PATCHED),
				);
				expectMessage(secondEntries, SECOND_ID, SECOND_PATCHED);

				const otherView = openViewer(cleanup, registry, transcript, "Other Worker", other);
				await otherView.settle();
				expect(otherView.body()).toContain(OTHER);
				expect(otherView.body()).not.toContain("/withheld");

				await appendPatch();
				const thirdStart = view.reads.length;
				vi.advanceTimersByTime(250);
				await view.settle(thirdStart);
				const [thirdTail] = view.reads.slice(thirdStart);
				if (!thirdTail) throw new Error("UNKNOWN: Agent Hub did not read the third transcript window");
				expect(view.reads).toHaveLength(thirdStart + 1);
				expect(thirdTail.offset).toBeGreaterThan(0);
				expect(thirdTail.offset).toBeLessThan(secondEnd);
				const thirdEntries = parseTail(await thirdTail.result, transcript, secondEnd - thirdTail.offset);
				expectPatchRecord(
					thirdEntries,
					THIRD_PATCH_ID,
					messagePatch(SECOND_ID, SECOND_PATCHED_AGAIN),
					messagePatch(THIRD_ID, THIRD_PATCHED),
				);
				expectMessage(thirdEntries, THIRD_ID, THIRD_PATCHED);
				expect(view.body()).not.toContain(THIRD_HELD_PATCH);
				expect(view.body()).toContain("/withheld");
				expect(view.body()).toContain(SAFE_PATCHED);
				expect(view.body()).not.toContain(SECOND_PATCHED);
				expect(view.body()).toContain(SECOND_PATCHED_AGAIN);
				expect(view.body()).toContain(THIRD_PATCHED);
				expect(otherView.body()).toContain(OTHER);

				await appendResolution();
				const resolutionStart = view.reads.length;
				vi.advanceTimersByTime(250);
				await view.settle(resolutionStart);
				expect(view.reads.slice(resolutionStart).map(read => read.offset)).toEqual([expect.any(Number), 0]);
				expect(view.reads[resolutionStart]!.offset).toBeGreaterThan(0);
				expect(view.body()).toContain(RESOLVED);
				expect(view.body()).toContain(SECOND_PATCHED_AGAIN);
				expect(view.body()).toContain(THIRD_PATCHED);
				expect(view.body()).not.toContain("/withheld");
				expect(otherView.body()).toContain(OTHER);
			});
		});
	});
}
