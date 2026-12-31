/**
 * The approved-plan reference goes out once with the first request after the approval and stays in the history from
 * there. A resumed process, and a `/resume` switch to the session, load that history: its requests already carry the
 * reference, so the first request after the restart or the switch must not send a second copy of the plan.
 *
 * The approval belongs to the branch that records it: a session or branch without one can hold a draft under the same
 * `local://` name, and a request must not send that draft as the approved plan.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	assistantMessage,
	messageTexts,
	type TestSession,
	userMessage,
	useSessionHarness,
	writeLocalUrl,
} from "./helpers/agent-session-8";
import {
	answer,
	continuesCachedPrompt,
	copiesIn,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
} from "./helpers/anthropic-gateway";

const PLAN_MARKER = "APPROVED-PLAN-MIGRATE-THE-WORKERS";
const PLAN_URL = "local://approved-plan.md";

describe("approved plan reference in a loaded history that carries it", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		// Last in, first out: each session is disposed before the temp dir it writes to is removed.
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	/** One process on the session file (a new session without one). */
	async function runProcess(
		tempDir: TempDir,
		sessionFile: string | undefined,
		steps: (session: AgentSession) => Promise<void>,
	): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long", "compaction.enabled": false }),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			await steps(session);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests: gateway.requests, sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}
	}

	/** Approves the plan as plan review records it, then sends two prompts: the first carries the reference. */
	async function approveAndWork(session: AgentSession): Promise<void> {
		const file = resolveLocalUrlToPath(PLAN_URL, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `# Approved Plan\n\n${PLAN_MARKER}\n`);
		session.setPlanReferencePath(PLAN_URL);
		session.sessionManager.appendModeChange("none", { approvedPlanFilePath: PLAN_URL });
		await session.prompt("Start on the plan.");
		await session.prompt("Continue.");
	}

	it("sends no second copy of the plan in the first request after the restart", async () => {
		const tempDir = TempDir.createSync("@pi-plan-reference-resume-");
		cleanups.push(() => tempDir.remove());
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, undefined, approveAndWork);
		const resumed = await runProcess(tempDir, live.sessionFile, async session => {
			await session.prompt("Pick up where we left off.");
			await session.prompt("And continue.");
		});

		const [first, second] = live.requests;
		const [afterRestart, next] = resumed.requests;
		if (!first || !second || !afterRestart || !next) throw new Error("Expected two requests in each process");
		expect(copiesIn(first.messages, PLAN_MARKER)).toBe(1);
		expect(copiesIn(second.messages, PLAN_MARKER)).toBe(1);
		// The resumed history goes out as the last request sent it, the reference included.
		expect(continuesCachedPrompt(second, afterRestart)).toBe(true);
		// So the request carries the plan already: a second copy repeats the whole plan in the conversation.
		expect(copiesIn(afterRestart.messages, PLAN_MARKER)).toBe(1);
		expect(copiesIn(next.messages, PLAN_MARKER)).toBe(1);
	}, 30_000);

	it("sends no second copy of the plan after a switch back to the session that carries it", async () => {
		const tempDir = TempDir.createSync("@pi-plan-reference-resume-");
		cleanups.push(() => tempDir.remove());
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(tempDir, undefined, approveAndWork);
		// A later process opens other work first, then `/resume`s the session with the approved plan.
		const other = await runProcess(tempDir, undefined, async session => {
			await session.prompt("Other work.");
			expect(await session.switchSession(live.sessionFile)).toBe(true);
			await session.prompt("Back to the plan.");
		});

		const second = live.requests[1];
		const [, afterSwitch] = other.requests;
		if (!second || !afterSwitch) throw new Error("Expected the requests before and after the switch");
		expect(continuesCachedPrompt(second, afterSwitch)).toBe(true);
		expect(copiesIn(afterSwitch.messages, PLAN_MARKER)).toBe(1);
	}, 30_000);
});

