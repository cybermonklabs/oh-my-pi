/**
 * Two tool results of a transcript can share an entry id, and of those a record names the last in the file. The Agent
 * Hub viewer parses each window with that window's own records applied, so when the first result and a prune naming
 * it share a window, the viewer's replay takes the prune notice as that result's own output. Each row compares what
 * the viewer shows once the second result arrives in a later window with what a read of the whole transcript shows:
 * the first result as written and the second one pruned. The viewer reads the transcript again from its start for
 * that, from the file and from a collab host, and, for a host transcript longer than one reply, reads again once,
 * logs the id it leaves pruned, and shows it under the transcript until it next forgets what it read.
 */
import * as fs from "node:fs/promises";
import { describe, expect, it, vi } from "bun:test";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { AgentHubRemoteTranscript } from "@oh-my-pi/pi-tui/overlays/agent-hub";
import {
	type AgentTranscriptSource,
	type AgentTranscriptViewerDeps,
	type AgentTranscriptWindow,
	AgentTranscriptViewer,
} from "@oh-my-pi/pi-tui/overlays/agent-transcript-viewer";
import type { NativeChild } from "@oh-my-pi/pi-tui/native/node";
import { ensureTheme } from "@oh-my-pi/pi-tui/theme";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const NOTICE = "pruned result notice";
/** What the viewer shows under the transcript for the ids it leaves with the records' fields. */
const UNRESTORED = "Entries result show changes made to a later entry with the same id";
/** The describe context of a native frontend. */
const DESCRIBE_CX = { cols: 160, reduceMotion: false, dark: true, supports: () => false, feature: () => true };
const timestamp = "2025-01-01T00:00:00.000Z";

function call(id: string, parentId: string, toolCallId: string): FileEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: toolCallId, name: "reviewOutput", arguments: { path: toolCallId } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		},
	};
}

/** A tool result with the id `result`, which both results of the transcript have. */
function result(parentId: string, toolCallId: string, text: string): FileEntry {
	return {
		type: "message",
		id: "result",
		parentId,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "reviewOutput",
			isError: false,
			timestamp: 2,
			content: [{ type: "text", text }],
		},
	};
}

/** The transcript up to the prune of the first result, and what a later window brings: the second result. */
function transcript(cwd: string): { first: FileEntry[]; second: FileEntry[] } {
	return {
		first: [
			{
				type: "session",
				id: "01a1f900-0000-7000-8000-0000000000e8",
				version: CURRENT_SESSION_VERSION,
				cwd,
				timestamp,
			},
			{
				type: "message",
				id: "prompt",
				parentId: null,
				timestamp,
				// Longer than the viewer's anchor, so its tail read starts past byte 0.
				message: { role: "user", content: `visible prompt ${"padding ".repeat(700)}`, timestamp: 0 },
			},
			call("call-1", "prompt", "tool-use-1"),
			result("call-1", "tool-use-1", "first output"),
			{
				type: "custom",
				customType: "tool_result_prune",
				id: "prune",
				parentId: "result",
				timestamp,
				data: { results: [{ entryId: "result", notice: NOTICE, prunedAt: 3 }] },
			},
		],
		second: [call("call-2", "prune", "tool-use-2"), result("call-2", "tool-use-2", "second output")],
	};
}

const lines = (entries: readonly FileEntry[]) => entries.map(entry => `${JSON.stringify(entry)}\n`).join("");

function viewerDeps(registry: AgentRegistry, transcript: AgentTranscriptSource): AgentTranscriptViewerDeps {
	return {
		transcript,
		agentId: "Worker",
		registry,
		ui: { requestRender: () => {}, requestComponentRender: () => {}, terminal: { rows: 200 } } as never,
		cwd: "/tmp",
		expandKeys: ["x"],
		hubKeys: [],
		requestRender: () => {},
		onClose: () => {},
		onHubClose: () => {},
	};
}

function register(registry: AgentRegistry, sessionFile: string): void {
	registry.register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: "Main",
		session: null,
		sessionFile,
		status: "parked",
	});
}

function bodyOf(viewer: AgentTranscriptViewer): string {
	return viewer
		.render(160)
		.map(line => Bun.stripANSI(line))
		.join("\n");
}

/** The text of the node the viewer's native description keys `key`, if there is one. */
function describedText(viewer: AgentTranscriptViewer, key: string): string | undefined {
	const find = (child: NativeChild): string | undefined => {
		if (!("k" in child)) return undefined;
		if (child.key === key) return (child.p as { text?: string } | undefined)?.text;
		for (const inner of child.c ?? []) {
			const found = find(inner);
			if (found !== undefined) return found;
		}
		return undefined;
	};
	return find(viewer.describe(DESCRIBE_CX as Parameters<AgentTranscriptViewer["describe"]>[0]));
}

