import { expect, it, spyOn } from "bun:test";
import { promises as artifactFs } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	ToolCallReceipt,
} from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { registerArtifactsDir } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ArtifactManager, PendingArtifactSpills } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { ReadTool } from "../src/tools/read";

const JOBS = [
	{ id: "spill-wren", marker: "payload-of-spill-wren" },
	{ id: "spill-lark", marker: "payload-of-spill-lark" },
];
const LINK = /artifact:\/\/(\d+)/u;
const PENDING = /^Result pending delivery for jobs .*; each arrives once by push\.$/u;
const NEIGHBOR = "unrelated retained artifact";
const REUSED = "artifact belonging to the new conversation";

function resultText(content: AgentToolResult["content"]): string {
	return content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

function requireSpillId(result: { content: AgentToolResult["content"] }): string {
	const id = LINK.exec(resultText(result.content))?.[1];
	if (id === undefined) {
		throw new Error(`The two-job wait did not advertise its spill: ${resultText(result.content).slice(-400)}`);
	}
	return id;
}

function withoutLink(content: AgentToolResult["content"]): AgentToolResult["content"] {
	return content.map(block => (block.type === "text" ? { ...block, text: block.text.replace(LINK, "") } : block));
}

function waitResult(session: AgentSession) {
	const results = session.messages.filter(
		(message): message is Extract<AgentMessage, { role: "toolResult" }> =>
			message.role === "toolResult" && message.toolName === "wait",
	);
	expect(results).toHaveLength(1);
	return results[0]!;
}

function expectForegroundPending(session: AgentSession) {
	const result = waitResult(session);
	expect(resultText(result.content), "foreground published a fragment of the two-job spill").toMatch(PENDING);
	for (const { id } of JOBS) expect(resultText(result.content)).toContain(id);
	expect(result.details, "foreground exposed withheld spill metadata").toBeUndefined();
}

function expectPushes(session: AgentSession, count: number) {
	const pushes = session.messages.flatMap(message =>
		message.role === "custom" && message.customType === "async-result" ? [JSON.stringify(message.content)] : [],
	);
	for (const { marker } of JOBS) {
		expect(pushes.filter(content => content.includes(marker))).toHaveLength(count);
	}
}

async function useHarness(options: { memory?: boolean; extension?: ExtensionFactory } = {}) {
	const temp = await TempDir.create("@receipt-spill-");
	const cwd = temp.path();
	const journal = options.memory
		? SessionManager.inMemory(cwd)
		: SessionManager.create(cwd, path.join(cwd, "sessions"), new FileSessionStorage());
	const auth = await AuthStorage.create(":memory:");
	let liveSession: AgentSession | undefined;
	try {
		await auth.credentials.set("openai", { type: "api_key", key: "receipt-spill-fixture" });
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			authStorage: auth,
			modelRegistry: new ModelRegistry(auth, path.join(cwd, "models.yml")),
			model: getBundledModel("openai", "gpt-4o-mini")!,
			agentRegistry: new AgentRegistry(),
			sessionManager: journal,
			settings: Settings.isolated({
				"launch.enabled": false,
				"compaction.enabled": false,
				"todo.enabled": false,
				"async.widgets": false,
				"tools.artifactSpillThreshold": 1,
				"tools.artifactHeadBytes": 1,
				"tools.artifactTailBytes": 1,
				"tools.artifactTailLines": 12,
			}),
			bindProcessState: false,
			disableExtensionDiscovery: true,
			extensions: options.extension ? [options.extension] : [],
			contextFiles: [],
			promptTemplates: [],
			skills: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["wait"],
		});
		liveSession = session;
		const manager = session.asyncJobManager;
		const ownerId = session.getAgentId();
		const wait = session.agent.state.tools.find(tool => tool.name === "wait");
		if (!manager || !ownerId || !wait) throw new Error("SDK did not expose the wait tool and its job owner");
		session.agent.streamFn = createMockModel({ handler: () => ({ content: ["Acknowledged."] }) }).stream;
		await session.prompt("Establish the conversation that owns the jobs.");

		const held = Promise.withResolvers<void>();
		const queue = session.yieldQueue;
		const enqueue = queue.enqueueWithReceipt.bind(queue);
		const pushGate = spyOn(queue, "enqueueWithReceipt").mockImplementation(async (kind, entry) => {
			if (kind === "async-result") await held.promise;
			return enqueue(kind, entry);
		});
		return {
			cwd,
			journal,
			session,
			wait,
			async collect() {
				for (const { id, marker } of JOBS) {
					const lines = Array.from({ length: 45 }, (_, line) => `${marker} line ${line + 1} ${"x".repeat(76)}`);
					manager.publishCompleted("bash", `Completed ${id}`, { text: lines.join("\n") }, { id, ownerId });
				}
				session.agent.streamFn = createMockModel({
					responses: [{ content: [{ type: "toolCall", name: "wait", arguments: {} }] }],
					handler: () => ({ content: ["Received the result."] }),
				}).stream;
				return session.prompt("Collect the two completed job reports.");
			},
			async settle() {
				held.resolve();
				expect(await manager.drainDeliveries({ timeoutMs: 1_000 })).toBe(true);
				await session.settleAsyncWork();
			},
			async [Symbol.asyncDispose]() {
				held.resolve();
				pushGate.mockRestore();
				try {
					await session.dispose();
				} finally {
					auth.close();
					await temp[Symbol.asyncDispose]();
				}
			},
		};
	} catch (error) {
		try {
			if (liveSession) await liveSession.dispose();
			else await journal.close();
		} finally {
			auth.close();
			await temp[Symbol.asyncDispose]();
		}
		throw error;
	}
}

