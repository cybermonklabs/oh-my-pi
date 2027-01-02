/**
 * A session sends one `create_agent` span under its own session id when it opens, so a session
 * that ends before its first model call — a subagent stopped during startup — still reaches a
 * trace under its own id. Without it, such a session has no span at all, and a trace store keyed
 * by session (Langfuse reads `session.id`) never lists it.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import {
	type AgentTelemetryConfig,
	GenAIAttr,
	GenAIOperation,
	OmpSessionAttr,
	recordSessionOpen,
	resolveTelemetry,
	SemconvAttr,
	telemetrySessionId,
} from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type WorkspaceTree } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
const tracer = provider.getTracer("session-open-span-test");
const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
const tempDirs: TempDir[] = [];
const sessions: AgentSession[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const dir of tempDirs.splice(0)) dir.removeSync();
	exporter.reset();
});

afterAll(async () => {
	await provider.shutdown();
});

function emptyWorkspaceTree(cwd: string): WorkspaceTree {
	return { rootPath: cwd, rendered: ".", truncated: false, totalLines: 1, agentsMdFiles: [] };
}

async function openSession(
	telemetry: AgentTelemetryConfig,
	makeManager: (cwd: string) => SessionManager = cwd => SessionManager.inMemory(cwd),
): Promise<AgentSession> {
	const tempDir = TempDir.createSync(`@pi-session-open-span-${Snowflake.next()}-`);
	tempDirs.push(tempDir);
	const cwd = tempDir.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled model");
	const { session } = await createAgentSession({
		cwd,
		agentDir: tempDir.join("agent"),
		authStorage,
		modelRegistry,
		sessionManager: makeManager(cwd),
		settings: Settings.isolated(),
		model,
		disableExtensionDiscovery: true,
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		workspaceTree: emptyWorkspaceTree(cwd),
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		toolNames: ["read"],
		telemetry,
	});
	sessions.push(session);
	return session;
}

/** Ended spans by their conversation id, with the fields a trace store joins and labels them by. */
function spansFor(conversationId: string) {
	return exporter
		.getFinishedSpans()
		.filter(span => span.attributes[GenAIAttr.ConversationId] === conversationId)
		.map(span => ({
			name: span.name,
			operation: span.attributes[GenAIAttr.OperationName],
			// Langfuse takes a span's session from `session.id`.
			session: span.attributes[SemconvAttr.SessionId],
			agentName: span.attributes[GenAIAttr.AgentName],
			agentId: span.attributes[GenAIAttr.AgentId],
			model: span.attributes[GenAIAttr.RequestModel],
			lane: span.attributes["test.lane"],
		}));
}

describe("session-open span", () => {
	it("a subagent that ends before its first model call has a span under its own session id", async () => {
		const parent: AgentTelemetryConfig = {
			tracer,
			conversationId: "parent-session",
			attributes: { "test.lane": "lane-a" },
		};
		// The parent's telemetry as task/executor.ts derives it for a spawn: the subagent's identity,
		// the parent's conversation id and trace-wide session cleared (so the subagent's spans carry
		// its own session id), and the tree's root kept as `omp.session.root`.
		const session = await openSession({
			...parent,
			agent: { id: "0-Probe", name: "task" },
			attributes: { ...parent.attributes, [OmpSessionAttr.Root]: telemetrySessionId(parent, "root-session") },
			conversationId: undefined,
			sessionId: undefined,
		});
		const subagentId = session.sessionId;
		await session.dispose();

		expect(subagentId).not.toBe("parent-session");
		// The subagent's own session lists its open span, so a trace store keyed by `session.id` lists a
		// subagent that made no model call.
		expect(spansFor(subagentId)).toEqual([
			{
				name: "create_agent task",
				operation: GenAIOperation.CreateAgent,
				session: subagentId,
				agentName: "task",
				agentId: "0-Probe",
				model: undefined,
				lane: "lane-a",
			},
		]);
		expect(spansFor("parent-session")).toEqual([]);
	});

	it("a switch to a new session sends one span under the new id", async () => {
		const session = await openSession({ tracer });
		const firstId = session.sessionId;
		expect(await session.newSession()).toBe(true);
		const secondId = session.sessionId;

		expect(secondId).not.toBe(firstId);
		expect(spansFor(firstId).map(span => span.operation)).toEqual([GenAIOperation.CreateAgent]);
		expect(spansFor(secondId).map(span => span.operation)).toEqual([GenAIOperation.CreateAgent]);
	});

	it("a subagent whose transcript already sent its span sends no second one when its session is built", async () => {
		// task/executor.ts sends the span when the transcript opens, then builds the AgentSession
		// with the same telemetry object; the two senders must give one span per subagent.
		const telemetry: AgentTelemetryConfig = { tracer, agent: { id: "0-Twice", name: "task" } };
		let transcriptId: string | undefined;
		const session = await openSession(telemetry, cwd => {
			const manager = SessionManager.inMemory(cwd);
			transcriptId = manager.getSessionId();
			recordSessionOpen(resolveTelemetry(telemetry, transcriptId));
			return manager;
		});

		expect(session.sessionId).toBe(transcriptId ?? "");
		expect(spansFor(session.sessionId).map(span => span.name)).toEqual(["create_agent task"]);
	});
});
