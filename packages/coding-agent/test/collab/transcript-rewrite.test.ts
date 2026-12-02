/**
 * Contract: a collab guest's Agent Hub transcript viewer shows a host
 * subagent's transcript whole after the host rewrites it in place, as pruning
 * an old tool output does, also when the rewritten file stays longer than the
 * byte the viewer had read up to. A real SessionManager writes the transcript,
 * a real CollabHost serves it, and a real CollabGuestLink reads it.
 *
 * The host answers a read flagged `atRecordStart` with `newSize: 0` when no
 * record ends right before `fromByte`, and every other read as before.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type { AgentHubRemote } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import { AgentTranscriptViewerModel } from "../../src/ui/overlays/panels/agent-transcript-viewer-model";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	defer,
	guestContext,
	hostContext,
	joinWelcomed,
	type RawGuest,
	runDeferred,
	startHost,
	until,
} from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

// The guest writes its replica under getConfigRootDir(): keep it out of the real ~/.omp.
const homeDir = TempDir.createSync("@pi-collab-transcript-rewrite-home-");
const authStorage = createInMemoryAuthStorage();
let modelRegistry: ModelRegistry;
let model: Model;
let homedirSpy: Mock<typeof os.homedir>;

beforeAll(() => {
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
});

afterEach(runDeferred);

afterAll(async () => {
	uninstallInMemoryRelay();
	authStorage.close();
	homedirSpy.mockRestore();
	refreshDirsFromEnv();
	await homeDir.remove().catch(() => {});
});

/** Start a host and join it from a real guest; returns the guest. */
async function joinedGuest(): Promise<CollabGuestLink> {
	const host = await startHost(hostContext({ sessionManager: SessionManager.inMemory() }));
	const dir = TempDir.createSync("@pi-collab-transcript-rewrite-guest-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const guest = new CollabGuestLink(guestContext({ sessionManager: manager, session }));
	defer(async () => {
		await guest.leave("test cleanup").catch(() => {});
		await session.dispose().catch(() => {});
		await dir.remove().catch(() => {});
	});
	await guest.join(host.link);
	return guest;
}

/** The Agent Hub transcript viewer of `agentId`, reading through `remote`. */
function viewerOf(remote: AgentHubRemote, agentId: string): AgentTranscriptViewerModel {
	const viewer = new AgentTranscriptViewerModel({
		agentId,
		transcript: agentTranscriptSource,
		registry: { get: () => undefined },
		remote,
		terminalRows: () => 24,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
		pollMs: 20,
	});
	defer(() => viewer.dispose());
	return viewer;
}

const shown = (viewer: AgentTranscriptViewerModel) => viewer.blocks().map(block => `${block.kind}:${block.id}`);

/** A user request, the assistant's tool call and its result: three viewer blocks. */
function appendToolTurn(manager: SessionManager, tag: string, output: string): void {
	manager.appendMessage({ role: "user", content: `${tag} request`, timestamp: Date.now() });
	manager.appendMessage({
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: `${tag}-call`, name: "bash", arguments: { command: tag } }],
		stopReason: "toolUse",
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: `${tag}-call`,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		isError: false,
		timestamp: Date.now(),
	});
}

describe("collab guest transcript viewer", () => {
	it("shows every record after a prune rewrites the transcript under the viewer's cursor", async () => {
		const dir = TempDir.createSync("@pi-collab-transcript-rewrite-sub-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		defer(async () => {
			await manager.close();
			await dir.remove().catch(() => {});
		});
		appendToolTurn(manager, "first", "a".repeat(4000));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");
		const id = `RewrittenSub-${crypto.randomUUID()}`;
		const registry = AgentRegistry.global();
		const ref = registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile });
		defer(() => registry.unregister(id, ref));

		const guest = await joinedGuest();
		const viewer = viewerOf(guest.hubRemote, id);
		await until(() => shown(viewer).length === 3, "the first turn never reached the viewer");
		const cursor = fs.statSync(sessionFile).size;

		appendToolTurn(manager, "second", "b".repeat(6000));
		manager.appendMessage(createAssistantMessage("done"));
		// Blank the first output in place and rewrite the file, as pruning old tool outputs does.
		const output = manager
			.getBranchView()
			.find(entry => entry.type === "message" && entry.message.role === "toolResult");
		if (output?.type !== "message" || output.message.role !== "toolResult") {
			throw new Error("Expected a tool result entry");
		}
		output.message.content = [{ type: "text", text: "[Output truncated - 1000 tokens]" }];
		output.message.prunedAt = Date.now();
		await manager.rewriteEntries();
		expect(fs.statSync(sessionFile).size).toBeGreaterThan(cursor);

		const fresh = viewerOf(guest.hubRemote, id);
		await until(() => shown(fresh).length === 7, "the rewritten transcript never reached a fresh viewer");
		// The open viewer polls every 20 ms; give it time to catch up before comparing.
		await until(() => Bun.deepEquals(shown(viewer), shown(fresh)), "", 2_000).catch(() => {});
		expect(shown(viewer)).toEqual(shown(fresh));
	});
});

/** A host serving `text` as a subagent's transcript, and a wire-speaking guest joined to it. */
async function servedTranscript(text: string): Promise<{ guest: RawGuest; agentId: string }> {
	const dir = TempDir.createSync("@pi-collab-transcript-served-");
	defer(() => dir.remove().catch(() => {}));
	const sessionFile = dir.join("session.jsonl");
	await Bun.write(sessionFile, text);
	const agentId = `Served-${crypto.randomUUID()}`;
	const registry = AgentRegistry.global();
	const ref = registry.register({ id: agentId, displayName: agentId, kind: "sub", session: null, sessionFile });
	defer(() => registry.unregister(agentId, ref));
	const host = await startHost(hostContext());
	return { guest: await joinWelcomed(host.link), agentId };
}

describe("collab host transcript reads", () => {
	const first = `${JSON.stringify({ type: "message", id: "first" })}\n`;
	const text = `${first}${JSON.stringify({ type: "message", id: "second" })}\n`;
	const size = Buffer.byteLength(text);

	it("answers an unflagged read from inside a record with the bytes from there", async () => {
		// The activity index starts its first read of a long transcript inside a record.
		const { guest, agentId } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 5 });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 1,
			text: text.slice(5),
			newSize: size,
		});
	});

	it("answers a flagged read at a record start with the records after it", async () => {
		const { guest, agentId } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: first.length, atRecordStart: true });
		expect(await guest.expect("transcript")).toEqual({
			t: "transcript",
			reqId: 1,
			text: text.slice(first.length),
			newSize: size,
		});
		guest.send({ t: "fetch-transcript", reqId: 2, agentId, fromByte: size, atRecordStart: true });
		expect(await guest.expect("transcript")).toEqual({ t: "transcript", reqId: 2, text: "", newSize: size });
	});

	it("starts a flagged read over when no record ends right before it", async () => {
		const { guest, agentId } = await servedTranscript(text);
		guest.send({ t: "fetch-transcript", reqId: 1, agentId, fromByte: 5, atRecordStart: true });
		expect(await guest.expect("transcript")).toEqual({ t: "transcript", reqId: 1, text: "", newSize: 0 });
	});
});
