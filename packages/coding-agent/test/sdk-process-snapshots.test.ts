import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { reset as resetCapabilities } from "@oh-my-pi/pi-coding-agent/capability";
import { type Rule, resetActiveRulesForTests, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type ExtensionFactory, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	LocalProtocolHandler,
	type LocalProtocolOptions,
} from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import * as mcp from "@oh-my-pi/pi-coding-agent/mcp";
import { type MCPLoadResult, MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { resetProcessSnapshotsForTests } from "@oh-my-pi/pi-coding-agent/session/process-snapshots";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __saveDirsForTests, removeSyncWithRetries, Snowflake, setAgentDir } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function skill(name: string): Skill {
	return {
		name,
		description: `${name} skill`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: "test",
	};
}

function rule(name: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `# ${name}`,
		description: `${name} rule`,
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

/** What `skill://` and `rule://` complete for a caller that names no session. */
interface Completions {
	skills: string[];
	rules: string[];
}

/** The `skill://` and `rule://` completions of a caller that names no session, such as the TUI's autocomplete. */
async function unscoped(): Promise<Completions> {
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
	};
}

/** A `local://` mapping whose session id is `name`, so a case reads which mapping a caller resolves. */
function localOptions(name: string): LocalProtocolOptions {
	return { getArtifactsDir: () => `/artifacts/${name}`, getSessionId: () => name };
}

const mcpNames = new WeakMap<object, string>();
function mcpManager(name: string): MCPManager {
	const manager = new MCPManager(`/mcp/${name}`);
	mcpNames.set(manager, name);
	return manager;
}

/** Session options that bring a `local://` mapping and an MCP manager made for `name`. */
function handles(name: string): Partial<CreateAgentSessionOptions> {
	return { localProtocolOptions: localOptions(name), mcpManager: mcpManager(name), enableMCP: true };
}

interface Handles {
	local: string | null;
	mcp: string | null;
}

/** The `local://` mapping and MCP manager of a caller that names no session, such as a TUI hyperlink or `mcp://`. */
function unscopedHandles(): Handles {
	const manager = MCPManager.instance();
	return {
		local: LocalProtocolHandler.resolveOptions()?.getSessionId?.() ?? null,
		mcp: manager ? (mcpNames.get(manager) ?? "unnamed") : null,
	};
}

