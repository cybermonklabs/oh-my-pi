import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type Api, type Model, stream, type ToolResultMessage, type UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { buildSessionData } from "../src/export/html";
import {
	type JobTextChunk,
	type JobTextSource,
	type JobWidgetSpec,
	JobWidgetRuntime,
	validateJobWidgetSpec,
} from "../src/job-widgets";
import { mapAgentSessionEventToAcpSessionUpdates } from "../src/modes/acp/acp-event-mapper";
import { RpcSubagentRegistry } from "../src/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "../src/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "../src/session/agent-session-events";
import { toWireEvent } from "../src/session/loop-end-wire";
import { convertToLlm } from "../src/session/messages";
import type { SessionEntry } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import type { JobWidgetView } from "../src/tools/details/job-widget";
import { type JobSnapshot, withoutBashWidgets } from "../src/tools/details/wait";
import { TASK_SUBAGENT_EVENT_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";
import { cleanupCollab, hostFixture, startHost } from "./helpers/ucodingagen12";
import { installInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { waitFor } from "./collab/helpers/throttled-host";

// A made-up value a job handed from one command to the next; its widget drew that pipe's last line.
const VALUE = "DUMMY-not-a-secret-0001";

const bashWidget: JobWidgetView = {
	title: "build",
	stage: `key = ${VALUE}`,
	blocks: [],
	state: "fallback",
	updatedAt: 1,
};
const taskWidget: JobWidgetView = { title: "tune", stage: "step 3 of 9", blocks: [], state: "fallback", updatedAt: 1 };
const bashJob: JobSnapshot = {
	id: "sh-1",
	type: "bash",
	status: "running",
	label: "build",
	durationMs: 1,
	widget: bashWidget,
};
const taskJob: JobSnapshot = {
	id: "Tune",
	type: "task",
	status: "running",
	label: "tune",
	durationMs: 1,
	widget: taskWidget,
};

const waitResult = {
	content: [{ type: "text" as const, text: "no new output" }],
	details: { op: "wait", jobs: [bashJob, taskJob] },
};

function toolResult(toolName: string, details: unknown, toolCallId = toolName): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: `${toolName} done` }],
		details,
		isError: false,
		timestamp: 1,
	};
}

const waitMessage = toolResult("wait", waitResult.details);
/** The results that list job rows: a wait, a `proc://` listing, a `proc://<job>` read and a `proc://<job>/kill`. */
const jobResults = [
	waitMessage,
	toolResult("read", { proc: { jobs: [bashJob], agents: [], daemons: [] } }, "list"),
	toolResult("read", { proc: { job: bashJob, log: "" } }, "job"),
	toolResult("write", { proc: { op: "cancel", jobs: [bashJob], cancelled: [] } }, "kill"),
];

const text = (value: unknown) => JSON.stringify(value);

afterEach(cleanupCollab);

describe("withoutBashWidgets", () => {
	it("drops a bash job's widget from every result that lists jobs, keeps a task's, and leaves the original", () => {
		for (const message of jobResults) {
			const out = withoutBashWidgets(message);
			expect(text(out)).not.toContain(VALUE);
			expect(text(out)).toContain("sh-1");
			// In this process the result keeps its widget: the wait card at this terminal draws it.
			expect(text(message)).toContain(VALUE);
		}
		expect(text(withoutBashWidgets(waitMessage))).toContain("step 3 of 9");
	});

	it("takes a session entry too, and returns what holds no bash widget unchanged", () => {
		const entry: SessionEntry = { type: "message", id: "e1", parentId: null, timestamp: "t", message: waitMessage };
		expect(text(withoutBashWidgets(entry))).not.toContain(VALUE);
		const plain = toolResult("read", { path: "/x" });
		expect(withoutBashWidgets(plain)).toBe(plain);
		const task = toolResult("wait", { op: "wait", jobs: [taskJob] });
		expect(withoutBashWidgets(task)).toBe(task);
	});

	it("leaves an entry that holds no message unread, so an entry kept on disk is not loaded", () => {
		const cold = {
			type: "custom_message",
			id: "e2",
			parentId: null,
			timestamp: "t",
			get details(): never {
				throw new Error("read a field of an entry that holds no message");
			},
		};
		expect(withoutBashWidgets(cold)).toBe(cold);
	});
});