function linkRemovingExtension(
	options: { preserveDetails?: boolean; observe?(id: string, text: string): void } = {},
): ExtensionFactory {
	return api => {
		api.on("tool_result", event => {
			if (event.toolName !== "wait") return;
			const id = requireSpillId(event);
			const content = withoutLink(event.content);
			options.observe?.(id, resultText(content));
			return options.preserveDetails ? { content, details: event.details } : { content };
		});
	};
}

function clipAtSpotlight(wait: AgentTool, observe: (id: string) => void | Promise<void>) {
	const execute = wait.execute.bind(wait);
	return spyOn(wait, "execute").mockImplementation((id, args, signal, onUpdate, context) =>
		execute(id, args, signal, onUpdate, {
			...context!,
			spotlightShape: async ({ result }) => {
				await observe(requireSpillId(result));
				return { ...result, content: withoutLink(result.content) };
			},
		}),
	);
}

it("publishes one whole two-job spill and keeps both reports readable across conversations", async () => {
	await using a = await useHarness();
	await a.collect();
	await a.settle();
	const report = waitResult(a.session);
	const id = requireSpillId(report);
	const file = await a.journal.getArtifactPath(id);
	expect(file).not.toBeNull();
	const whole = await Bun.file(file!).text();
	for (const { marker } of JOBS) expect(whole).toContain(`${marker} line 23`);
	expectPushes(a.session, 0);

	await using b = await useHarness();
	expect(b.journal.getSessionId()).not.toBe(a.journal.getSessionId());
	expect(await b.journal.getArtifactPath(id)).toBeNull();
	const unregister = registerArtifactsDir(a.journal.getArtifactsDir()!);
	try {
		const tool = new ReadTool({
			cwd: b.cwd,
			hasUI: false,
			settings: Settings.isolated(),
			getSessionFile: () => b.journal.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => b.journal.getArtifactsDir(),
			sessionManager: b.journal,
		});
		const read = await tool.execute("foreign-spill-read", { path: `artifact://${id}:raw` });
		for (const { marker } of JOBS) expect(resultText(read.content)).toContain(`${marker} line 23`);
	} finally {
		unregister();
	}
});

it("withholds a failed-save remnant even when a result hook edits it", async () => {
	let remnant: string | undefined;
	await using harness = await useHarness({
		extension: api => {
			api.on("tool_result", event => {
				if (event.toolName !== "wait") return;
				remnant = resultText(event.content);
				return { content: [{ type: "text", text: `${remnant}\nHook kept the failed preview.` }] };
			});
		},
	});
	using _save = spyOn(harness.journal, "saveArtifact").mockRejectedValue(new Error("forced spill write failure"));
	await harness.collect();
	expect(remnant).toContain(JOBS[0]!.marker);
	expect(remnant).not.toContain(`${JOBS[0]!.marker} line 23`);
	expect(remnant).not.toMatch(LINK);
	expect(
		resultText(waitResult(harness.session).content),
		"failed-save remnant escaped through the hook",
	).not.toContain("Hook kept the failed preview.");
	expectForegroundPending(harness.session);
	await harness.settle();
	expectPushes(harness.session, 1);
});

