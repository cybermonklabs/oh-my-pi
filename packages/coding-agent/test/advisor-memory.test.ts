import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as settingRegistry from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	clearMemoryToolDeveloperInstructionsCache,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
	startMemoryStartupTask,
} from "@oh-my-pi/pi-coding-agent/memories";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { getAgentDir, isRecord, setAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { answer, gatewayModelsYml, mockGatewayFetch, textOf } from "./helpers/anthropic-gateway";

describe("advisor memory context", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		model = bundled;
	});

	afterAll(() => {
		authStorage.close();
	});

	let tempDir: TempDir;
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		try {
			await tempDir.remove();
		} catch {}
	});

	async function createAdvisedSession(
		backend: string,
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path()),
		options?: Pick<CreateAgentSessionOptions, "cwd" | "systemPrompt" | "model" | "modelRegistry" | "taskDepth">,
	): Promise<AgentSession> {
		const cwd = options?.cwd ?? tempDir.path();
		const settings = await Settings.loadIsolated({
			inMemory: true,
			cwd,
			agentDir: tempDir.path(),
			overrides: {
				"async.enabled": false,
				"advisor.enabled": true,
				"compaction.enabled": false,
				"memory.backend": backend,
				"memories.maxRolloutsPerStartup": 0,
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
				"mnemopi.autoRecall": false,
				"mnemopi.autoRetain": false,
			},
		});
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		await settings.reloadForCwd(cwd);
		const result = await createAgentSession({
			cwd,
			agentDir: tempDir.path(),
			sessionManager,
			agentRegistry: new AgentRegistry(),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: {
				rootPath: cwd,
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			},
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			...options,
		});
		return result.session;
	}

	it("injects the sharpshooter summary into main and advisor prompts without a recall tool", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const decision = "Keep storage project-scoped for advisor memory test.";
		const memoryFile = sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
		await fs.mkdir(memoryFile.slice(0, memoryFile.lastIndexOf("/")), { recursive: true });
		await Bun.write(memoryFile, `- ${decision}\n`);

		session = await createAdvisedSession("sharpshooter");
		// Primary path: the decision file lands in the main agent's system prompt.
		expect(session.agent.state.systemPrompt.join("\n")).toContain(decision);

		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		// Advisor path: same summary, wrapped as shared background knowledge.
		const advisorPrompt = advisor.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("<memory-context>");
		expect(advisorPrompt).toContain(decision);
		// Sharpshooter builds no recall tool, so the default roster stays read-only.
		expect(advisor.state.tools.map(tool => tool.name)).not.toContain("recall");
	});

	it("grants the default advisor roster a recall tool when the backend builds one", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		// Hindsight without apiUrl is inert at runtime but still builds the recall
		// tool (MemoryRecallTool.createIf gates on the setting alone), which is
		// exactly what the advisor roster filter consumes.
		session = await createAdvisedSession("hindsight");
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		const names = advisor.state.tools.map(tool => tool.name);
		expect(names).toContain("recall");
		// Default read-only investigative set is unchanged otherwise.
		expect(names).toContain("read");
		expect(names).not.toContain("retain");
		expect(names).not.toContain("edit");
	});

	it.each(["hindsight", "mnemopi"])("keeps in-memory advisor URL tools bound to the %s session", async backend => {
		tempDir = TempDir.createSync("@pi-advisor-memory-urls-");
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		try {
			const memoryRoot = getMemoryRoot(tempDir.path(), tempDir.path());
			await fs.mkdir(memoryRoot, { recursive: true });
			await Bun.write(`${memoryRoot}/memory_summary.md`, "Advisor project summary marker.\n");

			session = await createAdvisedSession(backend, SessionManager.inMemory(tempDir.path()));
			expect(session.sessionFile).toBeUndefined();
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected advisor agent to exist");
			const read = advisor.state.tools.find(tool => tool.name === "read");
			const grep = advisor.state.tools.find(tool => tool.name === "grep");
			const glob = advisor.state.tools.find(tool => tool.name === "glob");
			if (!read || !grep || !glob) throw new Error("Expected default advisor URL tools");

			const unavailableRoot = `active backend: ${backend}`;
			await expect(read.execute("advisor-root-read", { path: "memory://root" })).rejects.toThrow(unavailableRoot);
			await expect(
				grep.execute("advisor-root-grep", {
					path: "memory://root",
					pattern: "Advisor project summary marker",
				}),
			).rejects.toThrow(unavailableRoot);
			await expect(glob.execute("advisor-root-glob", { path: "memory://root" })).rejects.toThrow(unavailableRoot);
			await expect(glob.execute("advisor-root-glob", { path: "memory://root/*.md" })).rejects.toThrow(
				unavailableRoot,
			);

			if (backend === "mnemopi") {
				for (let attempt = 0; !session.getMnemopiSessionState() && attempt < 100; attempt++) {
					await Bun.sleep(10);
				}
				const id = session.getMnemopiSessionState()?.rememberInScope("Advisor scoped memory marker.");
				if (!id) throw new Error("Expected a stored memory id");
				const row = await read.execute("advisor-memory-read", { path: `memory://${id}` });
				expect(JSON.stringify(row.content)).toContain("Advisor scoped memory marker.");
				const match = await grep.execute("advisor-memory-grep", {
					path: `memory://${id}`,
					pattern: "Advisor scoped memory marker",
				});
				expect(JSON.stringify(match.content)).toContain("Advisor scoped memory marker.");
			} else {
				await expect(read.execute("advisor-memory-read", { path: "memory://some-id" })).rejects.toThrow(
					"Hindsight memories are not addressable via memory://",
				);
			}
		} finally {
			await session?.dispose();
			session = undefined;
			setAgentDir(previousAgentDir);
		}
	});

	async function memoryCommand(live: AgentSession, command: string): Promise<string[]> {
		const output: string[] = [];
		const result = await executeAcpBuiltinSlashCommand(command, {
			session: live,
			sessionManager: live.sessionManager,
			settings: live.settings,
			cwd: live.sessionManager.getCwd(),
			output: text => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});
		expect(result).toEqual({ consumed: true });
		return output;
	}

	async function gatewayModelOptions(): Promise<{ model: Model; modelRegistry: ModelRegistry }> {
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		return { model, modelRegistry };
	}

	it("a memory clear during the startup render stays cleared on the next request", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const gateway = mockGatewayFetch(turn => answer(turn));
		try {
			const old = "Memory from before consolidation";
			const fresh = "Memory from the startup consolidation";
			const summary = `${getMemoryRoot(tempDir.path(), tempDir.path())}/memory_summary.md`;
			await Bun.write(summary, old);
			let clear: Promise<string[]> | undefined;
			session = await createAdvisedSession("local", undefined, {
				...(await gatewayModelOptions()),
				systemPrompt: blocks => {
					if (session && !clear && blocks.some(block => block.includes(fresh))) {
						clear = memoryCommand(session, "/memory clear");
					}
					return blocks;
				},
			});
			await session.settleMemoryBackend();
			session.cancelLocalMemoryStartup();
			expect(session.agent.state.systemPrompt.join("\n")).toContain(old);
			expect(session.getAdvisorAgent()?.state.systemPrompt.join("\n")).toContain(old);

			await Bun.write(summary, fresh);
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				session,
				tempDir.path(),
				tempDir.path(),
				session.settings,
			);
			expect(await clear).toEqual(["Memory cleared."]);
			expect(await memoryCommand(session, "/memory view")).toEqual(["Memory payload is empty."]);
			await session.prompt("What should I do next?");
			const request = gateway.requests.at(-1);
			if (!request) throw new Error("Expected a provider request");
			session.setAdvisorEnabled(false);
			session.setAdvisorEnabled(true);
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected an advisor");
			const carriesMemory = (prompt: string) =>
				/\bMemory from (before consolidation|the startup consolidation)\b/.test(prompt);
			expect({
				base: carriesMemory(session.agent.state.systemPrompt.join("\n")),
				advisor: carriesMemory(advisor.state.systemPrompt.join("\n")),
				wire: carriesMemory(textOf(request.system)),
			}).toEqual({ base: false, advisor: false, wire: false });
		} finally {
			gateway.restore();
		}
	});

	it.each(["same", "different"] as const)(
		"a second session clears the %s project during startup adoption",
		async scope => {
			tempDir = TempDir.createSync("@pi-advisor-memory-");
			const gateway = mockGatewayFetch(turn => answer(turn));
			const cwd = tempDir.path();
			const old = "Memory from before the startup";
			const fresh = "Memory read before the other session clears";
			const summary = path.join(getMemoryRoot(cwd, cwd), "memory_summary.md");
			const rendered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let clearingSession: AgentSession | undefined;
			try {
				await Bun.write(summary, old);
				const models = await gatewayModelOptions();
				const live = await createAdvisedSession("local", undefined, models);
				session = live;
				await live.settleMemoryBackend();
				live.cancelLocalMemoryStartup();
				await live.runToolRegistryMutation(async () => {});
				expect((await memoryCommand(live, "/memory view")).join("\n")).toContain(old);

				const clearCwd = scope === "same" ? cwd : path.join(cwd, "other-project");
				await fs.mkdir(clearCwd, { recursive: true });
				const clearSummary = path.join(getMemoryRoot(cwd, clearCwd), "memory_summary.md");
				if (scope === "different") await Bun.write(clearSummary, "The other project's memory");
				clearingSession = await createAdvisedSession("local", SessionManager.create(clearCwd, cwd), {
					...models,
					cwd: clearCwd,
				});
				await clearingSession.settleMemoryBackend();
				clearingSession.cancelLocalMemoryStartup();

				const track = settingRegistry.trackSettingsReads;
				const spy = vi.spyOn(settingRegistry, "trackSettingsReads").mockImplementation(async (settings, render) => {
					const result = await track(settings, render);
					const blocks = isRecord(result.value) ? result.value.systemPrompt : undefined;
					if (Array.isArray(blocks) && blocks.some(block => typeof block === "string" && block.includes(fresh))) {
						rendered.resolve();
						await release.promise;
					}
					return result;
				});
				await Bun.write(summary, fresh);
				const adoption = refreshMemoryToolDeveloperInstructionsCacheAfterStartup(live, cwd, cwd, live.settings);
				try {
					await withTimeout(rendered.promise, 5000, "the first session to render fresh memory");
					expect(await memoryCommand(clearingSession, "/memory clear")).toEqual(["Memory cleared."]);
					expect(await Bun.file(clearSummary).exists()).toBe(false);
				} finally {
					release.resolve();
					await adoption;
					spy.mockRestore();
				}

				await live.prompt("What should I do next?");
				const request = gateway.requests.at(-1);
				if (!request) throw new Error("Expected a provider request");
				live.setAdvisorEnabled(false);
				live.setAdvisorEnabled(true);
				const advisor = live.getAdvisorAgent();
				if (!advisor) throw new Error("Expected a rebuilt advisor");
				const adopted = scope === "different";
				expect({
					file: await Bun.file(summary).exists(),
					base: live.agent.state.systemPrompt.join("\n").includes(fresh),
					wire: textOf(request.system).includes(fresh),
					view: (await memoryCommand(live, "/memory view")).join("\n").includes(fresh),
					advisor: advisor.state.systemPrompt.join("\n").includes(fresh),
				}).toEqual({ file: adopted, base: adopted, wire: adopted, view: adopted, advisor: adopted });
			} finally {
				await clearingSession?.dispose();
				gateway.restore();
			}
		},
	);

	it("memory view inside the SDK prompt callback reads committed memory", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const cwd = tempDir.path();
		const old = "Memory from before the startup";
		const fresh = "Memory the callback leaves out";
		const summary = path.join(getMemoryRoot(cwd, cwd), "memory_summary.md");
		await Bun.write(summary, old);
		const other = await createAdvisedSession("local");
		try {
			await other.settleMemoryBackend();
			other.cancelLocalMemoryStartup();
			let views: Promise<string[][]> | undefined;
			const live = await createAdvisedSession("local", undefined, {
				systemPrompt: blocks => {
					const active = session;
					if (!active || !blocks.some(block => block.includes(fresh))) return blocks;
					views ??= Promise.all([memoryCommand(active, "/memory view"), memoryCommand(other, "/memory view")]);
					return blocks.map(block => block.replace(fresh, old));
				},
			});
			session = live;
			await live.settleMemoryBackend();
			live.cancelLocalMemoryStartup();
			expect((await memoryCommand(live, "/memory view")).join("\n")).toContain(old);
			expect((await memoryCommand(other, "/memory view")).join("\n")).toContain(old);
			await Bun.write(summary, fresh);
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(live, cwd, cwd, live.settings);

			if (!views) throw new Error("Expected the startup callback to read both memory views");
			const [during, duringOther] = await views;
			expect({
				during: during.join("\n").includes(fresh),
				duringOther: duringOther.join("\n").includes(fresh),
				after: (await memoryCommand(live, "/memory view")).join("\n").includes(fresh),
				base: live.agent.state.systemPrompt.join("\n").includes(fresh),
			}).toEqual({ during: false, duringOther: false, after: false, base: false });
		} finally {
			await other.dispose();
		}
	});

	it.each(["cancelled", "finished without adoption"] as const)(
		"an inherited refresh cannot render memory after the startup is %s",
		async outcome => {
			tempDir = TempDir.createSync("@pi-advisor-memory-");
			const gateway = mockGatewayFetch(turn => answer(turn));
			const release = Promise.withResolvers<void>();
			const ended = Promise.withResolvers<void>();
			let delayedRefresh: Promise<void> | undefined;
			try {
				const old = "Memory from before the background startup";
				const fresh = "Unadopted background startup memory";
				const cwd = tempDir.path();
				const summary = `${getMemoryRoot(cwd, cwd)}/memory_summary.md`;
				await Bun.write(summary, old);
				const models = await gatewayModelOptions();
				const live = await createAdvisedSession("local", undefined, {
					...models,
					systemPrompt: blocks => {
						const active = session;
						if (!active || delayedRefresh || !blocks.some(block => block.includes(fresh))) return blocks;
						if (outcome === "cancelled") active.cancelLocalMemoryStartup();
						delayedRefresh = release.promise.then(() => active.refreshBaseSystemPrompt());
						return outcome === "cancelled" ? blocks : blocks.map(block => block.replace(fresh, old));
					},
				});
				session = live;
				await live.settleMemoryBackend();
				live.cancelLocalMemoryStartup();
				await live.runToolRegistryMutation(async () => {});
				expect((await memoryCommand(live, "/memory view")).join("\n")).toContain(old);
				const endStartup = live.endLocalMemoryStartup.bind(live);
				const endSpy = vi.spyOn(live, "endLocalMemoryStartup").mockImplementation(signal => {
					endStartup(signal);
					if (delayedRefresh) ended.resolve();
				});
				try {
					await Bun.write(summary, fresh);
					startMemoryStartupTask({
						session: live,
						settings: live.settings,
						...models,
						agentDir: cwd,
						taskDepth: 0,
					});
					await withTimeout(ended.promise, 5000, "the background startup's completion");
				} finally {
					endSpy.mockRestore();
					release.resolve();
					await delayedRefresh;
				}

				await live.prompt("What should I do next?");
				const request = gateway.requests.at(-1);
				if (!request) throw new Error("Expected a provider request");
				live.setAdvisorEnabled(false);
				live.setAdvisorEnabled(true);
				const advisor = live.getAdvisorAgent();
				if (!advisor) throw new Error("Expected a rebuilt advisor");
				const hasFresh = (prompt: string) => prompt.includes(fresh);
				expect({
					baseFresh: hasFresh(live.agent.state.systemPrompt.join("\n")),
					wireFresh: hasFresh(textOf(request.system)),
					viewFresh: hasFresh((await memoryCommand(live, "/memory view")).join("\n")),
					advisorFresh: hasFresh(advisor.state.systemPrompt.join("\n")),
				}).toEqual({ baseFresh: false, wireFresh: false, viewFresh: false, advisorFresh: false });
			} finally {
				gateway.restore();
			}
		},
	);

	it.each(["startup cancellation", "the startup's own commit"] as const)(
		"isolates an in-flight SDK refresh through %s",
		async outcome => {
			tempDir = TempDir.createSync("@pi-advisor-memory-");
			const gateway = mockGatewayFetch(turn => answer(turn));
			const releaseStartup = Promise.withResolvers<void>();
			const refreshRendered = Promise.withResolvers<void>();
			const releaseRefresh = Promise.withResolvers<void>();
			const startupEnded = Promise.withResolvers<void>();
			const old = "Memory from before the startup";
			const fresh = "Memory offered by the startup's own render";
			const cancel = outcome === "startup cancellation";
			const nestedOverride = ["The nested refresh omits memory."];
			const cwd = tempDir.path();
			const summary = `${getMemoryRoot(cwd, cwd)}/memory_summary.md`;
			let startupBlocks: string[] | undefined;
			let nestedBlocks: string[] | undefined;
			let nestedSawFresh: boolean | undefined;
			let nestedRefresh: Promise<void> | undefined;
			try {
				await Bun.write(summary, old);
				const models = await gatewayModelOptions();
				const live = await createAdvisedSession("local", undefined, {
					...models,
					systemPrompt: blocks => {
						const active = session;
						const hasFresh = blocks.some(block => block.includes(fresh));
						if (active && !startupBlocks && hasFresh) {
							startupBlocks = blocks;
							nestedRefresh = active.refreshBaseSystemPrompt();
						} else if (startupBlocks && !nestedBlocks) {
							nestedSawFresh = hasFresh;
							nestedBlocks = cancel ? blocks : nestedOverride;
							return nestedBlocks;
						}
						return blocks;
					},
				});
				session = live;
				await live.settleMemoryBackend();
				live.cancelLocalMemoryStartup();
				await live.runToolRegistryMutation(async () => {});
				expect((await memoryCommand(live, "/memory view")).join("\n")).toContain(old);

				const track = settingRegistry.trackSettingsReads;
				const trackSpy = vi
					.spyOn(settingRegistry, "trackSettingsReads")
					.mockImplementation(async (settings, render) => {
						const result = await track(settings, render);
						const blocks = isRecord(result.value) ? result.value.systemPrompt : undefined;
						if (startupBlocks && blocks === startupBlocks) {
							await releaseStartup.promise;
						} else if (nestedBlocks && blocks === nestedBlocks) {
							refreshRendered.resolve();
							await releaseRefresh.promise;
						}
						return result;
					});
				const end = live.endLocalMemoryStartup.bind(live);
				const endSpy = vi.spyOn(live, "endLocalMemoryStartup").mockImplementation(signal => {
					end(signal);
					if (nestedRefresh) startupEnded.resolve();
				});
				try {
					await Bun.write(summary, fresh);
					startMemoryStartupTask({
						session: live,
						settings: live.settings,
						...models,
						agentDir: cwd,
						taskDepth: 0,
					});
					await withTimeout(refreshRendered.promise, 5000, "the nested refresh to finish rendering");
					expect(nestedSawFresh).toBe(false);
					if (cancel) live.cancelLocalMemoryStartup();
					releaseStartup.resolve();
					await withTimeout(startupEnded.promise, 5000, "the startup to end");
				} finally {
					releaseStartup.resolve();
					releaseRefresh.resolve();
					await nestedRefresh;
					trackSpy.mockRestore();
					endSpy.mockRestore();
				}

				await live.prompt("What should I do next?");
				const request = gateway.requests.at(-1);
				if (!request) throw new Error("Expected a provider request");
				live.setAdvisorEnabled(false);
				live.setAdvisorEnabled(true);
				const advisor = live.getAdvisorAgent();
				if (!advisor) throw new Error("Expected a rebuilt advisor");
				const memory = (prompt: string) =>
					prompt.includes(fresh) ? "fresh" : prompt.includes(old) ? "old" : "empty";
				const expected = cancel ? "old" : "fresh";
				expect({
					base: memory(live.agent.state.systemPrompt.join("\n")),
					wire: memory(textOf(request.system)),
					view: memory((await memoryCommand(live, "/memory view")).join("\n")),
					advisor: memory(advisor.state.systemPrompt.join("\n")),
				}).toEqual({ base: expected, wire: expected, view: expected, advisor: expected });
			} finally {
				gateway.restore();
			}
		},
	);

	it.each([
		"unchanged",
		"blank line",
		"split blocks",
		"reversed blocks",
		"duplicated block",
		"empty snapshot",
		"subagent",
	] as const)("startup memory follows the formatted SDK prompt with %s", async format => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const gateway = mockGatewayFetch(turn => answer(turn));
		const startup = vi.spyOn(AgentSession.prototype, "beginLocalMemoryStartup");
		try {
			const old = "Memory from before the startup";
			const fresh = "Memory consolidated by the startup";
			const cwd = tempDir.path();
			const summary = `${getMemoryRoot(cwd, cwd)}/memory_summary.md`;
			const boundary = "Memory summary:\n";
			await Bun.write(summary, old);
			const live = await createAdvisedSession("local", undefined, {
				...(await gatewayModelOptions()),
				taskDepth: format === "subagent" ? 1 : 0,
				systemPrompt: blocks => {
					if (format === "blank line") return blocks.map(block => block.replace(boundary, `${boundary}\n`));
					if (format === "split blocks") {
						return blocks.flatMap(block => {
							const offset = block.indexOf(boundary);
							if (offset < 0) return [block];
							const split = offset + boundary.length;
							return [block.slice(0, split), block.slice(split)];
						});
					}
					if (format === "reversed blocks") return blocks.toReversed();
					if (format === "duplicated block")
						return blocks.flatMap(block => (block.includes(boundary) ? [block, block] : [block]));
					if (format === "subagent") return ["Subagent instructions", ...blocks];
					return blocks;
				},
			});
			session = live;
			await live.settleMemoryBackend();
			if (format === "subagent") expect(startup).not.toHaveBeenCalled();
			live.cancelLocalMemoryStartup();
			expect((await memoryCommand(live, "/memory view")).join("\n")).toContain(old);

			await Bun.write(summary, format === "empty snapshot" ? "" : fresh);
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(live, cwd, cwd, live.settings);
			await live.prompt("What should I do next?");
			const request = gateway.requests.at(-1);
			if (!request) throw new Error("Expected a provider request");
			live.setAdvisorEnabled(false);
			live.setAdvisorEnabled(true);
			const advisor = live.getAdvisorAgent();
			if (!advisor) throw new Error("Expected a rebuilt advisor");
			const memory = (prompt: string) => (prompt.includes(fresh) ? "fresh" : prompt.includes(old) ? "old" : "empty");
			const expected = format === "empty snapshot" ? "empty" : "fresh";
			expect({
				base: memory(live.agent.state.systemPrompt.join("\n")),
				wire: memory(textOf(request.system)),
				view: memory((await memoryCommand(live, "/memory view")).join("\n")),
				advisor: memory(advisor.state.systemPrompt.join("\n")),
			}).toEqual({ base: expected, wire: expected, view: expected, advisor: expected });
		} finally {
			startup.mockRestore();
			gateway.restore();
		}
	});

	it("does not publish the unconditional fact when the SDK prompt makes it conditional", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const gateway = mockGatewayFetch(turn => answer(turn));
		try {
			const cwd = tempDir.path();
			const old = "Deploy to beta";
			const fresh = "Deploy to alpha";
			const conditional = "Deploy to alpha only after approval";
			const summary = path.join(getMemoryRoot(cwd, cwd), "memory_summary.md");
			await Bun.write(summary, old);
			session = await createAdvisedSession("local", undefined, {
				...(await gatewayModelOptions()),
				systemPrompt: blocks => blocks.map(block => block.replace(fresh, conditional)),
			});
			await session.settleMemoryBackend();
			session.cancelLocalMemoryStartup();
			expect((await memoryCommand(session, "/memory view")).join("\n")).toContain(old);
			await Bun.write(summary, fresh);
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(session, cwd, cwd, session.settings);
			await session.prompt("Where should I deploy?");
			const request = gateway.requests.at(-1);
			if (!request) throw new Error("Expected a provider request");
			session.setAdvisorEnabled(false);
			session.setAdvisorEnabled(true);
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected a rebuilt advisor");
			const memory = (text: string) =>
				text.includes(conditional)
					? "conditional"
					: text.includes(fresh)
						? "unconditional"
						: text.includes(old)
							? "old"
							: "empty";
			expect({
				base: memory(session.agent.state.systemPrompt.join("\n")),
				wire: memory(textOf(request.system)),
				view: memory((await memoryCommand(session, "/memory view")).join("\n")),
				advisor: memory(advisor.state.systemPrompt.join("\n")),
			}).toEqual({ base: "conditional", wire: "conditional", view: "old", advisor: "old" });
		} finally {
			gateway.restore();
		}
	});

	it.each([false, true])("publishes startup memory only if the SDK prompt includes it (%s)", async includesMemory => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const old = "Memory from before the startup";
		const fresh = "Memory consolidated by the startup";
		const summary = `${getMemoryRoot(tempDir.path(), tempDir.path())}/memory_summary.md`;
		await Bun.write(summary, old);
		session = await createAdvisedSession("local", undefined, {
			systemPrompt: blocks => (includesMemory ? blocks : blocks.map(block => block.replace(fresh, old))),
		});
		await session.settleMemoryBackend();
		session.cancelLocalMemoryStartup();
		expect((await memoryCommand(session, "/memory view")).join("\n")).toContain(old);

		await Bun.write(summary, fresh);
		await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
			session,
			tempDir.path(),
			tempDir.path(),
			session.settings,
		);
		session.setAdvisorEnabled(false);
		session.setAdvisorEnabled(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected a rebuilt advisor");
		expect({
			base: session.agent.state.systemPrompt.some(block => block.includes(fresh)),
			view: (await memoryCommand(session, "/memory view")).some(block => block.includes(fresh)),
			advisor: advisor.state.systemPrompt.some(block => block.includes(fresh)),
		}).toEqual({ base: includesMemory, view: includesMemory, advisor: includesMemory });
	});

	it("does not publish startup memory when a rebuild retains a restored base", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		try {
			const old = "Memory stored with the answered branch";
			const fresh = "Memory in the newer startup render";
			const summary = `${getMemoryRoot(tempDir.path(), tempDir.path())}/memory_summary.md`;
			const models = await gatewayModelOptions();
			await Bun.write(summary, old);
			session = await createAdvisedSession("local", undefined, models);
			await session.prompt("first request");
			const manager = session.sessionManager;
			const user = manager.getBranchView().find(entry => entry.type === "message" && entry.message.role === "user");
			const leaf = manager.getLeafId();
			const file = manager.getSessionFile();
			const oldAdvisor = session.getAdvisorAgent()?.state.systemPrompt.find(block => block.includes(old));
			if (!user || !leaf || !file || !oldAdvisor) throw new Error("Expected an answered branch and its advisor");
			await session.dispose();

			await Bun.write(summary, fresh);
			session = await createAdvisedSession("local", await SessionManager.open(file), models);
			await session.settleMemoryBackend();
			session.cancelLocalMemoryStartup();
			await session.applyPendingPrompt("restore the answered branch");
			expect(session.agent.state.systemPrompt.join("\n")).toContain(old);
			expect(session.withheldPromptBuild?.join("\n")).toContain(fresh);
			await session.navigateTree(user.id);
			// Start the adoption with the cache and advisor still carrying the restored base's memory.
			await Bun.write(summary, old);
			clearMemoryToolDeveloperInstructionsCache(session);
			expect((await memoryCommand(session, "/memory view")).join("\n")).toContain(old);
			session.setAdvisorMemoryPrompt(oldAdvisor);
			await Bun.write(summary, fresh);

			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				session,
				tempDir.path(),
				tempDir.path(),
				session.settings,
			);
			await session.navigateTree(leaf);
			await session.prompt("continue the answered branch");
			const request = gateway.requests.at(-1);
			if (!request || gateway.requests.length < 2) throw new Error("Expected a request from the resumed session");
			session.setAdvisorEnabled(false);
			session.setAdvisorEnabled(true);
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected a rebuilt advisor");
			const carries = (prompt: string) => ({ old: prompt.includes(old), fresh: prompt.includes(fresh) });
			expect({
				base: carries(session.agent.state.systemPrompt.join("\n")),
				wire: carries(textOf(request.system)),
				view: carries((await memoryCommand(session, "/memory view")).join("\n")),
				advisor: carries(advisor.state.systemPrompt.join("\n")),
			}).toEqual({
				base: { old: true, fresh: false },
				wire: { old: true, fresh: false },
				view: { old: true, fresh: false },
				advisor: { old: true, fresh: false },
			});
		} finally {
			gateway.restore();
		}
	});

	it("publishes without a prompt renderer only while the host is live", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		session = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Host prompt"] } }),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "memory.backend": "local" }),
			modelRegistry,
		});
		const publications: string[][] = [];
		const onCommit = () => publications.push(session?.agent.state.systemPrompt ?? []);
		await session.refreshBaseSystemPrompt(undefined, { onCommit });
		expect(publications).toEqual([["Host prompt"]]);
		await session.dispose();
		await session.refreshBaseSystemPrompt(undefined, { onCommit });
		expect(publications).toEqual([["Host prompt"]]);
	});

	it("does not publish a rebuild queued behind stored prompt application", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		try {
			const models = await gatewayModelOptions();
			const summary = `${getMemoryRoot(tempDir.path(), tempDir.path())}/memory_summary.md`;
			await Bun.write(summary, "Stored memory");
			session = await createAdvisedSession("local", undefined, models);
			await session.prompt("first request");
			const manager = session.sessionManager;
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			// Put the stored prompt before the history cut of a partial open.
			for (let index = 0; index < 320; index++) {
				manager.appendMessage({ role: "user", content: "x".repeat(4096), timestamp: Date.now() });
			}
			const keep = manager.appendMessage({ role: "user", content: "keep this request", timestamp: Date.now() });
			manager.appendCompaction("summary of the earlier turns", undefined, keep, 1000);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			await session.prompt("after the compaction");
			await session.dispose();

			await Bun.write(summary, "Newer memory");
			session = await createAdvisedSession("local", await SessionManager.open(file), models);
			expect(session.awaitsStoredPrompt).toBe(true);
			let published = 0;
			await session.refreshBaseSystemPrompt(undefined, {
				onCommit: () => {
					published += 1;
				},
			});
			expect(published).toBe(0);
			await session.applyPendingPrompt("read the stored prompt");
			expect(session.agent.state.systemPrompt.join("\n")).toContain("Stored memory");
			expect(published).toBe(0);
		} finally {
			gateway.restore();
		}
	});

	it("publishes a base prompt rebuild's state only when that rebuild commits", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		session = await createAdvisedSession("local");
		let published = 0;
		const onCommit = () => {
			published += 1;
		};
		// A rebuild that renders nothing — here a disposed session — leaves the session carrying no render of
		// it, so the state that belongs to that render (the memory startup's summary, the advisors' memory
		// block) stays as it was.
		await session.dispose();
		await session.refreshBaseSystemPrompt(undefined, { onCommit });
		expect(published).toBe(0);
		// The control: the same rebuild on a live session commits, and publishes.
		session = await createAdvisedSession("local");
		await session.refreshBaseSystemPrompt(undefined, { onCommit });
		expect(published).toBe(1);
	});
});
