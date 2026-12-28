import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { getActiveRules, resetActiveRulesForTests } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	getActiveSkills,
	resetActiveSkillsForTests,
	type Skill,
	setActiveSkills,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { LocalProtocolHandler, type LocalProtocolOptions } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentIdOwnedError } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/**
 * skill://, rule:// and an SDK caller's local:// override read process-wide snapshots that each top-level startup
 * publishes before it knows whether it will take `Main`. A startup that then fails must leave the snapshot to the
 * live session.
 */
describe("skill://, rule:// and local:// snapshots of top-level startups that fail", () => {
	let registry: ModelRegistry;
	let settingsDir: TempDir;
	const dirs: TempDir[] = [];
	const sessions: AgentSession[] = [];
	const pending: Promise<unknown>[] = [];
	/** Releases every hold a test made, so a failed assertion cannot leave a startup held through teardown. */
	const releases: Array<() => void> = [];

	beforeAll(() => {
		registry = new ModelRegistry(createInMemoryAuthStorage());
		registry.authStorage.keys.setRuntime("openai", "test-key");
	});
	afterAll(() => {
		registry.authStorage.close();
	});
	beforeEach(async () => {
		settingsDir = TempDir.createSync("omp-startup-snapshots-settings-");
		await Settings.init({ inMemory: true, cwd: settingsDir.path() });
	});
	afterEach(async () => {
		for (const release of releases.splice(0)) release();
		await Promise.allSettled(pending.splice(0));
		for (const session of sessions.splice(0)) await session.dispose();
		for (const dir of dirs.splice(0)) dir.removeSync();
		settingsDir.removeSync();
		vi.restoreAllMocks();
		resetSettingsForTest();
		resetActiveSkillsForTests();
		resetActiveRulesForTests();
		AsyncJobManager.resetForTests();
		LocalProtocolHandler.resetOverrideForTests();
	});

	/** A hold the test releases when it chooses; teardown releases it too, before it waits for the startups. */
	function hold(): PromiseWithResolvers<void> {
		const held = Promise.withResolvers<void>();
		releases.push(held.resolve);
		return held;
	}

	/**
	 * Starts a top-level session that takes `Main` only while it is free. `beforePublication` holds it inside its
	 * extension factory, before it publishes its snapshots; `afterPublication` holds it at the history admission
	 * after it published them, before it registers. `localProtocolOptions` is the SDK caller's local:// override.
	 */
	function startup(
		skills: readonly Skill[],
		holds: { beforePublication?: Promise<void>; afterPublication?: Promise<void> } = {},
		localProtocolOptions?: LocalProtocolOptions,
	) {
		const dir = TempDir.createSync("omp-startup-snapshots-");
		dirs.push(dir);
		const enteredFactory = Promise.withResolvers<void>();
		const published = Promise.withResolvers<void>();
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		const admitHistory = sessionManager.admitHistory.bind(sessionManager);
		let admissions = 0;
		// The SDK admits history once before it publishes the snapshots and once after.
		sessionManager.admitHistory = async () => {
			admissions++;
			if (admissions === 2) {
				published.resolve();
				await holds.afterPublication;
			}
			await admitHistory();
		};
		const outcome = createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: registry,
			model: getBundledModel("openai", "gpt-4o-mini"),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			disableExtensionDiscovery: true,
			extensions: [
				async () => {
					enteredFactory.resolve();
					await holds.beforePublication;
				},
			],
			skills,
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			cacheWarming: false,
			workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			expectedAgentRef: null,
			localProtocolOptions,
		}).then(
			({ session }): AgentSession | Error => {
				sessions.push(session);
				return session;
			},
			(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
		);
		pending.push(outcome);
		return { enteredFactory: enteredFactory.promise, published: published.promise, outcome };
	}

	/** A startup that takes `Main` and goes live. */
	async function live(skills: readonly Skill[], localProtocolOptions?: LocalProtocolOptions): Promise<AgentSession> {
		const outcome = await startup(skills, {}, localProtocolOptions).outcome;
		if (outcome instanceof Error) throw outcome;
		expect(AgentRegistry.global().get(MAIN_AGENT_ID)?.session).toBe(outcome);
		return outcome;
	}

	it("leaves the live session's rules when a startup that published after it fails", async () => {
		const gate = hold();
		const late = startup([], { beforePublication: gate.promise });
		await late.enteredFactory;
		const nextSkills: Skill[] = [];
		await live(nextSkills);
		const nextRules = getActiveRules();

		gate.resolve();
		expect(await late.outcome).toBeInstanceOf(AgentIdOwnedError);
		expect(getActiveRules()).toBe(nextRules);
		expect(getActiveSkills()).toBe(nextSkills);
	});

	it("does not restore another failed startup's snapshots when two late startups fail in publication order", async () => {
		const beforeFirst = hold();
		const beforeSecond = hold();
		const afterFirst = hold();
		const afterSecond = hold();
		const first = startup([], { beforePublication: beforeFirst.promise, afterPublication: afterFirst.promise });
		const second = startup([], { beforePublication: beforeSecond.promise, afterPublication: afterSecond.promise });
		await Promise.all([first.enteredFactory, second.enteredFactory]);
		const nextSkills: Skill[] = [];
		await live(nextSkills);
		const nextRules = getActiveRules();

		// Both publish over the live session, first then second, before either fails.
		beforeFirst.resolve();
		await first.published;
		beforeSecond.resolve();
		await second.published;
		afterFirst.resolve();
		expect(await first.outcome).toBeInstanceOf(AgentIdOwnedError);
		afterSecond.resolve();
		expect(await second.outcome).toBeInstanceOf(AgentIdOwnedError);

		expect(getActiveSkills()).toBe(nextSkills);
		expect(getActiveRules()).toBe(nextRules);
	});

	it("keeps a newer live session's skills when an older startup that published the same array fails", async () => {
		const earlierSkills: Skill[] = [];
		setActiveSkills(earlierSkills);
		const shared: Skill[] = [];
		const gate = hold();
		const older = startup(shared, { afterPublication: gate.promise });
		await older.published;
		await live(shared);

		gate.resolve();
		expect(await older.outcome).toBeInstanceOf(AgentIdOwnedError);
		expect(getActiveSkills()).toBe(shared);
	});

	it("leaves the live session's local:// override when a startup that published its own after it fails", async () => {
		const gate = hold();
		const lateOptions: LocalProtocolOptions = { getArtifactsDir: () => "/late", getSessionId: () => "late" };
		const late = startup([], { beforePublication: gate.promise }, lateOptions);
		await late.enteredFactory;
		const nextOptions: LocalProtocolOptions = { getArtifactsDir: () => "/next", getSessionId: () => "next" };
		await live([], nextOptions);
		expect(LocalProtocolHandler.resolveOptions()).toBe(nextOptions);

		gate.resolve();
		expect(await late.outcome).toBeInstanceOf(AgentIdOwnedError);
		expect(LocalProtocolHandler.resolveOptions()).toBe(nextOptions);
	});

	it("drops a failed startup's local:// override when the live session installed none", async () => {
		const gate = hold();
		const lateOptions: LocalProtocolOptions = { getArtifactsDir: () => "/late", getSessionId: () => "late" };
		const late = startup([], { beforePublication: gate.promise }, lateOptions);
		await late.enteredFactory;
		const next = await live([]);

		gate.resolve();
		expect(await late.outcome).toBeInstanceOf(AgentIdOwnedError);
		// With no override, local:// follows the live `Main` session.
		expect(LocalProtocolHandler.resolveOptions()?.getSessionId?.()).toBe(next.sessionManager.getSessionId());
	});
});
