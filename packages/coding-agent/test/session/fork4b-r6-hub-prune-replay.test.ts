/**
 * Agent Hub tool cards keep journal order (design 6, section 13): the manager, the read-only transcript and the Agent
 * Hub transcript viewer show the effective tool result after the journal's `entry_patch` and `tool_result_prune`
 * records in file order: a later prune wins over an earlier patch of the same tool result, a later patch wins over an
 * earlier prune, and a journal with only a prune shows its notice. The same holds when the tool result and the records
 * arrive in different windows of the transcript (the viewer's tail read after the file grew).
 */
import * as fs from "node:fs/promises";
import { describe, expect, it, vi } from "bun:test";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	AgentTranscriptViewer,
	type AgentTranscriptSource,
	type AgentTranscriptWindow,
} from "@oh-my-pi/pi-tui/overlays/agent-transcript-viewer";
import { ensureTheme } from "@oh-my-pi/pi-tui/theme";
import {
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const PATCH = "patched tool output the later prune blanks";
const PRUNED = "later prune notice";
const LATER_PATCH = "tool output a patch after the prune sets";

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
		expandKeys: ["x"],
		hubKeys: [],
		requestRender: () => {},
		onClose: () => {},
		onHubClose: () => {},
	});
	cleanup.defer(() => viewer.dispose());
	viewer.handleInput("x");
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

type Order = "prune only" | "patch then prune" | "prune then patch" | "patch only";
const ORDERS: Order[] = ["prune only", "patch then prune", "prune then patch", "patch only"];

function expectedFor(order: Order): string {
	return order === "patch only" ? PATCH : order === "prune then patch" ? LATER_PATCH : PRUNED;
}

/** The transcript up to the tool result, and the records of `order` after it, each as file entries. */
/** `pad` makes the first window longer than the viewer's anchor, so its tail read starts past the file's start. */
function journal(cwd: string, order: Order, pad = ""): { head: FileEntry[]; records: FileEntry[] } {
	const date = new Date();
	const at = date.getTime();
	const timestamp = date.toISOString();
	const result: SessionMessageEntry = {
		type: "message",
		id: "result",
		parentId: "call",
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: "tool-use",
			toolName: "reviewOutput",
			isError: false,
			timestamp: at + 1,
			content: [{ type: "text", text: "original tool result" }],
		},
	};
	const head: FileEntry[] = [
		{ type: "session", id: "01a1f900-0000-7000-8000-0000000000d1", version: CURRENT_SESSION_VERSION, cwd, timestamp },
		{
			type: "message",
			id: "prompt",
			parentId: null,
			timestamp,
			message: { role: "user", content: `visible prompt${pad}`, timestamp: at },
		},
		{
			type: "message",
			id: "call",
			parentId: "prompt",
			timestamp,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "tool-use", name: "reviewOutput", arguments: { path: "fixture" } }],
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
				timestamp: at,
			},
		},
		result,
	];
	const records: FileEntry[] = [];
	const last = () => (records.at(-1) ?? head.at(-1)!).id;
	const patch = (id: string, text: string) =>
		records.push({
			type: "custom",
			customType: "entry_patch",
			id,
			parentId: last(),
			timestamp,
			data: { patches: [{ entryId: result.id, message: { content: [{ type: "text", text }] } }] },
		});
	if (order === "patch then prune" || order === "patch only") patch("older-edit", PATCH);
	if (order !== "patch only") {
		records.push({
			type: "custom",
			customType: "tool_result_prune",
			id: "prune",
			parentId: last(),
			timestamp,
			data: { results: [{ entryId: result.id, notice: PRUNED, prunedAt: at + 2 }] },
		});
	}
	if (order === "prune then patch") patch("later-edit", LATER_PATCH);
	return { head, records };
}