describe("a bash job's widget on the way out of the process", () => {
	const events: AgentSessionEvent[] = [
		{ type: "tool_execution_update", toolCallId: "w", toolName: "wait", args: {}, partialResult: waitResult },
		{ type: "tool_execution_end", toolCallId: "w", toolName: "wait", result: waitResult },
		{ type: "message_start", message: waitMessage },
		{ type: "message_end", message: waitMessage },
		{ type: "turn_end", message: waitMessage, toolResults: [waitMessage as never] },
		{ type: "agent_end", messages: jobResults },
		{ type: "agent_pause", messages: jobResults, yielded: true, awaiting: false },
	];

	it("is on no wire event (RPC, JSON print, collab)", () => {
		for (const event of events) {
			const wire = toWireEvent(event);
			expect(wire.type).toBe(event.type === "agent_pause" ? "agent_end" : event.type);
			expect(text(wire)).not.toContain(VALUE);
			expect(text(wire)).toContain("step 3 of 9");
			expect(text(event)).toContain(VALUE);
		}
	});

	it("is in no ACP update", () => {
		for (const event of events.slice(0, 2)) {
			const updates = mapAgentSessionEventToAcpSessionUpdates(event, "s", { cwd: "/" });
			expect(updates.length).toBeGreaterThan(0);
			expect(text(updates)).not.toContain(VALUE);
		}
	});

	it("is in no RPC subagent_event frame, where a loop pause stays a pause", () => {
		const frames: RpcSubagentFrame[] = [];
		const bus = new EventBus();
		const registry = new RpcSubagentRegistry(bus, frame => frames.push(frame));
		try {
			registry.setSubscriptionLevel("events");
			for (const event of events) bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, { id: "Child", event });
			expect(frames.map(frame => (frame.type === "subagent_event" ? frame.payload.event.type : frame.type))).toEqual(
				events.map(event => event.type),
			);
			for (const frame of frames) {
				expect(text(frame)).toContain("sh-1");
				expect(text(frame)).toContain("step 3 of 9");
				expect(text(frame)).not.toContain(VALUE);
			}
			for (const event of events) expect(text(event)).toContain(VALUE);
		} finally {
			registry.dispose();
		}
	});

	it("never reaches a model request", async () => {
		const assistant = {
			role: "assistant",
			content: [{ type: "toolCall", id: "wait", name: "wait", arguments: {} }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		} as AgentMessage;
		const user = { role: "user", content: "check", timestamp: 1 } as AgentMessage;
		/** The body `model`'s provider would send for `messages`, taken before it goes out. */
		const body = async (model: Model<Api>, messages: AgentMessage[]): Promise<string> => {
			const abort = new AbortController();
			const { promise, resolve } = Promise.withResolvers<unknown>();
			const events = stream(
				model,
				{ messages: convertToLlm(messages, model) },
				{
					apiKey: "test-key-not-real",
					signal: abort.signal,
					onPayload: payload => {
						resolve(payload);
						abort.abort();
						return undefined;
					},
				},
			);
			void events.result().catch(() => {});
			return text(await promise);
		};
		const models = [
			getBundledModel("anthropic", "claude-sonnet-4-5"),
			getBundledModel("openai", "gpt-5-mini"),
			getBundledModel("openai", "gpt-4o-mini"),
			getBundledModel("google", "gemini-2.5-flash"),
		];
		// A value in the result's content does reach the request: the control that this check can fail.
		const control = { ...waitMessage, content: [{ type: "text" as const, text: VALUE }] } as AgentMessage;
		for (const model of models) {
			if (!model) throw new Error("expected a bundled model");
			expect(await body(model, [user, assistant, control])).toContain(VALUE);
			const sent = await body(model, [user, assistant, waitMessage]);
			expect(sent).toContain("wait done");
			expect(sent).not.toContain(VALUE);
			expect(sent).not.toContain("sh-1");
		}
	});

	it("is not saved, for a `proc://` read or kill either", async () => {
		await using dir = await TempDir.create("omp-widget-save-");
		const transcript = SessionManager.create(dir.path(), dir.join("sessions"));
		try {
			await transcript.ensureOnDisk();
			for (const message of jobResults) transcript.appendMessage(message);
			await transcript.flush();
			const saved = await Bun.file(transcript.getSessionFile()!).text();
			expect(saved).toContain("sh-1");
			expect(saved).not.toContain(VALUE);
		} finally {
			await transcript.close();
		}
	});

	it("is not in an HTML export, and the session tree at this terminal still has it", () => {
		const session = SessionManager.inMemory("/tmp");
		session.appendMessage(waitMessage);
		expect(text(buildSessionData(session))).toContain("sh-1");
		expect(text(buildSessionData(session))).not.toContain(VALUE);
		expect(text(session.getTree())).toContain(VALUE);
		expect(text(session.getTree(withoutBashWidgets))).not.toContain(VALUE);
	});

	it("is not in what a collab guest receives: the welcome snapshot, a live entry, a live event", async () => {
		installInMemoryRelay();
		const waitEntry: SessionEntry = {
			type: "message",
			id: "e-wait",
			parentId: null,
			timestamp: "2027-01-01T00:00:00Z",
			message: waitMessage,
		};
		const { ctx, emit, append } = hostFixture({
			header: { type: "session", id: "sess-widget", timestamp: "2027-01-01T00:00:00Z", cwd: "/tmp" },
			entries: [waitEntry],
		});
		const { frames } = (await startHost(ctx)).join("guest");
		await waitFor(() => frames.some(frame => frame.t === "snapshot-chunk" && frame.final), "no welcome snapshot");
		append({ ...waitEntry, id: "e-live" });
		emit({ type: "tool_execution_end", toolCallId: "w", toolName: "wait", result: waitResult });
		await waitFor(
			() => text(frames).includes("e-live") && frames.some(frame => frame.t === "event"),
			"no live frames",
		);
		expect(text(frames)).toContain("sh-1");
		expect(text(frames)).not.toContain(VALUE);
	});
});