it.each(["file", "memory"] as const)("a Spotlight cut discards only the %s-backed spill", async store => {
	await using harness = await useHarness({ memory: store === "memory" });
	const neighbor = await harness.journal.saveArtifact(NEIGHBOR, "neighbor");
	let id: string | undefined;
	using _clip = clipAtSpotlight(harness.wait, spillId => {
		id = spillId;
	});
	await harness.collect();
	expect(id, "Spotlight did not receive the preview and full-output link").toBeDefined();
	expect(id).not.toBe(neighbor);
	expectForegroundPending(harness.session);
	if (store === "file") {
		expect(await harness.journal.getArtifactPath(id!), "discarded spill file still resolves").toBeNull();
		expect(await Bun.file((await harness.journal.getArtifactPath(neighbor!))!).text()).toBe(NEIGHBOR);
	} else {
		expect(harness.journal.getArtifactContent(id!), "discarded in-memory spill still resolves").toBeNull();
		expect(harness.journal.getArtifactContent(neighbor!)).toBe(NEIGHBOR);
	}
	await harness.settle();
	expectPushes(harness.session, 1);
});

it("leaves a replacement at the same spill path after reopening the directory", async () => {
	await using harness = await useHarness();
	let reusedPath: string | undefined;
	using _clip = clipAtSpotlight(harness.wait, async id => {
		const original = await harness.journal.getArtifactPath(id);
		if (!original) throw new Error("The original spill did not reach disk");
		const reopened = new ArtifactManager(path.dirname(original));
		await fs.rename(original, path.join(harness.cwd, "original-spill.log"));
		expect(await reopened.save(REUSED, "wait")).toBe(id);
		reusedPath = (await reopened.getPath(id)) ?? undefined;
		expect(reusedPath).toBe(original);
	});
	await harness.collect();
	expect(reusedPath).toBeDefined();
	expectForegroundPending(harness.session);
	expect(await Bun.file(reusedPath!).exists(), "discard removed a replacement at the old spill path").toBe(true);
	expect(await Bun.file(reusedPath!).text()).toBe(REUSED);
	await harness.settle();
	expectPushes(harness.session, 1);
});

it.each(["directory rename", "file merge"] as const)(
	"discards the exact spill after a session move by %s",
	async mode => {
		await using harness = await useHarness();
		const { journal, session, wait, cwd } = harness;
		const neighbor = await journal.saveArtifact(NEIGHBOR, "neighbor");
		const sourceSession = journal.getSessionFile();
		const sessionId = journal.getSessionId();
		const destination = path.join(cwd, "moved-sessions");
		let spillPath: string | undefined;
		const execute = wait.execute.bind(wait);
		using _move = spyOn(wait, "execute").mockImplementation((id, args, signal, onUpdate, context) =>
			execute(id, args, signal, onUpdate, {
				...context!,
				spotlightShape: async ({ result }) => {
					const spillId = requireSpillId(result);
					const oldPath = await journal.getArtifactPath(spillId);
					if (!oldPath) throw new Error("The spill did not reach disk before the move");
					const original = await Bun.file(oldPath).text();
					if (mode === "file merge") {
						const folder = path.join(destination, path.basename(path.dirname(oldPath)));
						await fs.mkdir(folder, { recursive: true });
						await Bun.write(path.join(folder, "99.neighbor.log"), NEIGHBOR);
						const link = artifactFs.link.bind(artifactFs);
						using copy = spyOn(artifactFs, "link").mockImplementation((from, to) => {
							if (from === oldPath) {
								return Promise.reject(
									Object.assign(new Error("cross-device artifact link"), { code: "EXDEV" }),
								);
							}
							return link(from, to);
						});
						await session.moveSession(cwd, destination);
						expect(copy.mock.calls.some(([source]) => source === oldPath)).toBe(true);
					} else {
						await session.moveSession(cwd, destination);
					}
					expect(journal.getSessionId()).toBe(sessionId);
					expect(journal.getSessionFile()).not.toBe(sourceSession);
					expect(await Bun.file(oldPath).exists()).toBe(false);
					spillPath = (await journal.getArtifactPath(spillId)) ?? undefined;
					if (!spillPath) throw new Error("The real session move did not relocate the spill");
					expect(await Bun.file(spillPath).text()).toBe(original);
					return { ...result, content: withoutLink(result.content) };
				},
			}),
		);

		await harness.collect();
		if (!spillPath) {
			throw new Error(`The spill move checkpoint did not finish: ${resultText(waitResult(session).content)}`);
		}
		const neighborPath = await journal.getArtifactPath(neighbor!);
		expect(await Bun.file(neighborPath!).text()).toBe(NEIGHBOR);
		if (mode === "file merge") {
			expect(await Bun.file(path.join(path.dirname(spillPath), "99.neighbor.log")).text()).toBe(NEIGHBOR);
		}
		expect(await Bun.file(spillPath).exists(), "discard left the original spill in the moved directory").toBe(false);
		expectForegroundPending(session);
		await harness.settle();
		expectPushes(session, 1);
		await journal.flush();
		const movedSession = journal.getSessionFile();
		if (!sourceSession || !movedSession) throw new Error("Expected both journal paths for the real move");
		expect(path.dirname(movedSession)).toBe(destination);
		expect(await Bun.file(sourceSession).exists()).toBe(false);
		const entries: unknown[] = Bun.JSONL.parse(await Bun.file(movedSession).text());
		const recorded = entries.filter(
			entry => isRecord(entry) && entry.type === "custom_message" && entry.customType === "async-result",
		);
		for (const { marker } of JOBS) {
			expect(recorded.filter(entry => JSON.stringify(entry).includes(marker))).toHaveLength(1);
		}
	},
);

