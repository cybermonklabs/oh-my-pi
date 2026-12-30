import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { hasRestorableTurn, SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	defaultSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as subSessionsModule from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { readRestoreSubSessions } from "@oh-my-pi/pi-coding-agent/task/restore-transcripts";
import { TempDir } from "@oh-my-pi/pi-utils";

const timestamp = "2026-12-01T00:00:00.000Z";
const padding = "<test-padding>";
const line = (entry: object): string => `${JSON.stringify(entry)}\n`;
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (fields: object) => ({
	role: "assistant",
	content: [{ type: "text", text: "all done" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage,
	stopReason: "stop",
	timestamp: 1,
	...fields,
});
const marker = { type: "custom", customType: "fixture", timestamp };
const header = line({ type: "session", id: "header", version: 3, timestamp, cwd: "/work" });
const prefix =
	line({
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp,
		systemPrompt: ["prompt"],
		tools: ["read"],
		task: "work",
	}) +
	line({
		type: "message",
		id: "u",
		parentId: "init",
		timestamp,
		message: { role: "user", content: "work", timestamp: 1 },
	});
const padded = line({ ...marker, id: "p", parentId: "u", data: padding });
const answer = line({ type: "message", id: "a", parentId: "p", timestamp, message: assistant({}) });
const toolUse = line({
	type: "message",
	id: "a",
	parentId: "p",
	timestamp,
	message: assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
});
const exit = (kind: string): string =>
	line({
		...marker,
		id: "e",
		parentId: "a",
		customType: SESSION_EXIT_CUSTOM_TYPE,
		data: { kind, reason: kind === "normal" ? "dispose" : "SIGTERM", recordedAt: timestamp },
	});
const reset = line({ type: "reset_boundary", id: "r", parentId: "u", timestamp });
const torn = `{"unfinished":${padding}`;

/** Transcript bodies after the header, each ending one way a transcript can end. */
const shapes: Record<string, string> = {
	finished: prefix + padded + answer + exit("normal"),
	"torn-glued": prefix + torn + reset,
	"torn-padded": prefix + torn + "\n" + reset,
	"torn-before-finish": prefix + torn + "\n" + answer + exit("normal"),
	"torn-before-exit": prefix + padded + answer + torn + "\n" + exit("normal"),
	compaction:
		prefix +
		padded +
		line({
			type: "compaction",
			id: "c",
			parentId: "p",
			timestamp,
			firstKeptEntryId: "u",
			summary: "s",
			tokensBefore: 1,
		}),
	"branch-switch":
		prefix + padded + answer + exit("normal") + line({ ...marker, id: "f", parentId: "e", activeLeafId: "u" }),
	"dangling-leaf": prefix + line({ ...marker, id: "d", parentId: "u", activeLeafId: "missing", data: padding }),
	"reset-last": prefix + padded + answer + line({ type: "reset_boundary", id: "r", parentId: "a", timestamp }),
	"signal-exit": prefix + padded + toolUse + exit("signal"),
	"message-after-exit":
		prefix +
		padded +
		answer +
		exit("normal") +
		line({
			type: "message",
			id: "v",
			parentId: "e",
			timestamp,
			message: { role: "user", content: "more", timestamp: 2 },
		}),
	"patch-after-exit":
		prefix +
		padded +
		answer +
		exit("normal") +
		line({
			...marker,
			id: "q",
			parentId: "e",
			customType: "entry_patch",
			data: { patches: [{ entryId: "a", message: { content: [{ type: "text", text: "patched" }] } }] },
		}),
	"exit-only": prefix + padded + exit("normal"),
};

interface Fixture {
	/** Slash-joined key under the main session. */
	key: string;
	body: string;
	killed?: boolean;
	/** Replace the header with a record that is none. */
	badHeader?: boolean;
}

/** Each shape at sizes around each tail window, plus trees of parents and children. */
function fixtures(): Fixture[] {
	const all: Fixture[] = [];
	let seed = 0x5eed1e;
	for (const boundary of [3_072, 4_096, 16_384, 65_536, 200_000]) {
		for (const [shape, body] of Object.entries(shapes)) {
			seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
			const size = boundary + (seed % 9) - 4;
			const fill = Math.max(0, size - Buffer.byteLength(header + body) + padding.length);
			all.push({ key: `${shape}-${boundary}`, body: body.replace(padding, " ".repeat(fill)) });
		}
	}
	const big = (body: string): string => body.replace(padding, " ".repeat(200_000));
	const cut = prefix + padded.replace(padding, "");
	all.push(
		{ key: "bad-header-finished", body: big(shapes.finished!), badHeader: true },
		{ key: "bad-header-killed", body: big(shapes.finished!), badHeader: true, killed: true },
		{ key: "killed-cut", body: cut, killed: true },
		// A child that goes on needs its parent's record, whatever the parent's state.
		{ key: "finished-parent", body: big(shapes.finished!) },
		{ key: "finished-parent/Kid", body: cut },
		{ key: "killed-parent", body: big(shapes.finished!), killed: true },
		{ key: "killed-parent/Kid", body: cut },
		{ key: "grand", body: big(shapes.finished!) },
		{ key: "grand/Mid", body: cut },
		{ key: "grand/Mid/Leaf", body: cut },
		{ key: "done", body: big(shapes.finished!) },
		{ key: "done/Mid", body: big(shapes.finished!) },
		{ key: "done/Mid/Leaf", body: cut },
		{ key: "done/Other", body: big(shapes.finished!) },
	);
	return all;
}

async function writeFixtures(storage: SessionStorage, mainFile: string, isFile: boolean): Promise<void> {
	const write = async (file: string, text: string): Promise<void> => {
		if (isFile) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
		} else {
			await storage.writeText(file, text);
		}
	};
	await write(mainFile, header);
	for (const fixture of fixtures()) {
		const file = path.join(mainFile.slice(0, -6), `${fixture.key}.jsonl`);
		const first = fixture.badHeader ? line({ ...marker, id: "h", parentId: null }) : header;
		await write(file, first + fixture.body);
		if (fixture.killed) await write(getAgentTombstonePath(file), "");
	}
}

describe("readRestoreSubSessions", () => {
	let tempDir: TempDir | undefined;

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir?.removeSync();
		tempDir = undefined;
	});

	for (const kind of ["file", "key-indexed"] as const) {
		it(`keeps what the whole reader would give restore, and reads finished transcripts by their tail (${kind} storage)`, async () => {
			tempDir = TempDir.createSync("pi-restore-transcripts-");
			const storage = kind === "file" ? defaultSessionStorage() : new MemorySessionStorage();
			const mainFile = path.join(tempDir.path(), "sessions", "main.jsonl");
			await writeFixtures(storage, mainFile, kind === "file");

			const fullUnreadable: string[] = [];
			const full = await subSessionsModule.collectSubSessions(mainFile, {
				storage,
				onUnreadable: key => fullUnreadable.push(key),
			});
			const restorable = Object.keys(full).filter(
				key => !full[key]!.aborted && hasRestorableTurn(full[key]!.entries),
			);
			const expected = new Set(restorable);
			for (const key of restorable) {
				const parent = full[key]!.parent;
				if (parent !== null && Object.hasOwn(full, parent)) expected.add(parent);
			}

			const loaded: string[] = [];
			const load = subSessionsModule.loadSubSession;
			vi.spyOn(subSessionsModule, "loadSubSession").mockImplementation(async (found, ...rest) => {
				loaded.push(found.key);
				return load(found, ...rest);
			});
			const boundedUnreadable: string[] = [];
			const bounded = await readRestoreSubSessions(mainFile, storage, key => boundedUnreadable.push(key));

			expect(Object.keys(bounded)).toEqual(Object.keys(full).filter(key => expected.has(key)));
			for (const key of Object.keys(bounded)) expect(bounded[key], key).toEqual(full[key]!);
			expect(boundedUnreadable.sort()).toEqual(fullUnreadable.sort());
			// The fixture holds both outcomes at the largest size, and the spy sees whole loads.
			expect(restorable).toContain("torn-padded-200000");
			expect(restorable).not.toContain("finished-200000");
			expect(loaded).toContain("torn-padded-200000");
			for (const key of ["finished-200000", "branch-switch-200000", "reset-last-200000", "done", "done/Other"]) {
				expect(loaded, key).not.toContain(key);
			}
			expect(loaded.filter(key => key === "grand")).toEqual(["grand"]);
		});
	}
});