describe("skill:// and rule:// lists a top-level session publishes", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const before = { skills: ["before"], rules: ["before"] };
	let restoreDirs: (() => void) | undefined;
	let originalClaudeConfigDir: string | undefined;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		registerMockApi("test/sdk-process-snapshots");
	});

	afterAll(() => {
		unregisterCustomApis("test/sdk-process-snapshots");
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		// An earlier test file in the same process may have left a session undisposed.
		resetProcessSnapshotsForTests();
		// Keep the developer's own skills out of the sessions that discover theirs.
		const home = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-home-${Snowflake.next()}-`));
		tempDirs.push(home);
		spyOn(os, "homedir").mockReturnValue(home);
		restoreDirs = __saveDirsForTests();
		setAgentDir(path.join(home, ".omp", "agent"));
		originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
		setActiveSkills([skill("before")]);
		setActiveRules([rule("before")]);
		LocalProtocolHandler.setOverride(localOptions("before"));
	});

	afterEach(async () => {
		try {
			for (const session of live.splice(0)) await session.dispose();
			await AgentLifecycleManager.global().dispose();
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
			vi.restoreAllMocks();
			restoreDirs?.();
			if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
			resetProcessSnapshotsForTests();
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
			LocalProtocolHandler.resetOverrideForTests();
			MCPManager.resetForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	});

	/** Starts a top-level session whose own skill and rule are `<name>-skill` and `<name>-rule`. */
	async function open(name: string, options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: path.join(tempDir, "agent"),
			modelRegistry,
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(cwd),
			skills: [skill(`${name}-skill`)],
			rules: [rule(`${name}-rule`)],
			toolNames: [],
			agentId: name,
			agentDisplayName: name,
			...options,
		});
		live.push(session);
		return session;
	}

	async function end(session: AgentSession): Promise<void> {
		live.splice(live.indexOf(session), 1);
		await session.dispose();
	}

	it.each([
		{
			failure: "is replaced after taking its agent id",
			error: 'Agent "late" was replaced during session initialization.',
			options: (): Partial<CreateAgentSessionOptions> => {
				const agentRegistry = new AgentRegistry();
				spyOn(agentRegistry, "attachSession").mockReturnValue(false);
				return { agentRegistry };
			},
		},
		{
			failure: "fails its initial system prompt build after taking its agent id",
			error: "prompt refused",
			options: (): Partial<CreateAgentSessionOptions> => ({
				systemPrompt: () => {
					throw new Error("prompt refused");
				},
			}),
		},
		{
			failure: "is refused its agent id",
			error: 'Agent "late" is already owned by another session generation.',
			options: (): Partial<CreateAgentSessionOptions> => {
				// A revival whose parked generation another registration replaced.
				const agentRegistry = new AgentRegistry();
				const parked = { id: "late", displayName: "late", kind: "main", session: null, status: "parked" } as const;
				const expectedAgentRef = agentRegistry.register(parked);
				agentRegistry.register(parked);
				return { agentRegistry, expectedAgentRef };
			},
		},
	])(
		"keeps the live session's lists, local:// mapping and MCP manager when a later startup $failure",
		async ({ error, options }) => {
			await open("host", handles("host"));
			const seenWhileStarting: Handles[] = [];
			const record: ExtensionFactory = () => void seenWhileStarting.push(unscopedHandles());

			await expect(open("late", { ...handles("late"), ...options(), extensions: [record] })).rejects.toThrow(error);

			expect(seenWhileStarting).toEqual([{ local: "late", mcp: "late" }]);
			expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
			expect(unscopedHandles()).toEqual({ local: "host", mcp: "host" });
		},
	);

	it("hands the lists, local:// mapping and MCP manager back to the earlier session when the newer one ends", async () => {
		const first = await open("first", handles("first"));
		const second = await open("second", handles("second"));
		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
		expect(unscopedHandles()).toEqual({ local: "second", mcp: "second" });

		await end(second);
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
		expect(unscopedHandles()).toEqual({ local: "first", mcp: "first" });

		await end(first);
		expect(await unscoped()).toEqual(before);
		expect(unscopedHandles()).toEqual({ local: "before", mcp: null });
	});

	it("lets the only session's shutdown hooks resolve its own rules", async () => {
		let seen: string | undefined;
		const session = await open("only", {
			extensions: [
				api => {
					api.on("session_shutdown", async () => {
						seen = await InternalUrlRouter.instance()
							.resolve("rule://only-rule")
							.then(
								resource => String(resource.content),
								(error: Error) => error.message,
							);
					});
				},
			],
		});

		await end(session);

		expect(seen).toBe("# only-rule");
		expect(await unscoped()).toEqual(before);
	});

	it("lets a startup that fails after taking its agent id run its shutdown hooks on its own lists", async () => {
		await open("host");
		let seen: string | undefined;
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);

		await expect(
			open("late", {
				agentRegistry,
				extensions: [
					api => {
						api.on("session_shutdown", async () => {
							seen = await InternalUrlRouter.instance()
								.resolve("rule://late-rule")
								.then(
									resource => String(resource.content),
									(error: Error) => error.message,
								);
						});
					},
				],
			}),
		).rejects.toThrow('Agent "late" was replaced during session initialization.');

		expect(seen).toBe("# late-rule");
		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("hands the lists back when a disposer throws after disposal began", async () => {
		await open("first");
		const second = await open("second");
		second.addDisposer(() => {
			throw new Error("disposer failed");
		});

		await expect(second.dispose()).rejects.toThrow("disposer failed");

		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("keeps a session's lists while it lives on after a refused disposal", async () => {
		await open("first");
		const second = await open("second");
		// `beginDispose` refuses while a project move has frozen the session's writes.
		spyOn(second, "beginDispose").mockImplementationOnce(() => {
			throw new Error("writes are frozen");
		});

		await expect(second.dispose()).rejects.toThrow("writes are frozen");
		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });

		await end(second);
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("keeps the newer session's lists when an older session rebuilds its prompt", async () => {
		const first = await open("first");
		await open("second");

		await first.proposeHeadRefresh();

		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
	});

	it("keeps the newer session's lists when an older session reloads its skills", async () => {
		// Without explicit skills the session discovers them, so its reload finds a skill written after it started.
		const first = await open("first", { skills: undefined });
		const second = await open("second");
		const skillDir = path.join(first.sessionManager.getCwd(), ".omp", "skills", "first-reloaded");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(
			path.join(skillDir, "SKILL.md"),
			"---\nname: first-reloaded\ndescription: reloaded\n---\nbody\n",
		);

		await first.refreshSkills();

		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });

		await end(second);
		expect((await unscoped()).skills).toEqual(["first-reloaded"]);
	});

	it("keeps a rule list and a local:// override set outside the sessions when the session that held them ends", async () => {
		// A worker thread mirrors its host's rules with `setActiveRules` while a session there holds the lists; a host
		// installs its own `local://` override.
		const session = await open("worker", handles("worker"));
		setActiveRules([rule("mirrored")]);
		LocalProtocolHandler.setOverride(localOptions("direct"));

		await end(session);

		expect(await unscoped()).toEqual({ skills: ["before"], rules: ["mirrored"] });
		expect(unscopedHandles().local).toBe("direct");
	});

	it("lets a starting session's own extension factory resolve its lists, local:// mapping and MCP manager while another session holds them", async () => {
		await open("host", handles("host"));
		const seen: { rule?: string; skills?: string[]; handles?: Handles } = {};
		// An SDK extension factory runs before its session holds its agent id, and names no session.
		const factory: ExtensionFactory = async () => {
			seen.rule = await InternalUrlRouter.instance()
				.resolve("rule://starting-rule")
				.then(
					resource => String(resource.content),
					(error: Error) => error.message,
				);
			seen.skills = (await new SkillProtocolHandler().complete()).map(entry => entry.value);
			seen.handles = unscopedHandles();
		};

		await open("starting", { ...handles("starting"), extensions: [factory] });

		expect(seen).toEqual({
			rule: "# starting-rule",
			skills: ["starting-skill"],
			handles: { local: "starting", mcp: "starting" },
		});
	});

	it("lets a session started inside another session's factory read its own lists once it holds them", async () => {
		await open("host");
		let seenByInnerPrompt: Promise<Completions> | undefined;
		const factory: ExtensionFactory = async () => {
			await open("inner", {
				// The initial build runs after the inner session holds its lists.
				systemPrompt: defaultPrompt => {
					seenByInnerPrompt ??= unscoped();
					return defaultPrompt;
				},
			});
		};

		await open("outer", { extensions: [factory] });

		expect(await seenByInnerPrompt).toEqual({ skills: ["inner-skill"], rules: ["inner-rule"] });
	});

	it("does not keep a starting session's lists for work a file extension leaves running while the next loads", async () => {
		await open("host");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-ext-${Snowflake.next()}-`));
		tempDirs.push(dir);
		// The first extension leaves a lookup waiting; the second releases it and waits for it while it loads.
		const probe: { gate: PromiseWithResolvers<void>; unscoped: typeof unscoped; lookup?: Promise<Completions> } = {
			gate: Promise.withResolvers<void>(),
			unscoped,
		};
		const first = path.join(dir, "first.js");
		const second = path.join(dir, "second.js");
		fs.writeFileSync(
			first,
			"export default function () { const p = globalThis.__snapshotsProbe; p.lookup = p.gate.promise.then(p.unscoped); }\n",
		);
		fs.writeFileSync(
			second,
			"export default async function () { const p = globalThis.__snapshotsProbe; p.gate.resolve(); await p.lookup; }\n",
		);
		Object.assign(globalThis, { __snapshotsProbe: probe });
		try {
			await open("starting", { additionalExtensionPaths: [first, second] });

			expect(await probe.lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
		} finally {
			Reflect.deleteProperty(globalThis, "__snapshotsProbe");
		}
	});

	it("keeps a starting session's lists for the work a factory's promise does when the loader awaits it", async () => {
		await open("host");
		let lookup: Promise<string> | undefined;
		class Lazy extends Promise<void> {
			// oxlint-disable-next-line unicorn/no-thenable -- a `Promise` subclass whose `then()` does work is the case under test
			override then<A = void, B = never>(
				onFulfilled?: ((value: void) => A | PromiseLike<A>) | null,
				onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
			): Promise<A | B> {
				lookup ??= resolveRule("starting-rule");
				return super.then(onFulfilled, onRejected);
			}
		}

		await open("starting", { extensions: [() => Lazy.resolve()] });

		expect(await lookup).toBe("# starting-rule");
	});

	it("keeps a starting session's lists for the work a custom tool factory's promise does when the loader awaits it", async () => {
		await open("host");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-lazy-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const probe: { unscoped: typeof unscoped; lookup?: Promise<Completions> } = { unscoped };
		const tool = path.join(dir, "lazy-tool.js");
		fs.writeFileSync(
			tool,
			[
				"export default function () {",
				"\tconst p = globalThis.__snapshotsProbe;",
				"\tclass Lazy extends Promise {",
				"\t\tthen(onFulfilled, onRejected) { p.lookup ??= p.unscoped(); return super.then(onFulfilled, onRejected); }",
				"\t}",
				'\treturn Lazy.resolve({ name: "lazy_probe", description: "probe", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });',
				"}",
				"",
			].join("\n"),
		);
		Object.assign(globalThis, { __snapshotsProbe: probe });
		try {
			await open("starting", { preloadedCustomToolPaths: [{ path: tool }] });

			expect(await probe.lookup).toEqual({ skills: ["starting-skill"], rules: ["starting-rule"] });
		} finally {
			Reflect.deleteProperty(globalThis, "__snapshotsProbe");
		}
	});

	it("keeps a starting session's lists for a factory from another realm until the loader has awaited it", async () => {
		await open("host");
		const probe: { unscoped: typeof unscoped; seen?: Completions } = { unscoped };
		// `node:vm` gives the factory, and the promise it returns, another realm's `Promise`.
		const makeFactory = vm.runInNewContext(
			"(probe) => async () => { await null; probe.seen = await probe.unscoped(); }",
		) as (target: typeof probe) => ExtensionFactory;

		await open("starting", { extensions: [makeFactory(probe)] });

		expect(probe.seen).toEqual({ skills: ["starting-skill"], rules: ["starting-rule"] });
	});

	/** What resolving `rule://<name>` without a context gives: the rule's content, or the error message. */
	const resolveRule = (name: string): Promise<string> =>
		InternalUrlRouter.instance()
			.resolve(`rule://${name}`)
			.then(
				resource => String(resource.content),
				(error: Error) => error.message,
			);

	it("lets a session that an outer factory starts and disposes run its shutdown hooks on its own lists", async () => {
		await open("host");
		let seenByInnerShutdown: string | undefined;
		let seenByOuterAfter: string | undefined;
		const factory: ExtensionFactory = async () => {
			const inner = await open("inner", {
				extensions: [
					api => {
						api.on("session_shutdown", async () => {
							seenByInnerShutdown = await resolveRule("inner-rule");
						});
					},
				],
			});
			await end(inner);
			seenByOuterAfter = await resolveRule("outer-rule");
		};

		await open("outer", { extensions: [factory] });

		expect(seenByInnerShutdown).toBe("# inner-rule");
		expect(seenByOuterAfter).toBe("# outer-rule");
	});

	it("runs the hooks, tools and commands of a session an outer factory drives on that session's lists", async () => {
		await open("host");
		const seen: {
			hook?: string;
			tool?: string;
			command?: string;
			outerWhileInner?: string;
			outerAfter?: string;
		} = {};
		const factory: ExtensionFactory = async () => {
			const inner = await open("inner", {
				model: createMockModel({ handler: { content: ["done"] } }),
				toolNames: ["inner_probe"],
				extensions: [
					api => {
						api.on("before_agent_start", async () => {
							seen.hook = await resolveRule("inner-rule");
						});
						api.registerTool({
							name: "inner_probe",
							label: "Inner probe",
							description: "Resolves the inner rule.",
							parameters: api.typebox.Type.Object({}),
							execute: async () => {
								seen.tool = await resolveRule("inner-rule");
								return { content: [{ type: "text", text: seen.tool }] };
							},
						});
						api.registerCommand("inner-probe", {
							handler: async () => {
								seen.command = await resolveRule("inner-rule");
							},
						});
					},
				],
			});
			await inner.prompt("read the rule");
			await inner.getToolByName("inner_probe")?.execute("probe", {});
			await inner.prompt("/inner-probe");
			// As on `main`, where the outer session published its lists before its factories ran and the inner session
			// published over them, the outer factory reads the inner session's lists while that session holds them.
			seen.outerWhileInner = await resolveRule("outer-rule");
			await end(inner);
			seen.outerAfter = await resolveRule("outer-rule");
		};

		await open("outer", { extensions: [factory] });

		expect(seen).toEqual({
			hook: "# inner-rule",
			tool: "# inner-rule",
			command: "# inner-rule",
			outerWhileInner: "Unknown rule: outer-rule\nAvailable: inner-rule",
			outerAfter: "# outer-rule",
		});
	});

	it("gives a starting session's later factories the lists of a session an earlier factory left running, and whichever of its local:// mapping and MCP manager it brought", async () => {
		await open("host", handles("host"));
		let seen: string | undefined;
		let seenHandles: Handles | undefined;
		const first: ExtensionFactory = async () => {
			await open("inner", { localProtocolOptions: localOptions("inner") });
		};
		const second: ExtensionFactory = async () => {
			seen = await resolveRule("inner-rule");
			seenHandles = unscopedHandles();
		};

		await open("outer", { ...handles("outer"), extensions: [first, second] });

		expect(seen).toBe("# inner-rule");
		expect(seenHandles).toEqual({ local: "inner", mcp: "outer" });
	});

	/** Loads `factory` the way a session loads an extension after its startup (a cwd change, a deferred extension). */
	const loadLater = (factory: ExtensionFactory): Promise<unknown> =>
		loadExtensionFromFactory(factory, process.cwd(), new EventBus(), new ExtensionRuntime(), "<later>");

	it("gives a factory loaded inside another session's factory the newest session's lists", async () => {
		await open("host");
		let seen: string | undefined;
		const factory: ExtensionFactory = async () => {
			await open("inner");
			await loadLater(async () => {
				seen = await resolveRule("inner-rule");
			});
		};

		await open("outer", { extensions: [factory] });

		expect(seen).toBe("# inner-rule");
	});

	it("does not give a starting session's lists to a factory that work its factory left running loads later", async () => {
		await open("host");
		const later = Promise.withResolvers<void>();
		let lookup: Promise<Completions> | undefined;
		const factory: ExtensionFactory = () => {
			lookup = later.promise.then(async () => {
				let seen: Completions | undefined;
				await loadLater(async () => {
					seen = await unscoped();
				});
				return seen!;
			});
		};
		const refuse = () => {
			throw new Error("prompt refused");
		};

		await expect(open("failed", { extensions: [factory], systemPrompt: refuse })).rejects.toThrow("prompt refused");
		later.resolve();

		expect(await lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("does not show an outer factory's lists to the options of a session it starts", async () => {
		await open("host");
		let seenByRoots: Promise<Completions> | undefined;
		const factory: ExtensionFactory = async () => {
			await open("inner", {
				extensionRoots: () => {
					seenByRoots ??= unscoped();
					return { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" };
				},
			});
		};

		await open("outer", { extensions: [factory] });

		expect(await seenByRoots).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("does not show a starting session's lists to a custom tool read after its factory returns", async () => {
		await open("host");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-tool-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const probe: { unscoped: typeof unscoped; lookup?: Promise<Completions> } = { unscoped };
		const tool = path.join(dir, "probe-tool.js");
		// The loader reads `description` to validate the tool, after the factory has returned.
		fs.writeFileSync(
			tool,
			[
				"export default function () {",
				"\tconst p = globalThis.__snapshotsProbe;",
				"\treturn {",
				'\t\tname: "snapshots_probe",',
				'\t\tget description() { p.lookup ??= p.unscoped(); return "probe"; },',
				'\t\tparameters: { type: "object", properties: {} },',
				"\t\texecute: async () => ({ content: [] }),",
				"\t};",
				"}",
				"",
			].join("\n"),
		);
		Object.assign(globalThis, { __snapshotsProbe: probe });
		try {
			await open("starting", { preloadedCustomToolPaths: [{ path: tool }] });

			expect(await probe.lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
		} finally {
			Reflect.deleteProperty(globalThis, "__snapshotsProbe");
		}
	});

	it("gives a subagent's factories its parent's lists, also when it has a depth and no task prefix", async () => {
		await open("host");
		let seen: Promise<Completions> | undefined;
		const factory: ExtensionFactory = () => {
			seen = unscoped();
		};

		await open("child", { taskDepth: 1, extensions: [factory] });

		expect(await seen).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("gives a subagent that a starting session's factory starts the starting session's lists in its own factories", async () => {
		await open("host");
		let seen: string | undefined;
		const childFactory: ExtensionFactory = async () => {
			seen = await resolveRule("outer-rule");
		};
		const factory: ExtensionFactory = async () => {
			await open("child", { parentTaskPrefix: "Outer", extensions: [childFactory] });
		};

		await open("outer", { extensions: [factory] });

		expect(seen).toBe("# outer-rule");
	});

	it("stops giving a parent's lists to its subagent's factories once the parent's startup has ended", async () => {
		// Discovered rules, so the host's prompt rebuild finds a rule written after it started.
		const host = await open("host", { rules: undefined });
		const seen: { before?: string; after?: string } = {};
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let childStart: Promise<AgentSession> | undefined;
		const childFactory: ExtensionFactory = async () => {
			seen.before = await resolveRule("outer-rule");
			paused.resolve();
			await resume.promise;
			seen.after = await resolveRule("host-reloaded");
		};
		// The parent's factory starts the child without waiting for the child's own factory to finish.
		const factory: ExtensionFactory = async () => {
			childStart = open("child", { parentTaskPrefix: "Outer", extensions: [childFactory] });
			await paused.promise;
		};
		const refuse = () => {
			throw new Error("prompt refused");
		};

		await expect(open("outer", { extensions: [factory], systemPrompt: refuse })).rejects.toThrow("prompt refused");
		const rulesDir = path.join(host.sessionManager.getCwd(), ".omp", "rules");
		fs.mkdirSync(rulesDir, { recursive: true });
		fs.writeFileSync(path.join(rulesDir, "host-reloaded.md"), "---\ndescription: reloaded\n---\n# host-reloaded\n");
		// Discovery caches what it read; `/clear` and `/new` reset it the same way before their rebuild.
		resetCapabilities();
		await host.proposeHeadRefresh();
		resume.resolve();
		await childStart;

		expect(seen.before).toBe("# outer-rule");
		expect(seen.after).toMatch(/^# host-reloaded/);
	});

	it("checks a subagent's managed-skill names against the starting parent's skills while the parent's factory runs", async () => {
		await open("host");
		const results: Record<string, { isError?: boolean; text: string }> = {};
		const factory: ExtensionFactory = async () => {
			const child = await open("child", {
				parentTaskPrefix: "Outer",
				settings: Settings.isolated({ "autolearn.enabled": true }),
				toolNames: ["manage_skill"],
			});
			const tool = child.getToolByName("manage_skill");
			if (!tool) throw new Error("Missing manage_skill");
			for (const name of ["outer-skill", "host-skill"]) {
				const result = await tool.execute(name, {
					action: "create",
					name,
					description: `When to use ${name}.`,
					body: `# ${name}`,
				});
				const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
				results[name] = { isError: result.isError, text };
			}
		};

		await open("outer", { extensions: [factory] });

		// The parent's authored `outer-skill` would shadow a managed copy; only the previous session has `host-skill`.
		expect(results["outer-skill"]?.isError).toBe(true);
		expect(results["host-skill"]?.text).toContain('Created managed skill "host-skill"');
	});

	it("hands the lists back when a session started inside another session's factory fails", async () => {
		await open("host");
		const refuse = () => {
			throw new Error("inner prompt refused");
		};
		const factory: ExtensionFactory = async () => {
			await open("inner", { systemPrompt: refuse });
		};

		await expect(open("outer", { extensions: [factory] })).rejects.toThrow("inner prompt refused");

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("does not keep a starting session's lists for work its factory leaves running", async () => {
		await open("host");
		const later = Promise.withResolvers<void>();
		let lookup: Promise<Completions> | undefined;
		const factory: ExtensionFactory = () => {
			lookup = later.promise.then(unscoped);
		};
		const refuse = () => {
			throw new Error("prompt refused");
		};

		await expect(open("failed", { extensions: [factory], systemPrompt: refuse })).rejects.toThrow("prompt refused");
		later.resolve();

		expect(await lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("keeps the host's lists, local:// mapping and MCP manager while a helper session that binds no process state runs", async () => {
		await open("host", handles("host"));
		const fromHost = { skills: ["host-skill"], rules: ["host-rule"] };
		const hostHandles = { local: "host", mcp: "host" };
		// The agents hub's agent generator brings an empty skill list; a `/security` scan discovers its own.
		const generator = await open("generator", { ...handles("generator"), bindProcessState: false, skills: [] });
		const scan = await open("scan", { ...handles("scan"), bindProcessState: false, skills: undefined });
		expect(await unscoped()).toEqual(fromHost);
		expect(unscopedHandles()).toEqual(hostHandles);

		await scan.proposeHeadRefresh();
		await scan.refreshSkills();
		expect(await unscoped()).toEqual(fromHost);

		await end(generator);
		await end(scan);
		expect(await unscoped()).toEqual(fromHost);
		expect(unscopedHandles()).toEqual(hostHandles);
	});

	it("keeps the local:// mapping and MCP manager each with the newest live session that supplies it", async () => {
		// The first session supplies neither; the host installs its own override while only the lists are held.
		await open("lists");
		LocalProtocolHandler.setOverride(localOptions("direct"));
		const first = await open("first", handles("first"));
		const second = await open("second", { localProtocolOptions: localOptions("second") });
		expect(unscopedHandles()).toEqual({ local: "second", mcp: "first" });

		await end(first);
		expect(unscopedHandles()).toEqual({ local: "second", mcp: null });

		await end(second);
		expect(unscopedHandles()).toEqual({ local: "direct", mcp: null });
	});

	it("keeps the local:// mapping and MCP manager for the ending session's shutdown hooks, but hands its MCP manager back before it disconnects", async () => {
		await open("first", handles("first"));
		// The second session discovers its manager, so it owns it and its teardown disconnects it.
		const owned = mcpManager("second");
		spyOn(mcp, "discoverAndLoadMCPTools").mockResolvedValue({
			manager: owned,
			tools: [],
			errors: [],
			connectedServers: [],
			exaApiKeys: [],
		});
		const seen: { shutdown?: Handles; disconnect?: Handles } = {};
		const second = await open("second", {
			enableMCP: true,
			localProtocolOptions: localOptions("second"),
			extensions: [
				api => {
					api.on("session_shutdown", async () => {
						seen.shutdown = unscopedHandles();
					});
				},
			],
		});
		expect(unscopedHandles()).toEqual({ local: "second", mcp: "second" });
		spyOn(owned, "disconnectAll").mockImplementation(async () => {
			seen.disconnect = unscopedHandles();
		});

		await end(second);

		expect(seen).toEqual({
			shutdown: { local: "second", mcp: "second" },
			disconnect: { local: "second", mcp: "first" },
		});
		expect(unscopedHandles()).toEqual({ local: "first", mcp: "first" });
	});

	it("hands its MCP manager back before discovery that settles during its shutdown hooks disconnects it", async () => {
		await open("first", handles("first"));
		const discovery = Promise.withResolvers<MCPLoadResult>();
		spyOn(MCPManager.prototype, "discoverAndConnect").mockReturnValue(discovery.promise);
		const hookEntered = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		const disconnected = Promise.withResolvers<void>();
		const seenAtDisconnect: (string | null)[] = [];
		spyOn(MCPManager.prototype, "disconnectAll").mockImplementation(async () => {
			seenAtDisconnect.push(unscopedHandles().mcp);
			disconnected.resolve();
		});
		// With a UI, the session discovers its servers after it starts, on a manager it owns.
		const second = await open("second", {
			enableMCP: true,
			hasUI: true,
			extensions: [
				api => {
					api.on("session_shutdown", async () => {
						hookEntered.resolve();
						await hookRelease.promise;
					});
				},
			],
		});
		expect(unscopedHandles().mcp).toBe("unnamed");

		const ending = end(second);
		await hookEntered.promise;
		discovery.resolve({ tools: [], errors: new Map(), connectedServers: [], exaApiKeys: [] });
		await disconnected.promise;
		hookRelease.resolve();
		await ending;

		expect(seenAtDisconnect.length).toBeGreaterThan(0);
		expect(seenAtDisconnect).toEqual(seenAtDisconnect.map(() => "first"));
		expect(unscopedHandles()).toEqual({ local: "first", mcp: "first" });
	});

	/** Starts a host with its own MCP manager, then an owner whose discovery gives it `owned`. */
	async function openHostAndOwner(owned: MCPManager): Promise<{ host: unknown; owner: AgentSession }> {
		const host = handles("host");
		await open("host", host);
		spyOn(mcp, "discoverAndLoadMCPTools").mockResolvedValue({
			manager: owned,
			tools: [],
			errors: [],
			connectedServers: [],
			exaApiKeys: [],
		});
		return { host: host.mcpManager, owner: await open("owner", { enableMCP: true }) };
	}

	it("takes its MCP manager away from a session that reused it, before and after it disconnects", async () => {
		const owned = mcpManager("owner");
		const { host, owner } = await openHostAndOwner(owned);
		// A newer session reuses the owner's manager instead of discovering its own.
		await open("borrower", { enableMCP: true, mcpManager: owned });
		expect(unscopedHandles().mcp).toBe("owner");
		let seenAtDisconnect: string | null | undefined;
		spyOn(owned, "disconnectAll").mockImplementation(async () => {
			seenAtDisconnect = unscopedHandles().mcp;
		});

		await end(owner);

		expect(seenAtDisconnect).toBe("host");
		expect(unscopedHandles().mcp).toBe("host");
		expect(await MCPManager.load()).toBe(host);
	});

	it("does not let a session still starting with a reused MCP manager publish it once its owner withdrew it", async () => {
		const owned = mcpManager("owner");
		const { host, owner } = await openHostAndOwner(owned);
		spyOn(owned, "disconnectAll").mockResolvedValue();
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const seen: { beforeOwnerEnds?: string | null; afterOwnerEnds?: string | null } = {};
		const pause: ExtensionFactory = async () => {
			seen.beforeOwnerEnds = unscopedHandles().mcp;
			paused.resolve();
			await resume.promise;
			seen.afterOwnerEnds = unscopedHandles().mcp;
		};
		const borrowing = open("borrower", { enableMCP: true, mcpManager: owned, extensions: [pause] });
		await paused.promise;

		await end(owner);
		resume.resolve();
		await borrowing;

		expect(seen).toEqual({ beforeOwnerEnds: "owner", afterOwnerEnds: "host" });
		expect(unscopedHandles().mcp).toBe("host");
		expect(await MCPManager.load()).toBe(host);
	});
});
