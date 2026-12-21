/**
 * A copy of a session's subagent transcripts can run while a live session holds a destination path: a session that
 * moved off to a sibling copies its artifacts in the background while its advisor recorder opens the sibling's
 * `__advisor.jsonl`, and its own new subagents write under the sibling. On file storage the copy changes only the
 * file it made there: it makes the destination only where no file is, appends to it, sets its title and removes it
 * after a failure each under the path's publish lock, and only while the file there is the one its own last change
 * left. Another writer's file at the destination is never truncated, written, retitled or removed.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ExpectedFile,
	FileSessionStorage,
	LINE_STREAM_CHUNK,
	SessionWriteConflictError,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { copyTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { useAgentDir } from "../helpers/settings-test-state";
import { makeAssistantMessage } from "../session-manager/helpers";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

function line(entry: object): string {
	return `${JSON.stringify(entry)}\n`;
}

/** A child transcript as a session writes it: a title slot, its header, and `lines` user turns of `text`. */
function transcript(title: string, text: string, lines = 1): string {
	let body = serializeTitleSlot({ title, updatedAt: TIMESTAMP });
	body += line({ type: "session", version: 3, id: "child-source", timestamp: TIMESTAMP, cwd: "/w" });
	for (let index = 0; index < lines; index++) {
		body += line({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? null : `m${index - 1}`,
			timestamp: TIMESTAMP,
			message: { role: "user", content: text, timestamp: 1 },
		});
	}
	return body;
}

/** Another writer's file of `size` bytes whose title slot names `title`. */
function theirFile(title: string, size: number): string {
	const slot = serializeTitleSlot({ title, updatedAt: TIMESTAMP });
	return `${slot}${"t".repeat(size - Buffer.byteLength(slot) - 1)}\n`;
}

/** File storage that runs a test's step once at one point of a copy of `path`, as another writer acting there. */
class RacedStorage extends FileSessionStorage {
	/** After `exists` answered for the path, before the copy acts on the answer. */
	afterExists: { path: string; run: () => Promise<void> } | undefined;
	/** Once the copy's writer is open on the path. */
	afterOpen: { path: string; run: (writer: SessionStorageWriter) => SessionStorageWriter } | undefined;
	/** Before the copy sets the title of the path. */
	beforeTitle: { path: string; run: () => void } | undefined;

	override async exists(file: string): Promise<boolean> {
		const there = await super.exists(file);
		const hook = this.afterExists;
		if (hook?.path === file) {
			this.afterExists = undefined;
			await hook.run();
		}
		return there;
	}

	override openWriter(
		file: string,
		options?: {
			flags?: "a" | "w";
			onError?: (err: Error) => void;
			expected?: () => ExpectedFile | undefined;
			onAppended?: (next: ExpectedFile) => void;
		},
	): SessionStorageWriter {
		const writer = super.openWriter(file, options);
		const hook = this.afterOpen;
		if (hook?.path !== file) return writer;
		this.afterOpen = undefined;
		return hook.run(writer);
	}

	override async updateSessionTitle(
		file: string,
		update: SessionTitleUpdate,
		options?: SessionStorageWriteOptions,
	): Promise<void> {
		const hook = this.beforeTitle;
		if (hook?.path === file) {
			this.beforeTitle = undefined;
			hook.run();
		}
		await super.updateSessionTitle(file, update, options);
	}
}