it.each(["directory rename", "file merge"] as const)(
	"discards a child spill after its parent moves the shared artifact store by %s",
	async mode => {
		using temp = TempDir.createSync("@omp-shared-spill-");
		const cwd = temp.path();
		const parent = SessionManager.create(cwd, path.join(cwd, "from"), new FileSessionStorage());
		const child = SessionManager.inMemory(cwd);
		const receipt = new ToolCallReceipt("child spill");
		try {
			await parent.ensureOnDisk();
			const sourceJournal = parent.getSessionFile()!;
			const store = parent.getArtifactManager();
			if (!store) throw new Error("The parent has no artifact store");
			child.adoptArtifactManager(store);
			expect(child.getArtifactManager()).toBe(store);
			const payload = "unpublished spill written by the child";
			const id = await child.saveArtifact(payload, "wait", (remove, keep) => receipt.trackSpill(remove, keep));
			const neighbor = await parent.saveArtifact(NEIGHBOR, "neighbor");
			if (id === undefined || neighbor === undefined) throw new Error("The artifacts were not allocated");
			const oldPath = await parent.getArtifactPath(id);
			const oldNeighbor = await parent.getArtifactPath(neighbor);
			if (!oldPath || !oldNeighbor) throw new Error("The artifacts did not reach the shared store");
			expect(await Bun.file(oldPath).text()).toBe(payload);
			const destination = path.join(cwd, "to");
			const movedStore = path.join(destination, path.basename(path.dirname(oldPath)));
			const movedSpill = path.join(movedStore, path.basename(oldPath));
			const movedNeighbor = path.join(movedStore, path.basename(oldNeighbor));
			if (mode === "file merge") {
				await fs.mkdir(movedStore, { recursive: true });
				await Bun.write(path.join(movedStore, "99.neighbor.log"), REUSED);
				const link = artifactFs.link.bind(artifactFs);
				using copy = spyOn(artifactFs, "link").mockImplementation((from, to) => {
					if (from === oldPath) {
						return Promise.reject(Object.assign(new Error("cross-device artifact link"), { code: "EXDEV" }));
					}
					return link(from, to);
				});
				await parent.moveTo(cwd, destination);
				expect(copy.mock.calls.some(([source]) => source === oldPath)).toBe(true);
				expect(await Bun.file(path.join(movedStore, "99.neighbor.log")).text()).toBe(REUSED);
			} else {
				await parent.moveTo(cwd, destination);
			}
			expect(await Bun.file(sourceJournal).exists()).toBe(false);
			expect(await Bun.file(path.join(destination, path.basename(sourceJournal))).exists()).toBe(true);
			expect(await Bun.file(oldPath).exists()).toBe(false);
			expect(await Bun.file(movedSpill).text()).toBe(payload);
			await receipt.discard();
			expect(await Bun.file(movedNeighbor).text()).toBe(NEIGHBOR);
			expect(await Bun.file(movedSpill).exists(), "discard left the child's exact moved spill readable").toBe(false);
		} finally {
			await receipt.discard();
			await child.close();
			await parent.close();
		}
	},
);