/** A viewer of `file` that records each read of its transcript source. */
function openFileViewer(
	cleanup: DisposableStack,
	registry: AgentRegistry,
	source: AgentTranscriptSource,
	file: string,
) {
	register(registry, file);
	const reads: { offset: number; result: Promise<string | AgentTranscriptWindow> }[] = [];
	const projected = source.readProjectedFrom;
	const viewer = new AgentTranscriptViewer(
		viewerDeps(registry, {
			...source,
			readFrom(path, offset) {
				const result = source.readFrom(path, offset);
				reads.push({ offset, result });
				return result;
			},
			...(projected && {
				readProjectedFrom(path: string, offset: number) {
					const result = projected.call(source, path, offset);
					reads.push({ offset, result });
					return result;
				},
			}),
		}),
	);
	cleanup.defer(() => viewer.dispose());
	viewer.handleInput("x");
	return {
		reads,
		body: () => bodyOf(viewer),
		async settle(from = 0) {
			// A read's continuation may start another read, which this also awaits.
			for (let i = from; i < reads.length; i++) await reads[i]!.result;
		},
	};
}

/** A viewer of a collab host that serves `content()` in replies that end at the next of `ends` past `fromByte`. */
function openHostViewer(
	cleanup: DisposableStack,
	registry: AgentRegistry,
	source: AgentTranscriptSource,
	content: () => string,
	ends: () => readonly number[],
) {
	register(registry, "/host/worker.jsonl");
	const fetches: { fromByte: number; result: Promise<AgentHubRemoteTranscript> }[] = [];
	const viewer = new AgentTranscriptViewer({
		...viewerDeps(registry, source),
		remote: {
			chat() {},
			kill() {},
			revive() {},
			readTranscript(_id, fromByte) {
				const text = content();
				const end = ends().find(at => at > fromByte) ?? text.length;
				const result = Promise.resolve({ text: text.slice(fromByte, end), newSize: end });
				fetches.push({ fromByte, result });
				return result;
			},
		},
	});
	cleanup.defer(() => viewer.dispose());
	viewer.handleInput("x");
	return {
		fetches,
		body: () => bodyOf(viewer),
		described: (key: string) => describedText(viewer, key),
		/** Let the viewer poll `polls` times, awaiting every reply. */
		async poll(polls: number) {
			for (let poll = 0; poll <= polls; poll++) {
				for (let i = 0; i < fetches.length; i++) await fetches[i]!.result;
				if (poll < polls) vi.advanceTimersByTime(300);
			}
		},
	};
}

async function hubSource(storage: FileSessionStorage, registry: AgentRegistry): Promise<AgentTranscriptSource> {
	await ensureTheme();
	const { transcript } = createAgentHubRuntime({ storage, registry });
	if (!transcript) throw new Error("UNKNOWN: Agent Hub transcript source missing");
	return transcript;
}