describe("plan approval after the session loads another branch", () => {
	const harness = useSessionHarness();
	const DRAFT_MARKER = "UNAPPROVED-DRAFT";

	const createManager = () => SessionManager.create(harness.cwd, harness.cwd);
	const start = (sessionManager: SessionManager) =>
		harness.create({ sessionManager, agent: { convertToLlm }, mock: { handler: { content: ["ok"] } } });

	/** Two answered turns, then the approval of a plan that no request has carried yet. */
	function seedApproval(manager: SessionManager, marker = PLAN_MARKER) {
		manager.appendMessage(userMessage("first question"));
		const firstAnswer = manager.appendMessage(assistantMessage("first answer"));
		const secondQuestion = manager.appendMessage(userMessage("second question"));
		manager.appendMessage(assistantMessage("second answer"));
		manager.appendModeChange("none", { approvedPlanFilePath: PLAN_URL });
		writeLocalUrl(manager, PLAN_URL, marker);
		return { firstAnswer, secondQuestion };
	}

	/** A stored session nobody holds, whose file under the plan's name is a draft no entry approves. */
	async function storeDraftSession(): Promise<string> {
		const manager = createManager();
		manager.appendMessage(userMessage("other work"));
		writeLocalUrl(manager, PLAN_URL, DRAFT_MARKER);
		return await store(manager);
	}

	async function store(manager: SessionManager): Promise<string> {
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		await manager.close();
		if (!file) throw new Error("Expected a persisted session");
		return file;
	}

	/** The text the next prompt sends. */
	async function nextRequest({ session, mock }: TestSession): Promise<string> {
		await session.prompt("Go on.");
		const call = mock.calls.at(-1);
		if (!call) throw new Error("Expected a request");
		return messageTexts(call.context.messages).join("\n");
	}

	it("does not send a draft of the session a switch opens as the plan approved in the one it left", async () => {
		const draftSession = await storeDraftSession();
		const manager = createManager();
		seedApproval(manager);
		const live = start(manager);

		expect(await live.session.switchSession(draftSession)).toBe(true);

		expect(await nextRequest(live)).not.toContain(DRAFT_MARKER);
	});

	it.each<[string, (session: AgentSession, seeded: ReturnType<typeof seedApproval>) => Promise<unknown>]>([
		["branch", (session, { secondQuestion }) => session.branch(secondQuestion)],
		["fork", (session, { firstAnswer }) => session.fork(firstAnswer)],
		["/tree move", (session, { firstAnswer }) => session.navigateTree(firstAnswer)],
	])("does not send the plan after a %s to before its approval", async (_move, move) => {
		const manager = createManager();
		const seeded = seedApproval(manager);
		const live = start(manager);

		await move(live.session, seeded);
		await manager.waitForArtifactCopy();

		// The file came along, so only the missing approval keeps it out of the request.
		const file = resolveLocalUrlToPath(PLAN_URL, {
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
		});
		expect(fs.readFileSync(file, "utf8")).toBe(PLAN_MARKER);
		expect(await nextRequest(live)).not.toContain(PLAN_MARKER);
	});

	it("sends the plan the opened session approved, also when the one it left had sent its own", async () => {
		const target = createManager();
		seedApproval(target, "PLAN-OF-THE-TARGET");
		const targetFile = await store(target);
		const manager = createManager();
		seedApproval(manager);
		const live = start(manager);
		expect(await nextRequest(live)).toContain(PLAN_MARKER);

		expect(await live.session.switchSession(targetFile)).toBe(true);

		const request = await nextRequest(live);
		expect(copiesIn(request, "PLAN-OF-THE-TARGET")).toBe(1);
		expect(request).not.toContain(PLAN_MARKER);
	});

	it("still sends the approved plan once after a switch that failed late", async () => {
		const draftSession = await storeDraftSession();
		const manager = createManager();
		seedApproval(manager);
		const live = start(manager);
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
			new Error("forced switch failure"),
		);

		await expect(live.session.switchSession(draftSession)).rejects.toThrow("forced switch failure");

		const request = await nextRequest(live);
		expect(copiesIn(request, PLAN_MARKER)).toBe(1);
		expect(request).not.toContain(DRAFT_MARKER);
	});

	it("sends no second copy after a reload when the plan-approved prompt carried the plan", async () => {
		const manager = createManager();
		seedApproval(manager);
		const live = start(manager);
		live.session.markPlanReferenceSent();
		await live.session.prompt(`Plan approved. Execute it:\n\n${PLAN_MARKER}`, { synthetic: true });

		await live.session.reload();

		expect(copiesIn(await nextRequest(live), PLAN_MARKER)).toBe(1);
	});

	const toolTurn = (toolName: string, text: string) => ({
		call: assistantMessage([{ type: "toolCall", id: "call", name: toolName, arguments: {} }]),
		result: {
			role: "toolResult" as const,
			toolCallId: "call",
			toolName,
			content: [{ type: "text" as const, text }],
			details: {},
			isError: false,
			timestamp: Date.now(),
		},
	});
	const reading = toolTurn("read", "file content");
	const proposing = toolTurn("propose", PLAN_MARKER);
	const planPrompt = {
		role: "developer" as const,
		content: PLAN_MARKER,
		attribution: "agent" as const,
		synthetic: true,
		timestamp: Date.now(),
	};

	// The record announces the message that brings the plan. That message can fail to come, and others can follow.
	it.each([
		{ name: "nothing", before: [], after: [] },
		{ name: "only a note", before: [], after: [], note: true },
		{
			name: "the rest of the turn before it",
			before: [reading.call],
			after: [reading.result, assistantMessage("read")],
		},
		{ name: "the plan-approved prompt", before: [], after: [planPrompt] },
		{ name: "the answer to propose", before: [proposing.call], after: [proposing.result] },
	])(
		"sends the plan once after a reload when $name follows the record that a prompt brings it",
		async ({ before, after, note }) => {
			const manager = createManager();
			seedApproval(manager);
			for (const message of before) manager.appendMessage(message);
			manager.appendCustomEntry("plan-reference-prompt");
			for (const message of after) manager.appendMessage(message);
			if (note) manager.appendCustomMessageEntry("note", "a note", false, undefined, "agent");
			await manager.ensureOnDisk();
			const live = start(manager);

			await live.session.reload();

			expect(copiesIn(await nextRequest(live), PLAN_MARKER)).toBe(1);
		},
	);
});