describe("the RPC commands that return the session", () => {
	it("return no bash widget: get_messages, get_messages_page, get_entries, get_tree", async () => {
		await using dir = await TempDir.create("omp-widget-rpc-");
		// A session file whose wait entry holds a widget, as one loaded into memory from an older file does.
		const seed = SessionManager.create(dir.path(), dir.join("sessions"));
		const user: UserMessage = { role: "user", content: "check", timestamp: 1 };
		seed.appendMessage(user);
		seed.appendMessage(waitMessage);
		await seed.ensureOnDisk();
		await seed.flush();
		const file = seed.getSessionFile()!;
		await seed.close();
		const lines = (await Bun.file(file).text())
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line));
		for (const line of lines) if (line.message?.toolName === "wait") line.message.details = waitResult.details;
		await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
		// Loaded, the session keeps the widget in memory: a reader that does not remove it would send it.
		const loaded = await SessionManager.open(file);
		try {
			expect(text(loaded.getTree())).toContain(VALUE);
		} finally {
			await loaded.close();
		}

		await Bun.write(path.join(dir.path(), "agent", "config.yml"), JSON.stringify({ task: { crossInstance: false } }));
		const child = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "..", "src", "cli.ts"),
				"--mode",
				"rpc",
				"--no-extensions",
				"--no-skills",
				"--no-tools",
				"--session",
				file,
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-5",
			],
			{
				cwd: dir.path(),
				env: {
					PATH: Bun.env.PATH,
					HOME: dir.join("home"),
					PI_CODING_AGENT_DIR: dir.join("agent"),
					XDG_CONFIG_HOME: dir.join("config"),
					XDG_DATA_HOME: dir.join("data"),
					XDG_CACHE_HOME: dir.join("cache"),
					CI: "true",
					PI_NO_TITLE: "1",
					PI_TEST_RUNTIME: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const frames = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
		const request = async (command: object) => {
			child.stdin.write(`${JSON.stringify(command)}\n`);
			void child.stdin.flush();
			for (;;) {
				const { value, done } = await frames.next();
				if (done) throw new Error(`RPC stream ended early: ${await new Response(child.stderr).text()}`);
				if (isRecord(value) && value.type === "response") return value;
			}
		};
		try {
			for (const type of ["get_messages", "get_messages_page", "get_entries", "get_tree"]) {
				const response = await request({ type, id: type });
				expect(response).toMatchObject({ id: type, success: true });
				expect(text(response)).toContain("sh-1");
				expect(text(response)).not.toContain(VALUE);
			}
		} finally {
			child.kill();
			await child.exited.catch(() => {});
		}
	}, 60_000);
});

/** A child job's stream as a task's widget reads it. */
class Source implements JobTextSource {
	readonly label: string;
	constructor(
		readonly id: string,
		readonly text: string,
	) {
		this.label = id;
	}
	read(from: number): JobTextChunk {
		return { start: from, end: this.text.length, text: this.text.slice(from), open: true };
	}
}

function checkedSpec(value: unknown): JobWidgetSpec {
	const checked = validateJobWidgetSpec(value);
	if (!checked.ok) throw new Error(checked.errors.join("; "));
	return checked.spec;
}

describe("a task job's widget that drew a line of a child command's pipe or file", () => {
	const rule = { match: String.raw`^(?P<name>\S+)\t(?P<status>\S+)`, key: "name", text: "status" };
	const grid = { kind: "grid", field: "status", label: "checks", tones: { pass: "success" } };
	const spec = (from: string) => checkedSpec({ title: "checks", rules: [{ from, ...rule }], blocks: [grid] });
	/** The task's view after its child job `bg_2` printed two rows and handed one to the next command on `stream`. */
	const view = (from: string, stream: string) => {
		const runtime = new JobWidgetRuntime(spec(from), 1, () => 2);
		runtime.ingest(
			[new Source("bg_2:out", "lint\tpass\ntest\tpending\n"), new Source(stream, `key\t${VALUE}\n`)],
			false,
		);
		return runtime.view({ label: "checks", lineStage: false, authoring: false });
	};
	const waitWith = (widget: JobWidgetView) =>
		toolResult("wait", { op: "wait", jobs: [{ ...taskJob, widget }] satisfies JobSnapshot[] });

	for (const stream of ["bg_2:pipe:1", "bg_2:file:2"]) {
		it(`leaves the process without it (${stream})`, () => {
			const widget = view("*", stream);
			expect(text(widget)).toContain(VALUE);
			expect(widget.fromStream).toBe(true);
			const out = text(withoutBashWidgets(waitWith(widget)));
			expect(out).toContain("Tune");
			expect(out).not.toContain(VALUE);
		});
	}

	it("control: one that read only the child's own output keeps its widget", () => {
		const widget = view("bg_2:out", "bg_2:pipe:1");
		expect(text(widget)).toContain("pending");
		expect(text(widget)).not.toContain(VALUE);
		expect(widget.fromStream).toBeUndefined();
		const message = waitWith(widget);
		expect(withoutBashWidgets(message)).toBe(message);
	});
});
