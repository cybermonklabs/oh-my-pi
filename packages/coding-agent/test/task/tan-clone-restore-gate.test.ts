/**
 * While a session holds a settings change on a bound prompt, `/tan` gives its clone the session's build, the prompt
 * that goes out with the change (`AgentSession.withheldPromptBuild`), as the clone's fixed prompt, and the session
 * itself (`tanParent`): the clone restores the held prompt its copied transcript stores, which the session's operator
 * inputs built, and starts on it. A session that is not a `/tan` clone, started on a copy of the same transcript with
 * the same fixed prompt, has its fixed prompt as its operator inputs, so that stored prompt is refused and it sends its
 * own from its first request. The build the session gives is a copy: no caller sets what a clone starts from through
 * it.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import pragmaticPersonality from "../../src/prompts/system/personalities/pragmatic.md" with { type: "text" };
import {
	createInMemoryAuthStorage,
	personalityOverlay,
	RELOAD_CALLS,
	reloadOverlay,
	setClock,
} from "../helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	instructionSectionNotices,
	type MessagesRequest,
	mockGatewayFetch,
	textOf,
	withoutCacheControl,
} from "../helpers/anthropic-gateway";

/** The first line the `pragmatic` personality renders into the system prompt. */
const PRAGMATIC_TEXT = pragmaticPersonality.split("\n", 1)[0] ?? "";

const MINUTE_MS = 60_000;

/** A session that holds a settings change, the options a copy of it starts with, and every request sent so far. */
interface HeldParent {
	dir: TempDir;
	parent: AgentSession;
	shared: CreateAgentSessionOptions;
	requests: MessagesRequest[];
}

/** What one process of a transcript builds its prompt from: its context file and its appended rules section. */
interface ProcessInputs {
	agentsMd: string;
	rules: string;
}

/** Appended operator text of two sections, `# Role` and `# Rules`, its rules section `rules`. */
function roleAndRules(rules: string): string {
	return `# Role\nYou review the parser changes of this repository.\n\n# Rules\n${rules}`;
}

describe("a /tan clone of a session that holds a settings change", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	/**
	 * A session whose `personality` change is held: its first request, then the change, then a request a minute later
	 * that keeps the prompt without it. Returns the session, what it needs to start copies, and its requests so far.
	 */
	async function heldParent(): Promise<HeldParent> {
		const dir = TempDir.createSync("@omp-tan-clone-restore-gate-");
		cleanups.push(() => dir.removeSync());
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const overlay = dir.join("overlay.yml");
		await Bun.write(overlay, personalityOverlay("default"));
		const settings = await Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.path(), configFiles: [overlay] });
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		cleanups.push(() => gateway.restore());
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const shared: CreateAgentSessionOptions = {
			...gatewaySessionOptions(dir),
			authStorage,
			modelRegistry,
			model,
			settings,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		};
		const { session: parent } = await createAgentSession({
			...shared,
			sessionManager: SessionManager.create(dir.path(), dir.join("parent")),
		});
		cleanups.push(() => parent.dispose());
		setClock(0);
		await parent.prompt("first");
		await reloadOverlay({ session: parent, settings, overlay }, personalityOverlay("pragmatic"), RELOAD_CALLS);
		setClock(MINUTE_MS);
		await parent.prompt("second");
		await parent.sessionManager.ensureOnDisk();
		await parent.sessionManager.flush();
		return { dir, parent, shared, requests: gateway.requests };
	}

	/** A session started on a copy of `parent`'s transcript with `options`; its first request at two minutes. */
	async function copyOf(
		{ dir, parent, shared }: HeldParent,
		name: string,
		options: { systemPrompt: string[]; tanParent?: AgentSession },
	): Promise<void> {
		const parentFile = parent.sessionManager.getSessionFile();
		if (!parentFile) throw new Error("Expected a persisted parent session");
		const sessionManager = await SessionManager.forkFrom(parentFile, dir.path(), dir.join(name), undefined, {
			suppressBreadcrumb: true,
		});
		const { session } = await createAgentSession({ ...shared, ...options, sessionManager });
		cleanups.push(() => session.dispose());
		setClock(2 * MINUTE_MS);
		await session.prompt("in the copy");
	}

	it("starts the clone on the held prompt the parent sends, and refuses that prompt to any other copy", async () => {
		const held = await heldParent();
		const build = held.parent.withheldPromptBuild;
		if (!build) throw new Error("Expected the parent to withhold a change");
		const parentRequest = held.requests.at(-1);
		if (!parentRequest) throw new Error("Expected the parent's requests");

		await copyOf(held, "clone", { systemPrompt: build, tanParent: held.parent });
		await copyOf(held, "other", { systemPrompt: build });
		const [cloneRequest, otherRequest] = held.requests.slice(-2);
		if (!cloneRequest || !otherRequest) throw new Error("Expected each copy's request");

		// Precondition: the parent's request keeps the prompt without the change.
		expect(textOf(parentRequest.system)).not.toContain(PRAGMATIC_TEXT);
		expect(withoutCacheControl(cloneRequest.system)).toBe(withoutCacheControl(parentRequest.system));
		expect(textOf(otherRequest.system)).toContain(PRAGMATIC_TEXT);
	}, 60_000);

	it("gives the build as a copy that no caller can set", async () => {
		const { parent } = await heldParent();
		const build = parent.withheldPromptBuild;
		if (!build) throw new Error("Expected the parent to withhold a change");
		expect(build.join("\n")).toContain(PRAGMATIC_TEXT);

		build.splice(0, build.length, "forged");
		expect(Reflect.set(parent, "withheldPromptBuild", ["forged"])).toBe(false);

		expect(parent.withheldPromptBuild?.join("\n")).toContain(PRAGMATIC_TEXT);
		expect(parent.withheldPromptBuild).not.toContain("forged");
	}, 60_000);
});

