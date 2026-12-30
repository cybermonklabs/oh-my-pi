import { expect, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRunner, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession, type AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";

export interface ExtensionSessionOptions {
	cwd?: string;
	/** Answers the model's calls; without it each gets "ok". */
	respond?: () => MockResponse | Promise<MockResponse>;
	settings?: Settings;
	config?: Partial<AgentSessionConfig>;
}

/**
 * Real `AgentSession`s over extensions written to disk, in a temp root with a home of its own: discovery reads
 * `os.homedir()` and the agent dir, and left alone it scans the real user's skills and plugins. Disposing the kit
 * restores every mock.
 */
export class ExtensionSessionKit {
	/** A folder for skills an extension contributes, outside every root discovery scans. */
	readonly contributed: string;
	/** The session {@link build} made last. */
	session: AgentSession | undefined;
	readonly #originalHome = process.env.HOME;
	readonly #authStorage: AuthStorage = createInMemoryAuthStorage();

	private constructor(readonly root: string) {
		this.contributed = path.join(root, "contributed");
		// A turn an extension starts preflights a provider key; it must not depend on the developer's env.
		this.#authStorage.keys.setRuntime("anthropic", "test-key");
	}

	static async create(): Promise<ExtensionSessionKit> {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-extension-session-")));
		const kit = new ExtensionSessionKit(root);
		const home = path.join(root, "home");
		await fs.mkdir(home);
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		return kit;
	}

	/** Writes `<dir>/<name>/SKILL.md`; `extra` holds more frontmatter lines. */
	async writeSkill(dir: string, name: string, description: string, extra = ""): Promise<string> {
		const file = path.join(dir, name, "SKILL.md");
		await Bun.write(file, `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nbody\n`);
		return file;
	}

	/** An extension body that answers `resources_discover` with {@link contributed}. */
	get returnsContributed(): string {
		return `pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(this.contributed)}] }));`;
	}

	/** A runner over one extension per factory body in `bodies` (with `pi` and `fs` in scope). */
	async loadRunner(bodies: string[], cwd = this.root, sessionManager = SessionManager.inMemory(cwd)) {
		const files: string[] = [];
		for (const [index, body] of bodies.entries()) {
			const file = path.join(this.root, "ext", `extension-${index}.ts`);
			await Bun.write(file, `import * as fs from "node:fs";\nexport default function (pi) { ${body} }\n`);
			files.push(file);
		}
		const loaded = await loadExtensions(files, cwd);
		expect(loaded.errors).toEqual([]);
		const modelRegistry = new ModelRegistry(this.#authStorage, path.join(this.root, "models.yml"));
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sessionManager, modelRegistry);
		return { files, runner, modelRegistry };
	}

	/** A session over one extension with factory body `extension`; its mode has not started the extension yet. */
	async build(
		extension: string,
		{ cwd = this.root, respond, settings, config }: ExtensionSessionOptions = {},
	): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const sessionManager = SessionManager.inMemory(cwd);
		const { runner, modelRegistry } = await this.loadRunner([extension], cwd, sessionManager);
		this.session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: createMockModel({ handler: respond ?? (() => ({ content: ["ok"] })) }).stream,
			}),
			sessionManager,
			settings: settings ?? Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner: runner,
			...config,
		});
		return this.session;
	}

	/** Answers each model call with "ack" and records in `seen` whether the session had skill `name` by then. */
	watchFor(name: string) {
		const seen: boolean[] = [];
		const called = Promise.withResolvers<void>();
		const respond = (): MockResponse => {
			seen.push(this.session?.skills.some(skill => skill.name === name) ?? false);
			called.resolve();
			return { content: ["ack"], delayMs: 20 };
		};
		return { seen, called: called.promise, respond };
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.session?.dispose();
		this.#authStorage.close();
		vi.restoreAllMocks();
		if (this.#originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = this.#originalHome;
		__resetDirsFromEnvForTests();
		await removeWithRetries(this.root);
	}
}