describe("Agent Hub viewer with two results that share an id", () => {
	it("control: one window shows the first result as written and the second pruned", async () => {
		using dir = TempDir.createSync("@omp-fork4b-r8-hub-one-");
		const storage = new FileSessionStorage();
		const file = dir.join("session.jsonl");
		const { first, second } = transcript(dir.path());
		await storage.writeText(file, lines([...first, ...second]));
		const registry = new AgentRegistry();
		const source = await hubSource(storage, registry);
		using cleanup = new DisposableStack();
		vi.useFakeTimers();
		cleanup.defer(() => vi.useRealTimers());
		const view = openFileViewer(cleanup, registry, source, file);
		await view.settle();
		expect(view.reads.map(read => read.offset)).toEqual([0]);
		expect(view.body()).toContain("first output");
		expect(view.body()).toContain(NOTICE);
		expect(view.body()).not.toContain("second output");
	});

	it("a later window from the file with the second result makes the viewer read again from the start", async () => {
		using dir = TempDir.createSync("@omp-fork4b-r8-hub-file-");
		const storage = new FileSessionStorage();
		const file = dir.join("session.jsonl");
		const { first, second } = transcript(dir.path());
		await storage.writeText(file, lines(first));
		const registry = new AgentRegistry();
		const source = await hubSource(storage, registry);
		using cleanup = new DisposableStack();
		vi.useFakeTimers();
		cleanup.defer(() => vi.useRealTimers());
		const view = openFileViewer(cleanup, registry, source, file);
		await view.settle();
		// Before the second result arrives, the first one is the one the prune names.
		expect(view.body()).toContain(NOTICE);
		expect(view.body()).not.toContain("first output");
		const firstReads = view.reads.length;
		await fs.appendFile(file, lines(second));
		vi.advanceTimersByTime(300);
		await view.settle(firstReads);
		if (view.reads.length === firstReads) throw new Error("UNKNOWN: the viewer did not read the grown file");
		// The tail read, then one read from the start.
		expect(view.reads.slice(firstReads).map(read => read.offset === 0)).toEqual([false, true]);
		expect(view.body()).toContain("first output");
		expect(view.body()).toContain(NOTICE);
		expect(view.body()).not.toContain("second output");
	});

	it("a later reply from a collab host with the second result makes the viewer read again from byte 0", async () => {
		using dir = TempDir.createSync("@omp-fork4b-r8-hub-host-");
		const { first, second } = transcript(dir.path());
		let content = lines(first);
		const registry = new AgentRegistry();
		const source = await hubSource(new FileSessionStorage(), registry);
		using cleanup = new DisposableStack();
		vi.useFakeTimers();
		cleanup.defer(() => vi.useRealTimers());
		const view = openHostViewer(
			cleanup,
			registry,
			source,
			() => content,
			() => [],
		);
		await view.poll(1);
		expect(view.body()).toContain(NOTICE);
		const firstLength = content.length;
		content += lines(second);
		await view.poll(2);
		expect(view.fetches.map(fetch => fetch.fromByte)).toEqual([0, firstLength, firstLength, 0, content.length]);
		expect(view.body()).toContain("first output");
		expect(view.body()).toContain(NOTICE);
		expect(view.body()).not.toContain("second output");
		expect(view.body()).not.toContain(UNRESTORED);
	});

	it("when reading again would come back to the same reply, the viewer reads again once and logs and shows the id", async () => {
		using dir = TempDir.createSync("@omp-fork4b-r8-hub-long-");
		const { first, second } = transcript(dir.path());
		// A host transcript longer than one reply: each reply ends where the first window ends, or at the end.
		const content = lines([...first, ...second]);
		const firstEnd = lines(first).length;
		const registry = new AgentRegistry();
		const source = await hubSource(new FileSessionStorage(), registry);
		using cleanup = new DisposableStack();
		vi.useFakeTimers();
		cleanup.defer(() => vi.useRealTimers());
		const warn = vi.spyOn(logger, "warn");
		cleanup.defer(() => warn.mockRestore());
		const view = openHostViewer(
			cleanup,
			registry,
			source,
			() => content,
			() => [firstEnd],
		);
		await view.poll(4);
		const asked = view.fetches.map(fetch => fetch.fromByte);
		expect(asked.slice(0, 5)).toEqual([0, firstEnd, 0, firstEnd, content.length]);
		expect(asked.slice(5).every(at => at === content.length)).toBe(true);
		const logged = warn.mock.calls.filter(([message]) => String(message).startsWith("transcript viewer: earlier"));
		expect(logged.map(([, context]) => (context as { ids?: unknown }).ids)).toEqual([["result"]]);
		expect(view.body()).toContain(UNRESTORED);
		expect(view.described("unrestored")).toContain(UNRESTORED);
	});

	it("the id shown as left with the records' fields goes once the host's transcript is replaced", async () => {
		using dir = TempDir.createSync("@omp-fork4b-r9-hub-clear-");
		const { first, second } = transcript(dir.path());
		let content = lines([...first, ...second]);
		const firstEnd = lines(first).length;
		const registry = new AgentRegistry();
		const source = await hubSource(new FileSessionStorage(), registry);
		using cleanup = new DisposableStack();
		vi.useFakeTimers();
		cleanup.defer(() => vi.useRealTimers());
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		cleanup.defer(() => warn.mockRestore());
		const view = openHostViewer(
			cleanup,
			registry,
			source,
			() => content,
			// Replies end where the first window ends while the transcript is the long one.
			() => (content.length > firstEnd ? [firstEnd] : []),
		);
		await view.poll(4);
		expect(view.body()).toContain(UNRESTORED);
		// A shorter transcript: the viewer drops what it rendered and reads the new one from byte 0.
		content = lines(first.slice(0, 2));
		await view.poll(2);
		expect(view.body()).toContain("visible prompt");
		expect(view.body()).not.toContain(UNRESTORED);
		expect(view.described("unrestored")).toBeUndefined();
	});
});