describe("a /tan clone of a session whose base is the stored prompt a set-back release kept", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One process on the session file (a new session without one), its settings loaded from the overlay in `dir`, its
	 * prompt built from `inputs`: runs `steps`, given the options a copy of the session starts with, then exits.
	 */
	async function runProcess(
		dir: TempDir,
		inputs: ProcessInputs,
		sessionFile: string | undefined,
		steps: (session: AgentSession, settings: Settings, shared: CreateAgentSessionOptions) => Promise<void>,
	): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
		const settings = await Settings.loadIsolated({
			cwd: dir.path(),
			agentDir: dir.path(),
			configFiles: [dir.join("overlay.yml")],
		});
		const gateway = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const shared: CreateAgentSessionOptions = {
			...gatewaySessionOptions(dir),
			authStorage,
			modelRegistry,
			model,
			settings,
			toolNames: ["read"],
			skills: [],
		};
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...shared,
			sessionManager,
			appendSystemPrompt: roleAndRules(inputs.rules),
			contextFiles: [{ path: dir.join("AGENTS.md"), content: inputs.agentsMd }],
		});
		try {
			await steps(session, settings, shared);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests: gateway.requests, sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
			gateway.restore();
		}
	}

	// One process restores the stored prompt for a changed rules section, tells its text, and holds a setting on that
	// prompt. While no process ran the setting goes back and the context file goes X → Z. The parent restores the stored
	// prompt for the held setting, and its first prompt finds the held change due: the release keeps the stored bytes,
	// and the notice gives Z. The user rewinds to that prompt (`/tree`), onto the branch the rules notice is on, and
	// starts a `/tan` clone there: its fixed prompt is a copy of the stored bytes, and its live texts are the parent's
	// live build, given beside it. So the rules section, told already, gets no notice, reverted or other, and the file,
	// whose notice that branch lacks, gets one with Z.
	it("compares the clone's instruction sections with the parent's live build: no reverted notice, and the file's text on disk", async () => {
		using dir = TempDir.createSync("@omp-tan-clone-set-back-release-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const overlay = dir.join("overlay.yml");
		await Bun.write(overlay, personalityOverlay("default"));
		const beforeRules = "Run the parser tests before each commit.";
		const afterRules = "Run the parser tests after each commit.";
		setClock(0);
		const live = await runProcess(
			dir,
			{ agentsMd: "Build with make.", rules: beforeRules },
			undefined,
			async session => {
				await session.prompt("first");
			},
		);
		setClock(MINUTE_MS);
		const changed = await runProcess(
			dir,
			{ agentsMd: "Build with make.", rules: afterRules },
			live.sessionFile,
			async (session, settings) => {
				await session.prompt("after the rules changed");
				await reloadOverlay({ session, settings, overlay }, personalityOverlay("pragmatic"), RELOAD_CALLS);
				await session.prompt("after the change");
			},
		);
		await Bun.write(overlay, personalityOverlay("default"));
		// The parent starts at minute 2 and prompts at minute 7, when the held change is due.
		setClock(2 * MINUTE_MS);
		// What the parent withholds after its release.
		let withheld: string[] | undefined = [];
		const parent = await runProcess(
			dir,
			{ agentsMd: "Build with bazel.", rules: afterRules },
			live.sessionFile,
			async (session, _settings, shared) => {
				setClock(7 * MINUTE_MS);
				await session.prompt("after the held change is due");
				withheld = session.withheldPromptBuild;
				const prompt = session.sessionManager
					.getBranchView()
					.findLast(entry => entry.type === "message" && entry.message.role === "user");
				if (!prompt) throw new Error("Expected the parent's prompt on the branch");
				await session.navigateTree(prompt.id, { summarize: true });
				// `/tan`, as `TanCommandController` starts it on a session that withholds nothing.
				await session.sessionManager.ensureOnDisk();
				await session.sessionManager.flush();
				const parentFile = session.sessionManager.getSessionFile();
				if (!parentFile) throw new Error("Expected a persisted parent session");
				const sessionManager = await SessionManager.forkFrom(parentFile, dir.path(), dir.join("clone"), undefined, {
					suppressBreadcrumb: true,
				});
				const { session: clone } = await createAgentSession({
					...shared,
					sessionManager,
					systemPrompt: session.withheldPromptBuild ?? [...session.systemPrompt],
					livePromptBuild: session.livePromptBuild,
				});
				try {
					await clone.prompt("in the clone");
				} finally {
					await clone.dispose();
				}
			},
		);

		const told = changed.requests.at(-1);
		const [dueRequest] = parent.requests;
		const cloneRequest = parent.requests.at(-1);
		if (!told || !dueRequest || !cloneRequest) throw new Error("Expected each process's requests");
		// Preconditions: the earlier process told the rules' new text; the parent's release kept the stored bytes.
		const stored = withoutCacheControl(live.requests[0]?.system);
		const [rulesNotice] = instructionSectionNotices(told);
		expect(instructionSectionNotices(told)).toHaveLength(1);
		expect(rulesNotice).toContain("after each commit");
		expect(withoutCacheControl(dueRequest.system)).toBe(stored);
		expect(withheld).toBeUndefined();
		// The clone keeps the parent's prefix on the branch it starts on, which holds no turn of the parent's.
		expect(withoutCacheControl(cloneRequest.system)).toBe(stored);
		expect(textOf(cloneRequest.messages)).not.toContain("after the held change is due");
		expect({
			continues: continuesCachedPrompt(told, cloneRequest),
			difference: firstPromptDifference(told, cloneRequest),
		}).toEqual({ continues: true, difference: undefined });
		// No section is told reverted; the file's notice gives its text on disk, after the rules notice the branch holds.
		const cloneNotices = instructionSectionNotices(cloneRequest);
		for (const notice of cloneNotices) expect(notice).not.toContain("applies as your system prompt gives it");
		expect(cloneNotices).toHaveLength(2);
		expect(cloneNotices[0]).toBe(rulesNotice);
		expect(cloneNotices[1]).toContain(dir.join("AGENTS.md"));
		expect(cloneNotices[1]).toContain("Build with bazel.");
		// As the parent's own request after its release did, on the branch it left.
		const parentNotices = instructionSectionNotices(dueRequest);
		expect(parentNotices).toHaveLength(2);
		expect(parentNotices[0]).toBe(rulesNotice);
		expect(parentNotices[1]).toBe(cloneNotices[1]);
	}, 60_000);

	// The parent restores the stored prompt for a setting held on it, set back since, while the context file went X → Z,
	// and its first request, before the held change is due, gives Z by its notice. A `/tan` clone taken while that prompt
	// is still kept sends it as its fixed prompt (its held settings set back, it is the build that goes out with the
	// change) and restores it for the held setting under the parent's operator inputs. Its live texts are the parent's
	// live build, given beside it, not the copy's: it keeps the parent's prefix and tells no section reverted.
	it("compares a clone taken while the parent's set-back prompt is kept with the parent's live build", async () => {
		using dir = TempDir.createSync("@omp-tan-clone-set-back-kept-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const overlay = dir.join("overlay.yml");
		await Bun.write(overlay, personalityOverlay("default"));
		const rules = "Run the parser tests before each commit.";
		setClock(0);
		const live = await runProcess(
			dir,
			{ agentsMd: "Build with make.", rules },
			undefined,
			async (session, settings) => {
				await session.prompt("first");
				await reloadOverlay({ session, settings, overlay }, personalityOverlay("pragmatic"), RELOAD_CALLS);
				setClock(MINUTE_MS);
				await session.prompt("after the change");
			},
		);
		await Bun.write(overlay, personalityOverlay("default"));
		// The parent starts at minute 2 and prompts at minute 3, before the held change is due; `/tan` follows.
		setClock(2 * MINUTE_MS);
		let withheld: string[] | undefined;
		const parent = await runProcess(
			dir,
			{ agentsMd: "Build with bazel.", rules },
			live.sessionFile,
			async (session, _settings, shared) => {
				setClock(3 * MINUTE_MS);
				await session.prompt("after the resume");
				withheld = session.withheldPromptBuild;
				// `/tan`, as `TanCommandController` starts it on a session that withholds a change and whose tools the clone
				// declares.
				await session.sessionManager.ensureOnDisk();
				await session.sessionManager.flush();
				const parentFile = session.sessionManager.getSessionFile();
				if (!parentFile || !withheld) throw new Error("Expected a persisted parent that withholds a change");
				const sessionManager = await SessionManager.forkFrom(parentFile, dir.path(), dir.join("clone"), undefined, {
					suppressBreadcrumb: true,
				});
				const { session: clone } = await createAgentSession({
					...shared,
					sessionManager,
					systemPrompt: withheld,
					tanParent: session,
					livePromptBuild: session.livePromptBuild,
				});
				try {
					await clone.prompt("in the clone");
				} finally {
					await clone.dispose();
				}
			},
		);

		const [parentRequest, cloneRequest] = parent.requests;
		if (!parentRequest || !cloneRequest) throw new Error("Expected the parent's and the clone's requests");
		// Preconditions: the parent kept the stored prompt, which is the build that goes out with its change, and its
		// notice gave the file's new text.
		const stored = withoutCacheControl(live.requests[0]?.system);
		expect(withoutCacheControl(parentRequest.system)).toBe(stored);
		expect(withheld?.join("\n")).toContain("Build with make.");
		expect(withheld?.join("\n")).not.toContain("Build with bazel.");
		const parentNotices = instructionSectionNotices(parentRequest);
		expect(parentNotices).toHaveLength(1);
		expect(parentNotices[0]).toContain("Build with bazel.");
		// The clone keeps the parent's prefix, tells no section reverted, and adds no notice to the parent's.
		expect({
			continues: continuesCachedPrompt(parentRequest, cloneRequest),
			difference: firstPromptDifference(parentRequest, cloneRequest),
		}).toEqual({ continues: true, difference: undefined });
		const cloneNotices = instructionSectionNotices(cloneRequest);
		for (const notice of cloneNotices) expect(notice).not.toContain("applies as your system prompt gives it");
		expect(cloneNotices).toEqual(parentNotices);
	}, 60_000);
});