function lines(entries: readonly FileEntry[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

describe("Agent Hub tool cards after journal replay", () => {
	for (const order of ORDERS) {
		it(`renders the effective tool result from one window (${order})`, async () => {
			using dir = TempDir.createSync("@omp-fork4b-r6-prune-order-");
			const storage = new FileSessionStorage();
			const file = dir.join("session.jsonl");
			const { head, records } = journal(dir.path(), order);
			await storage.writeText(file, lines([...head, ...records]));
			const expected = expectedFor(order);
			const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			try {
				const saved = manager.getEntry("result");
				expect(saved?.type).toBe("message");
				const display = await loadSessionMessagesReadOnly(file, storage);
				const toolResult = display.find(message => message.role === "toolResult");
				expect(toolResult?.role).toBe("toolResult");
				expect(JSON.stringify(saved)).toContain(expected);
				expect(JSON.stringify(toolResult)).toContain(expected);
				await ensureTheme();
				const registry = new AgentRegistry();
				const { transcript } = createAgentHubRuntime({ storage, registry });
				if (!transcript) throw new Error("UNKNOWN: Agent Hub transcript source missing");
				using cleanup = new DisposableStack();
				vi.useFakeTimers();
				cleanup.defer(() => vi.useRealTimers());
				const rendered = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
				cleanup.defer(() => rendered.mockRestore());
				const view = openViewer(cleanup, registry, transcript, "Worker", file);
				await view.settle();
				expect(view.reads.map(read => read.offset)).toEqual([0]);
				expect(view.body()).toContain("visible prompt");
				const toolValues = rendered.mock.calls.flatMap(([result]) => result?.content ?? []);
				if (toolValues.length === 0) throw new Error("UNKNOWN: the display path supplied no tool output");
				expect(toolValues).toEqual([{ type: "text", text: expected }]);
				expect(view.body()).toContain(expected);
			} finally {
				await manager.close();
			}
		});
	}

	// The prune lands in a later window than the tool result: the viewer holds the result from its first read and
	// applies the records of its tail read to it, in file order.
	for (const order of ["prune only", "patch then prune", "prune then patch"] as Order[]) {
		it(`renders the effective tool result when the prune arrives in a later window (${order})`, async () => {
			using dir = TempDir.createSync("@omp-fork4b-r6-prune-pages-");
			const storage = new FileSessionStorage();
			const file = dir.join("session.jsonl");
			const { head, records } = journal(dir.path(), order, ` ${"padding ".repeat(700)}`);
			// The first window holds an earlier patch with the result; the prune and anything after it come later.
			const split = order === "patch then prune" ? 1 : 0;
			await storage.writeText(file, lines([...head, ...records.slice(0, split)]));
			const expected = expectedFor(order);
			await ensureTheme();
			const registry = new AgentRegistry();
			const { transcript } = createAgentHubRuntime({ storage, registry });
			if (!transcript) throw new Error("UNKNOWN: Agent Hub transcript source missing");
			using cleanup = new DisposableStack();
			vi.useFakeTimers();
			cleanup.defer(() => vi.useRealTimers());
			const rendered = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
			cleanup.defer(() => rendered.mockRestore());
			const view = openViewer(cleanup, registry, transcript, "Worker", file);
			await view.settle();
			const firstShown = rendered.mock.calls.at(-1)?.[0]?.content;
			// Control: before the prune lands, the viewer shows the result as the first window holds it.
			expect(firstShown).toEqual([{ type: "text", text: split ? PATCH : "original tool result" }]);
			const firstReads = view.reads.length;
			await fs.appendFile(file, lines(records.slice(split)));
			vi.advanceTimersByTime(300);
			await view.settle(firstReads);
			if (view.reads.length === firstReads) throw new Error("UNKNOWN: the viewer did not read the grown file");
			// The tail read appended: no read from the start replaced the held entries.
			expect(view.reads.slice(firstReads).map(read => read.offset > 0)).toEqual(
				view.reads.slice(firstReads).map(() => true),
			);
			expect(rendered.mock.calls.at(-1)?.[0]?.content).toEqual([{ type: "text", text: expected }]);
			expect(view.body()).toContain(expected);
		});
	}
});