it("copies the published artifact and the held child spill to a fork, and a discard removes the spill from both", async () => {
	using temp = TempDir.createSync("@omp-fork-spill-");
	const cwd = temp.path();
	const storage = new FileSessionStorage();
	const parent = SessionManager.create(cwd, path.join(cwd, "source"), storage);
	const child = SessionManager.inMemory(cwd);
	const pending = new ToolCallReceipt("pending spill");
	const published = new ToolCallReceipt("published spill");
	let fork: SessionManager | undefined;
	try {
		parent.appendMessage({ role: "user", content: "Fork this conversation", timestamp: Date.now() });
		await parent.ensureOnDisk();
		const source = parent.getSessionFile();
		const store = parent.getArtifactManager();
		if (!source || !store) throw new Error("The parent has no persistent artifact store");
		child.adoptArtifactManager(store);
		const payload = "unpublished spill written by the child";
		const pendingId = await child.saveArtifact(payload, "wait", (remove, keep) => pending.trackSpill(remove, keep));
		const publishedId = await child.saveArtifact(NEIGHBOR, "wait", (remove, keep) =>
			published.trackSpill(remove, keep),
		);
		if (pendingId === undefined || publishedId === undefined) throw new Error("The spill files were not allocated");
		expect(published.confirm(published.decide({ content: [{ type: "text", text: NEIGHBOR }] }))).toBe(true);
		const sourcePath = await parent.getArtifactPath(pendingId);
		if (!sourcePath) throw new Error("The pending spill did not reach the source store");
		expect(await Bun.file(sourcePath).text()).toBe(payload);

		fork = await SessionManager.forkFrom(source, cwd, path.join(cwd, "fork"), storage, { suppressBreadcrumb: true });
		const pendingPathAtFork = await fork.getArtifactPath(pendingId);
		expect(pendingPathAtFork, "the fork did not get the held spill its result may publish in").not.toBeNull();
		expect(await Bun.file(pendingPathAtFork!).text()).toBe(payload);
		await pending.discard();
		expect(await Bun.file(sourcePath).exists()).toBe(false);
		const copied = await fork.getArtifactPath(publishedId);
		if (!copied) throw new Error("The published spill was not copied");
		expect(await Bun.file(copied).text()).toBe(NEIGHBOR);
		expect(
			await fork.getArtifactPath(pendingId),
			"discard left the child's unpublished spill readable in the fork",
		).toBeNull();
	} finally {
		await pending.discard();
		await published.discard();
		await fork?.close();
		await child.close();
		await parent.close();
	}
});

const HELD_PAYLOAD = "full wait payload that was spilled";