describe("a transcript copy changes only the file it made at the destination", () => {
	let dir: string;
	let fromDir: string;
	let toDir: string;
	let from: string;
	let to: string;
	let storage: RacedStorage;
	let cleanup: AsyncDisposableStack;

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-transcript-tree-"));
		cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, path.join(dir, "agent"));
		fromDir = path.join(dir, "source");
		toDir = path.join(dir, "copy");
		from = path.join(fromDir, "Child.jsonl");
		to = path.join(toDir, "Child.jsonl");
		await fsp.mkdir(fromDir, { recursive: true });
		await fsp.mkdir(toDir, { recursive: true });
		storage = new RacedStorage();
	});

	afterEach(async () => {
		await cleanup.disposeAsync();
		await fsp.rm(dir, { recursive: true, force: true });
	});

	/** Put `content` at `to` as another writer does: staged beside it, then renamed over whatever is there. */
	function renameOver(content: string): void {
		const staged = path.join(toDir, "theirs.staged");
		fs.writeFileSync(staged, content);
		fs.renameSync(staged, to);
	}

	it("copies a transcript of several batches whole, with its title, to a destination that holds none", async () => {
		const body = transcript("Source title", "x".repeat(64 * 1024), Math.ceil((3 * LINE_STREAM_CHUNK) / (64 * 1024)));
		await Bun.write(from, body);

		const copied = await copyTranscriptTree(storage, fromDir, toDir);

		expect(copied).toEqual([{ from, to }]);
		expect(fs.readFileSync(to, "utf8")).toBe(body);
		expect(fs.readdirSync(toDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("leaves a live session's transcript that appeared at the destination after the copy found it free", async () => {
		await Bun.write(from, transcript("Source title", "from the source"));
		let live: SessionManager | undefined;
		storage.afterExists = {
			path: to,
			run: async () => {
				live = await SessionManager.open(to, undefined, new FileSessionStorage(), {
					initialCwd: dir,
					suppressBreadcrumb: true,
				});
				live.appendMessage({ role: "user", content: "the live session's turn", timestamp: 1 });
				live.appendMessage(makeAssistantMessage());
				await live.flush();
			},
		};

		const copied = await copyTranscriptTree(storage, fromDir, toDir);
		if (!live) throw new Error("the live session did not open");
		live.appendMessage({ role: "user", content: "a later turn", timestamp: 2 });
		await live.flush();
		await live.close();

		const left = fs.readFileSync(to, "utf8");
		expect({
			copied,
			id: JSON.parse(left.split("\n").find(text => text.includes('"type":"session"')) ?? "{}").id,
			source: left.includes("from the source"),
			turns: ["the live session's turn", "a later turn"].map(text => left.includes(text)),
		}).toEqual({ copied: [], id: live.getSessionId(), source: false, turns: [true, true] });
	});

	it("sets no title in a file another writer renamed over the finished copy", async () => {
		const body = transcript("Source title", "from the source");
		await Bun.write(from, body);
		const theirs = theirFile("Their title", Buffer.byteLength(body));
		storage.beforeTitle = { path: to, run: () => renameOver(theirs) };

		const copied = await copyTranscriptTree(storage, fromDir, toDir);

		expect({ copied, left: fs.readFileSync(to, "utf8") }).toEqual({ copied: [], left: theirs });
	});

	it("removes no file another writer renamed over the partial copy when the copy's append is refused", async () => {
		const body = transcript("Source title", "from the source");
		await Bun.write(from, body);
		const theirs = theirFile("Their title", Buffer.byteLength(body));
		storage.afterOpen = {
			path: to,
			run: writer => {
				renameOver(theirs);
				return writer;
			},
		};

		const copied = await copyTranscriptTree(storage, fromDir, toDir);

		expect({ copied, left: fs.existsSync(to) ? fs.readFileSync(to, "utf8") : undefined }).toEqual({
			copied: [],
			left: theirs,
		});
	});

	it("removes its own partial copy when an append fails, and leaves no staged file", async () => {
		await Bun.write(from, transcript("Source title", "from the source"));
		const failure = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
		storage.afterOpen = {
			path: to,
			run: writer => ({
				append: async () => {
					throw failure;
				},
				flush: () => writer.flush(),
				isOpen: () => writer.isOpen(),
				close: () => writer.close(),
				getError: () => writer.getError(),
			}),
		};

		const error = await copyTranscriptTree(storage, fromDir, toDir).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect({
			error,
			conflict: error instanceof SessionWriteConflictError,
			left: fs.existsSync(to),
			staged: fs.readdirSync(toDir).filter(name => name.endsWith(".tmp")),
		}).toEqual({ error: failure, conflict: false, left: false, staged: [] });
	});
});
