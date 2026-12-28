/**
 * Every write of a model selection goes through the session's one commit (`AgentSession.#commitModelSelection`): the
 * requested model, the serving route, the transcript record, the role setting, the effort and the global default.
 * This census reads the source and finds every caller of the primitives that write them. A caller that is not listed
 * here fails the row, and so does a listed caller that no longer exists. Each entry says why it may call the
 * primitive: it runs inside a commit's publish step, or it writes no selection.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.join(import.meta.dir, "../../src");

/** The primitives. A line that matches one is one call of it. */
const PRIMITIVES = {
	/** The one commit, and the model-controls wrapper that commits and then rebuilds the view. */
	commit: /commitModelSelection\(|#commitAndSync\(/,
	/** The synchronous selection inside the commit's step. */
	select: /#selectModelWithProviderSessionReset\(|#writeRequestedModel\(/,
	/** A raw write of the requested model. */
	requested: /#requestedModel = |#setRequestedModel\(/,
	/** A raw write of the serving route. */
	route: /\bagent\.setModel\(/,
	/** A transcript record of a model. */
	modelRecord: /\.appendModelChange\(/,
	/** A transcript record of an effort. */
	effortRecord: /\.appendThinkingLevelChange\(/,
	/** A role setting, global or project. */
	role: /\.set(?:Project)?ModelRole\(/,
	/** The global default effort. */
	defaultEffort: /cfgDefaultThinkingLevel\.set\(/,
	/** A rebuild of the installed context outside a transition. */
	rebuild: /replaceMessages\(.*buildDisplaySessionContext\(/,
} as const;

type Primitive = keyof typeof PRIMITIVES;

const PUBLISH = "writes inside a commit's publish step";
const NOT_A_SELECTION = "writes no model selection";

/** `file`, `Owner.member`, primitive: calls, and why they may be made. */
const EXPECTED: Array<[string, string, Primitive, number, string]> = [
	// The commit and the callers that go through it.
	["session/agent-session.ts", "AgentSession.#commitModelSelection", "commit", 1, "the commit itself (its doc)"],
	["session/agent-session.ts", "AgentSession.#commitModelSelection", "select", 2, "the commit's step"],
	["session/agent-session.ts", "AgentSession.#selectModelWithProviderSessionReset", "select", 1, "its own doc"],
	[
		"session/agent-session.ts",
		"AgentSession.#selectModelWithProviderSessionReset",
		"requested",
		1,
		"the step's write",
	],
	["session/agent-session.ts", "AgentSession.#writeRequestedModel", "select", 1, "its own doc"],
	["session/agent-session.ts", "AgentSession.#writeRequestedModel", "requested", 1, "the step's write (a kept route)"],
	["session/agent-session.ts", "AgentSession.#serveRequestedRoute", "route", 1, "the route the step serves"],
	["session/agent-session.ts", "AgentSession.constructor", "commit", 1, "the model controls' host adapter"],
	["session/agent-session.ts", "AgentSession.#adoptSwitchModel", "commit", 1, "a switch's adoption commits"],
	["session/agent-session.ts", "AgentSession.#startTaggedPrewalkSwitch", "commit", 1, "a tagged withdrawal commits"],
	["session/agent-session.ts", "AgentSession.#startTaggedPrewalkSwitch", "modelRecord", 1, PUBLISH],
	["session/agent-session.ts", "AgentSession.#startTaggedPrewalkSwitch", "effortRecord", 1, PUBLISH],
	["session/model-controls.ts", "ModelControlsHost.commitModelSelection", "commit", 1, "the host interface"],
	["session/model-controls.ts", "ModelControls.#commitAndSync", "commit", 2, "its doc and its commit"],
	["session/model-controls.ts", "ModelControls.setModel", "commit", 1, "people, extensions, role choices"],
	["session/model-controls.ts", "ModelControls.setPreparedTemporaryModel", "commit", 1, "temporary, prewalk, plan"],
	["session/model-controls.ts", "ModelControls.#cycleScopedModel", "commit", 1, "the scoped cycle"],
	["session/model-controls.ts", "ModelControls.#cycleAvailableModel", "commit", 1, "the available cycle"],
	["session/model-controls.ts", "ModelControls.#recordModel", "modelRecord", 1, PUBLISH],
	["session/model-controls.ts", "ModelControls.setModel", "role", 1, PUBLISH],
	["session/model-controls.ts", "ModelControls.setThinkingLevel", "effortRecord", 2, "an effort selection's record"],
	["session/model-controls.ts", "ModelControls.setThinkingLevel", "defaultEffort", 2, "an effort selection's default"],
	[
		"session/model-controls.ts",
		"ModelControls.restoreThinkingState",
		"effortRecord",
		1,
		"a preparation's effort undo",
	],
	// Writes that make no selection.
	[
		"session/model-controls.ts",
		"ModelControls.#resolveAutoThinkingLevel",
		"effortRecord",
		1,
		`${NOT_A_SELECTION}: the level auto thinking resolves for a turn, and no turn runs inside a switch`,
	],
	["session/agent-session.ts", "AgentSession.constructor", "requested", 1, `${NOT_A_SELECTION}: the initial model`],
	[
		"session/agent-session.ts",
		"AgentSession.#reapplyContextWindowPolicy",
		"requested",
		2,
		`${NOT_A_SELECTION}: the same model refitted to the context-window policy`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.#rebindActiveModelAfterModelDiscovery",
		"requested",
		1,
		`${NOT_A_SELECTION}: the same model rebound to the description discovery found`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.#refreshActiveModelDescription",
		"requested",
		1,
		`${NOT_A_SELECTION}: the same model with a refreshed description`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.#refreshLazyLocalContext",
		"requested",
		1,
		`${NOT_A_SELECTION}: the same local model with the context window its backend reports`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.switchSession",
		"requested",
		1,
		`${NOT_A_SELECTION}: a rollback restores the model it had, or keeps the one selected while the switch ran`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.switchSession",
		"route",
		1,
		`${NOT_A_SELECTION}: a rollback restores the route it had, or keeps the one selected while the switch ran`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.switchSession",
		"modelRecord",
		1,
		`${NOT_A_SELECTION}: the switch records the explicit model it adopted, never over a later selection`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.newSession",
		"effortRecord",
		1,
		`${NOT_A_SELECTION}: a new session records the effort it starts with`,
	],
	[
		"session/agent-session.ts",
		"AgentSession.#publishModelSwitch",
		"rebuild",
		1,
		`${NOT_A_SELECTION}: the context rebuilt for a route published in a commit's step`,
	],
	[
		"collab/guest.ts",
		"CollabGuestLink.#applyFrame",
		"rebuild",
		2,
		`${NOT_A_SELECTION}: the replica's raw rebuild after an entry; it runs no adoption (a guest keeps its model)`,
	],
	[
		"collab/guest.ts",
		"CollabGuestLink.#applyHostState",
		"route",
		1,
		`${NOT_A_SELECTION}: a guest serves the model the host's state frame names`,
	],
	[
		"sdk.ts",
		"createAgentSessionScoped.-",
		"modelRecord",
		2,
		`${NOT_A_SELECTION}: startup records the model a new session starts on`,
	],
	[
		"sdk.ts",
		"createAgentSessionScoped.-",
		"effortRecord",
		1,
		`${NOT_A_SELECTION}: startup records the effort a new session starts with`,
	],
	[
		"task/executor.ts",
		"runSubprocessOnThisThread.-",
		"modelRecord",
		1,
		`${NOT_A_SELECTION}: a subagent's transcript records the model it starts on`,
	],
	[
		"modes/controllers/selector-controller.ts",
		"SelectorController.#showModelHub",
		"role",
		6,
		"a role the live session does not serve (a shadowed default, another role, an unassign), or the project role a selection writes in its publish step",
	],
	[
		"modes/controllers/selector-controller.ts",
		"SelectorController.#showModelHub",
		"defaultEffort",
		2,
		`${NOT_A_SELECTION}: the default effort with a shadowed default role the live session does not serve`,
	],
	["modes/setup.ts", "createSetupHost.-", "role", 1, PUBLISH],
	[
		"config/model-presets.ts",
		"writePresetRoles.-",
		"role",
		3,
		`${NOT_A_SELECTION}: a preset's role settings, written under its lock before it selects through setModel`,
	],
	[
		"config/model-presets.ts",
		"writePresetRoles.-",
		"defaultEffort",
		1,
		`${NOT_A_SELECTION}: a preset's default effort, written under its lock before it selects through setModel`,
	],
	[
		"cli/setup-cli.ts",
		"buildSpeechComponents.-",
		"role",
		2,
		`${NOT_A_SELECTION}: the dictation and speech roles, which the live session never serves`,
	],
	[
		"thread/services/settings.ts",
		"replayWrite.-",
		"role",
		2,
		`${NOT_A_SELECTION}: a settings mirror replays a write its owner made`,
	],
];

const TOP =
	/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
const MEMBER =
	/^\t(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*(#?[A-Za-z_$][\w$]*)\s*[<(]/;

/** Every primitive call under `src`, keyed `file|Owner.member|primitive`, with its count. */
function census(): Map<string, number> {
	const calls = new Map<string, number>();
	const files = fs.readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts"));
	for (const file of files.sort()) {
		let kind = "-";
		let owner = "-";
		let member = "-";
		for (const line of fs.readFileSync(path.join(SRC, file), "utf8").split("\n")) {
			const top = TOP.exec(line);
			if (top) [kind, owner, member] = [top[1], top[2], "-"];
			const inner = MEMBER.exec(line);
			if (inner && (kind === "class" || kind === "interface")) member = inner[1];
			const text = line.trim();
			if (text.startsWith("//") || text.startsWith("*") || text.startsWith("/*")) continue;
			for (const [primitive, pattern] of Object.entries(PRIMITIVES)) {
				if (!pattern.test(line)) continue;
				const key = `${file.split(path.sep).join("/")}|${owner}.${member}|${primitive}`;
				calls.set(key, (calls.get(key) ?? 0) + 1);
			}
		}
	}
	return calls;
}

// If this regresses, a caller writes a model, a route, a selection record, a role setting or a default effort outside
// the one commit, where an older selection can write over a newer one; or the census no longer finds what it lists.
it("finds every caller of the model-setting primitives in the commit or in a listed write that selects nothing", () => {
	const found = census();
	// The control: the census enumerates real callers, so an empty census cannot pass.
	expect(found.get("session/model-controls.ts|ModelControls.setModel|commit")).toBe(1);
	const expected = new Map(
		EXPECTED.map(([file, member, primitive, count]) => [`${file}|${member}|${primitive}`, count]),
	);
	const unlisted = [...found]
		.filter(([key, count]) => expected.get(key) !== count)
		.map(([key, count]) => `${key} x${count}`);
	const gone = [...expected].filter(([key]) => !found.has(key)).map(([key]) => key);
	expect({ unlisted, gone }).toEqual({ unlisted: [], gone: [] });
});