for (const via of [
	"move-off after a lost writer claim",
	"branch into a new session",
	"fork of the session file",
] as const) {
	for (const outcome of ["keep", "discard"] as const) {
		it(`a held spill follows the ${via}, and its ${outcome} applies to the copy`, async () => {
			using temp = TempDir.createSync("@omp-held-spill-copy-");
			const cwd = temp.path();
			const storage = new FileSessionStorage();
			const lost = Promise.withResolvers<() => void>();
			const claim = storage.claimSession.bind(storage);
			using _claims = spyOn(storage, "claimSession").mockImplementation((id, file, options) => {
				const release = claim(id, file, options);
				if (release && options?.onLost) lost.resolve(options.onLost);
				return release;
			});
			const journal = SessionManager.create(cwd, path.join(cwd, "source"), storage);
			const receipt = new ToolCallReceipt("held spill");
			let fork: SessionManager | undefined;
			try {
				const leaf = journal.appendMessage({ role: "user", content: "Spill this result", timestamp: Date.now() });
				await journal.ensureOnDisk();
				const source = journal.getSessionFile();
				const id = await journal.saveArtifact(HELD_PAYLOAD, "wait", (remove, keep) =>
					receipt.trackSpill(remove, keep),
				);
				const sourcePath = id === undefined ? null : await journal.getArtifactPath(id);
				if (!source || id === undefined || !sourcePath) throw new Error("The held spill did not reach the store");
				let copy = journal;
				if (via === "move-off after a lost writer claim") (await lost.promise)();
				else if (via === "branch into a new session") journal.createBranchedSession(leaf, { copyArtifacts: true });
				else {
					fork = await SessionManager.forkFrom(source, cwd, path.join(cwd, "fork"), storage, {
						suppressBreadcrumb: true,
					});
					copy = fork;
				}
				expect(copy.getSessionFile()).not.toBe(source);
				await copy.flush();
				if (outcome === "keep") {
					expect(receipt.confirm(receipt.decide({ content: [{ type: "text", text: `artifact://${id}` }] }))).toBe(
						true,
					);
					const copied = await copy.getArtifactPath(id);
					expect(copied, "the published link names no file in the copy").not.toBeNull();
					expect(copied).not.toBe(sourcePath);
					expect(await Bun.file(copied!).text()).toBe(HELD_PAYLOAD);
					expect(await copy.saveArtifact(REUSED, "read"), "the copy reused the published spill's id").not.toBe(id);
					expect(await Bun.file(copied!).text()).toBe(HELD_PAYLOAD);
				} else {
					await receipt.discard();
					expect(await copy.getArtifactPath(id), "discard left the held spill readable in the copy").toBeNull();
					expect(await Bun.file(sourcePath).exists()).toBe(false);
				}
			} finally {
				await receipt.discard();
				await fork?.close();
				await journal.close();
			}
		});
	}
}

it("a copy that meets a file already at a held spill's name leaves that file out of the receipt", async () => {
	using temp = TempDir.createSync("@omp-held-spill-occupied-");
	const source = temp.join("source");
	const destination = temp.join("destination");
	const spills = new PendingArtifactSpills();
	const store = new ArtifactManager(source, undefined, undefined, spills);
	const receipt = new ToolCallReceipt("held spill");
	try {
		const id = await store.save(HELD_PAYLOAD, "wait", (remove, keep) => receipt.trackSpill(remove, keep));
		const held = await store.getPath(id);
		if (!held) throw new Error("The held spill did not reach the store");
		const occupant = path.join(destination, path.basename(held));
		await fs.mkdir(destination, { recursive: true });
		await Bun.write(occupant, NEIGHBOR);
		await spills.copyArtifacts(source, destination);
		expect(await Bun.file(occupant).text()).toBe(NEIGHBOR);
		await receipt.discard();
		expect(await Bun.file(held).exists()).toBe(false);
		expect(await Bun.file(occupant).text(), "discard removed a file the copy did not write").toBe(NEIGHBOR);
	} finally {
		await receipt.discard();
	}
});

it("keeps an already published whole spill readable after moving the session", async () => {
	await using harness = await useHarness();
	await harness.collect();
	await harness.settle();
	const { journal, session, cwd } = harness;
	const id = requireSpillId(waitResult(session));
	const oldPath = await journal.getArtifactPath(id);
	if (!oldPath) throw new Error("The published spill did not reach disk");
	const original = await Bun.file(oldPath).text();

	await session.moveSession(cwd, path.join(cwd, "moved-sessions"));
	const moved = await journal.getArtifactPath(id);
	if (!moved || moved === oldPath) throw new Error("The real move did not relocate the published spill");
	expect(await Bun.file(oldPath).exists()).toBe(false);
	expect(await Bun.file(moved).text()).toBe(original);
	expectPushes(session, 0);
});

it.each(["content only", "original details"] as const)(
	"settles both jobs when the hook drops the link and returns %s",
	async selection => {
		const preserveDetails = selection === "original details";
		let id: string | undefined;
		let preview: string | undefined;
		await using harness = await useHarness({
			extension: linkRemovingExtension({
				preserveDetails,
				observe: (spillId, text) => {
					id = spillId;
					preview = text;
				},
			}),
		});
		await harness.collect();
		const result = waitResult(harness.session);
		expect(id).toBeDefined();
		if (preview === undefined) throw new Error("The hook did not receive the spill preview");
		expect(preview).toContain(JOBS[0]!.marker);
		expect(resultText(result.content), "deliberate removal of the shared link failed to settle both jobs").toBe(
			preview,
		);
		await harness.settle();
		expectPushes(harness.session, 0);
		expect(await harness.journal.getArtifactPath(id!)).not.toBeNull();
		const meta = isRecord(result.details) ? result.details.meta : undefined;
		const truncation = isRecord(meta) ? meta.truncation : undefined;
		if (!isRecord(truncation)) throw new Error("The published preview lost its truncation metadata");
		if (preserveDetails) {
			expect(truncation.artifactId).toBe(id);
		} else {
			expect(truncation.artifactId, "tool-authored spill pointer escaped without its link").toBeUndefined();
			expect(truncation.totalBytes).toBeGreaterThan(1024);
		}
	},
);

it("cleans a spill saved after its deadline and leaves a reused id readable", async () => {
	await using harness = await useHarness({
		extension: api => {
			api.on("tool_call", event => {
				if (event.toolName === "wait") return { deadlineMs: 100 };
			});
		},
	});
	const oldStore = harness.journal.getArtifactManager()!;
	const writeStarted = Promise.withResolvers<string>();
	const allowWrite = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<{ id: string; bytes: string }>();
	const allocate = oldStore.allocatePath.bind(oldStore);
	using _storageGate = spyOn(oldStore, "allocatePath").mockImplementation(async toolType => {
		const target = await allocate(toolType);
		writeStarted.resolve(target.path);
		await allowWrite.promise;
		return target;
	});
	const save = harness.journal.saveArtifact.bind(harness.journal);
	using _observeSave = spyOn(harness.journal, "saveArtifact").mockImplementation(async (...args) => {
		const id = await save(...args);
		if (args[0] !== REUSED && id !== undefined) {
			const file = await writeStarted.promise;
			finished.resolve({ id, bytes: await Bun.file(file).text() });
		}
		return id;
	});
	let receipt: AgentToolContext["toolCallReceipt"];
	let cleanupFinished = false;
	let cleanup: Promise<void> | undefined;
	let restoreDiscard: (() => void) | undefined;
	using _restoreDiscard = { [Symbol.dispose]: () => restoreDiscard?.() };
	let waitSignal: AbortSignal | undefined;
	const execute = harness.wait.execute.bind(harness.wait);
	using _observe = spyOn(harness.wait, "execute").mockImplementation((id, args, signal, update, context) => {
		receipt = context?.toolCallReceipt;
		if (receipt) {
			const discard = receipt.discard.bind(receipt);
			const observer = spyOn(receipt, "discard").mockImplementation(() => {
				const pending = discard();
				cleanup ??= pending.then(() => {
					cleanupFinished = true;
				});
				return pending;
			});
			restoreDiscard = () => observer.mockRestore();
		}
		waitSignal = signal;
		return execute(id, args, signal, update, context);
	});
	const collecting = harness.collect();
	await Promise.race([
		writeStarted.promise,
		collecting.then(() => {
			throw new Error("The tool turn completed before it started the late spill");
		}),
	]);
	let newId: string | undefined;
	let earlyCleanup: boolean;
	try {
		await collecting;
		expect(waitSignal?.aborted, "the tool deadline did not pass while the spill was saving").toBe(true);
		expect(waitResult(harness.session).isError).toBe(true);
		expect(receipt?.closed ?? true).toBe(true);
		if (receipt) expect(cleanup, "the deadline never started production spill cleanup").toBeDefined();
		await harness.journal.newSession();
		newId = await harness.journal.saveArtifact(REUSED, "wait");
		await setImmediate();
		earlyCleanup = cleanupFinished;
	} finally {
		allowWrite.resolve();
		await collecting;
	}
	const late = await finished.promise;
	await cleanup;
	expect(late.bytes).toContain(JOBS[0]!.marker);
	expect(newId).toBe(late.id);
	const reusedPath = await harness.journal.getArtifactPath(late.id);
	expect(reusedPath, "discard deleted the reused id in the new conversation").not.toBeNull();
	expect(await Bun.file(reusedPath!).text()).toBe(REUSED);
	expect(earlyCleanup, "discard finished before the pending save settled").toBe(false);
	expect(await oldStore.getPath(late.id), "late spill survived in its original file store").toBeNull();
	expect(await fs.readdir(oldStore.dir)).toEqual([]);
});
