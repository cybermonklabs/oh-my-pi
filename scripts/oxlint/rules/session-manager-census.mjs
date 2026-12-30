// omp/session-manager-census: the code that holds the full session manager, or makes one, is counted where it is.
//
// Code outside session/session-manager.ts holds the session manager as `SessionJournalView`, a type of the same
// object without its writers (the members that move the leaf, change the file or release the transcript), so
// `check:types` stops those calls through it.
// The full `SessionManager` stays where a manager is made or claimed: the statics of SessionManager, the startup
// openers of main.ts, the foreign-session stores and the openers that PRODUCERS lists. This census keeps that set
// from growing unread. In each file of packages/coding-agent/src but session-manager.ts, per member of the file
// (`Class.member`, a top function's, `const`'s, interface's or type alias's name), it counts:
// - each reference to `SessionManager` in a type (`m: SessionManager`, `Promise<SessionManager>`,
//   `typeof SessionManager`, `import("…").SessionManager`), as `SessionManager`;
// - each value reference to it: `SessionManager.<name>` for a static called or taken (`SessionManager.open(…)`,
//   `const reopen = SessionManager.open`), `SessionManager (value)` for any other (`const { open } = SessionManager`,
//   `x instanceof SessionManager`);
// - each reference to a name of PRODUCERS, called, constructed (`new ClaudeSessionStore(…)`), passed as a value or
//   read as a member (`manager.claimOpenedSession(…)`), under its name;
// - each alias that takes a value named as a session manager (an identifier of MANAGER_RECEIVER of
//   lib/writer-views.mjs, such as sdk.ts's `fullSessionManager` or main.ts's `manager`, or a member read by a
//   `…sessionManager` key, such as `config.sessionManager`) under a name that does not match MANAGER_RECEIVER,
//   with no type annotation: a declaration (`const journal = config.sessionManager`), an assignment, or a
//   destructured property, in a declaration or a parameter (`{ sessionManager: journal }`), as `SessionManager
//   (alias)`. The rules that read a writer name other classes declare too (`branch`, `fork`, `newSession`) read it
//   on a receiver by that name, so such an alias would hide a full manager's writer calls from them, and those
//   checks read a local named `manager` as a manager's name too; an annotated alias holds the type it names,
//   counted when it is the full one.
// The counts must equal CENSUS: a new holder of the full type, or a new caller of a producer, is reported where it
// is, and a count that drops is reported at the file's first line. These are reported too: an import of
// `SessionManager` from another module than session-manager (a barrel); an import or re-export that renames
// `SessionManager` or a producer; a re-export of them that REEXPORTS does not list; a namespace import of
// session-manager (`import * as`, `import("…")` as a type with no name after it); and a dynamic `import()` of it.
//
// What it cannot see: a full manager reached by reflection, through a key built at run time, or through code with no
// static type (`any`); a function of another file that returns the full type and is not in PRODUCERS (its own file
// counts the reference in its return type, and a new such producer must be added to PRODUCERS for its callers to be
// counted); a full manager held under a name MANAGER_RECEIVER does not match from the start (`const journal =
// SessionManager.create(…)` counts the static, not the name); an alias of a value another object hands out under
// a `…Manager` key that is no session manager's (`jobs.asyncJobManager`, update-cli's `manifest.manager`); an
// alias made by a member assignment (`this.#journal = sessionManager`, read by the writer-field rules instead) or
// passed on as an argument (the callee's parameter holds the type it names); a writer called on a full manager
// that a listed member already holds.
import {
	bare,
	enclosingMember,
	FIRST_LINE,
	identifierUse,
	MANAGER_FILE,
	MANAGER_RECEIVER,
	memberKey,
	namedManager,
	namesModule,
	patternKey,
	SCOPE,
	valueParent,
} from "../lib/writer-views.mjs";
import { repoPath } from "../repo-path.mjs";

const RULE_FILE = "scripts/oxlint/rules/session-manager-census.mjs";
const FULL = "SessionManager";
const ALIAS = `${FULL} (alias)`;
/**
 * The key a member read must have for the value to be a session manager's: `…sessionManager`. `…Manager` keys also
 * name the job, settings, MCP and package managers, which other objects hand out (`jobs.asyncJobManager`,
 * update-cli's `manifest.manager`), and no session manager of src is read under one of those.
 */
const SESSION_MANAGER_KEY = /[sS]essionManager$/;

/**
 * `node`'s source name when it is a value named as a session manager, else undefined: the value itself (`x!`,
 * `(x)`, `a?.b` unwrapped), either side of a fallback (`a ?? b`, `a || b`, `c ? a : b`), or the right side of a
 * guard (`a && b` holds `b` when it holds anything, so `a` is read as the guard it is). A plain identifier is a
 * local, and the names an alias may take there are the ones the name-only writer checks read, so that dropping
 * any of them is counted: a local named plainly `manager` is as much a session manager's name to those checks as
 * `sessionManager` is (main.ts's own manager). A member read is another object's property, and names a session
 * manager only by {@link SESSION_MANAGER_KEY}.
 */
function managerNamed(node) {
	const value = bare(node);
	if (value?.type === "LogicalExpression") {
		return value.operator === "&&"
			? managerNamed(value.right)
			: (managerNamed(value.left) ?? managerNamed(value.right));
	}
	if (value?.type === "ConditionalExpression") return managerNamed(value.consequent) ?? managerNamed(value.alternate);
	const inner = value?.type === "ChainExpression" ? value.expression : value;
	if (!namedManager(inner)) return undefined;
	if (inner.type === "Identifier") return inner.name;
	const key = memberKey(inner);
	return key !== undefined && SESSION_MANAGER_KEY.test(key) ? key : undefined;
}

/** The functions, methods and classes outside session-manager.ts that make or return a full session manager. */
const PRODUCERS = {
	openRelocatedSession: "main.ts: opens a session that another process moved",
	openResumeTarget: "main.ts: opens the session `--resume` names",
	openOrCreateSessionById: "main.ts: opens the session an id names, or creates it",
	createSessionManager: "main.ts: the startup's session manager",
	forkIfMovedAwayUnlessExclusive: "main.ts: forks a session that moved away, unless startup holds it alone",
	claimOpenedSession: "main.ts and SessionManager: claims the session startup opened",
	createForeignSessionStore: "foreign-session-import.ts: a store whose `load` returns a full manager",
	ClaudeSessionStore: "claude-session-store.ts: a store whose `load` returns a full manager",
	CodexSessionStore: "codex-session-store.ts: a store whose `load` returns a full manager",
	persistForeignSession: "foreign-session-import.ts: persists an imported session as a full manager",
	placeSession: "session-transfer.ts: places a session that its `open` callback opens",
	forkIfMovedAway: "session-transfer.ts: forks a session that moved away",
	reopenParkedSubagent: "subagent-revive.ts: reopens a parked subagent's session",
	cloneCurrentSession: "SessionManager: on the full type, a full copy (on the view, a view)",
};

/** The re-exports of `SessionManager` or a producer, per file and name, with why. */
const REEXPORTS = {
	"packages/coding-agent/src/index.ts": {
		"*":
			"The package's public entry exports the session-manager module to SDK users, who make and own their " +
			"managers. Code of src imports SessionManager from session-manager itself (`importSource`).",
	},
};

/** Per file, per member: how many of each counted reference it holds. */
const CENSUS = {
	"packages/coding-agent/src/advisor/transcript-recorder.ts": {
		"AdvisorTranscriptRecorder.#manager": { SessionManager: 1 },
		"AdvisorTranscriptRecorder.record": { "SessionManager.open": 1 },
	},
	"packages/coding-agent/src/cleanse/agent.ts": {
		createCleanseAgentRuntime: { "SessionManager.create": 1 },
	},
	"packages/coding-agent/src/cli/models-cli.ts": {
		runModelsListing: { "SessionManager.inMemory": 1 },
	},
	"packages/coding-agent/src/cli/render-cli.ts": {
		runRenderCommand: { "SessionManager.open": 1 },
	},
	"packages/coding-agent/src/cli/session-arg.ts": {
		resolveSessionFileArg: { "SessionManager.getDefaultSessionDir": 1 },
	},
	"packages/coding-agent/src/collab/guest.ts": {
		"CollabGuestLink.#finalizeSnapshot": { "SessionManager.getInheritedProviderPromptCacheKey": 1 },
	},
	"packages/coding-agent/src/commands/complete.ts": {
		completeSessions: { "SessionManager.list": 1 },
	},
	"packages/coding-agent/src/commands/share.ts": {
		"Share.run": { SessionManager: 1, "SessionManager.open": 1 },
	},
	"packages/coding-agent/src/commit/agentic/agent.ts": {
		CommitAgentInput: { SessionManager: 1 },
	},
	"packages/coding-agent/src/export/html/index.ts": {
		exportFromFile: { "SessionManager.open": 1 },
	},
	"packages/coding-agent/src/extensibility/hooks/runner.ts": {
		"HookRunner.constructor": { SessionManager: 1 },
	},
	"packages/coding-agent/src/hindsight/append-entry.ts": {
		persistAppendClaim: { SessionManager: 1 },
		persistAppendMarker: { SessionManager: 1 },
	},
	"packages/coding-agent/src/hindsight/retain-entry.ts": {
		carryRetainPosition: { SessionManager: 1 },
		persistRetainPending: { SessionManager: 1 },
		persistRetainedThrough: { SessionManager: 1 },
	},
	"packages/coding-agent/src/internal-urls/memory-protocol.ts": {
		// `sm`: a registered session's `sessionManager`, the view, read for its cwd.
		memoryRootsFromRegistry: { [ALIAS]: 1 },
	},
	"packages/coding-agent/src/judgment/index.ts": {
		JudgmentUsageLedger: { SessionManager: 1 },
	},
	"packages/coding-agent/src/main.ts": {
		MissingCwdMoveResult: { SessionManager: 1 },
		buildSessionOptions: { SessionManager: 1 },
		claimOpenedSession: { SessionManager: 2, claimOpenedSession: 2 },
		createAcpSessionFactory: { "SessionManager.create": 1, "SessionManager.inMemory": 1 },
		createSessionManager: {
			SessionManager: 2,
			"SessionManager.continueRecent": 2,
			"SessionManager.create": 1,
			"SessionManager.forkFrom": 2,
			"SessionManager.getDefaultSessionDir": 1,
			"SessionManager.inMemory": 1,
			"SessionManager.open": 1,
			claimOpenedSession: 3,
			forkIfMovedAwayUnlessExclusive: 3,
			openOrCreateSessionById: 1,
			openResumeTarget: 1,
		},
		forkIfMovedAwayUnlessExclusive: { SessionManager: 2, forkIfMovedAway: 1 },
		loadSessionPicker: { "SessionManager.listAllForPicker": 1, "SessionManager.renameSessionTitle": 1 },
		moveMissingCwdSessionIfNeeded: { "SessionManager.isFromRemovedWorktree": 1, openRelocatedSession: 1 },
		openOrCreateSessionById: {
			SessionManager: 1,
			"SessionManager.claimStoredSession": 1,
			"SessionManager.createWithSessionId": 1,
			openResumeTarget: 1,
		},
		openRelocatedSession: { SessionManager: 1, "SessionManager.openRelocated": 1 },
		openResumeTarget: {
			SessionManager: 1,
			"SessionManager.open": 1,
			claimOpenedSession: 2,
			forkIfMovedAwayUnlessExclusive: 2,
		},
		runRootCommand: {
			// `replaced`: the full manager the startup resumed on its own, compared with the pick, closed after.
			[ALIAS]: 1,
			SessionManager: 3,
			"SessionManager.isFromRemovedWorktree": 1,
			"SessionManager.listAllForPicker": 1,
			"SessionManager.listForPicker": 1,
			"SessionManager.open": 1,
			claimOpenedSession: 3,
			createForeignSessionStore: 2,
			createSessionManager: 1,
			forkIfMovedAwayUnlessExclusive: 2,
			openRelocatedSession: 1,
			persistForeignSession: 1,
		},
		switchToResumedProject: { SessionManager: 1 },
	},
	"packages/coding-agent/src/memory-backend/recall-entry.ts": {
		findPersistedRecall: { SessionManager: 1 },
		persistRecall: { SessionManager: 1 },
	},
	"packages/coding-agent/src/mnemopi/turn-extraction.ts": {
		RetainedTurnSession: { SessionManager: 1 },
	},
	"packages/coding-agent/src/modes/acp/acp-agent.ts": {
		"AcpAgent.#listStoredSessions": { "SessionManager.list": 1, "SessionManager.listAll": 1 },
		"AcpAgent.extMethod": { "SessionManager.list": 1 },
		"AcpAgent.listSessions": { "SessionManager.getDefaultSessionDir": 1 },
	},
	"packages/coding-agent/src/modes/controllers/selector-controller.ts": {
		"SelectorController.#relocateFromRemovedWorktree": {
			"SessionManager.isFromRemovedWorktree": 1,
			"SessionManager.openRelocated": 1,
		},
		"SelectorController.handleSessionDeleteCommand": { "SessionManager.deleteSessionFile": 1 },
		"SelectorController.showSessionSelector": {
			"SessionManager.deleteSessionFile": 1,
			"SessionManager.listAllForPicker": 1,
			"SessionManager.listForPicker": 1,
			"SessionManager.renameSessionTitle": 1,
			createForeignSessionStore: 1,
			persistForeignSession: 1,
		},
	},
	"packages/coding-agent/src/modes/controllers/tan-command-controller.ts": {
		"TanCommandController.start": { SessionManager: 1, "SessionManager.forkFrom": 1 },
		removeCloneSession: { SessionManager: 1, "SessionManager.deleteSessionFile": 1 },
	},
	"packages/coding-agent/src/modes/controllers/tool-call-block.ts": {
		sessionArtifactPath: { SessionManager: 1 },
	},
	"packages/coding-agent/src/modes/interactive-mode.ts": {
		shouldEnterPlanModeOnStartup: { SessionManager: 1 },
	},
	"packages/coding-agent/src/modes/local-file-editor.ts": {
		sessionLocalProtocolOptions: { SessionManager: 1 },
	},
	"packages/coding-agent/src/modes/subagent-spend-tracker.ts": {
		"SubagentSpendTracker.constructor": { "SessionManager.onJournalSettled": 1 },
	},
	"packages/coding-agent/src/modes/utils/conversation-position.ts": {
		continuesConversation: { SessionManager: 1 },
		conversationPosition: { SessionManager: 1 },
	},
	"packages/coding-agent/src/sdk.ts": {
		CreateAgentSessionOptions: { SessionManager: 1 },
		createAgentSessionScoped: { "SessionManager.create": 1, "SessionManager.getDefaultSessionDir": 1 },
	},
	"packages/coding-agent/src/security/coordinator.ts": {
		"SecurityCoordinator.#run": { "SessionManager.create": 1 },
		SecurityScanSessionFactoryInput: { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/agent-session-types.ts": {
		AgentSessionConfig: { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/agent-session.ts": {
		"AgentSession.#appendToOutgoingJournal": { "SessionManager.open": 1 },
		"AgentSession.#journal": { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/bash-runner.ts": {
		"BashRunner.beginSessionTransition": { cloneCurrentSession: 1 },
	},
	"packages/coding-agent/src/session/claude-session-store.ts": {
		"ClaudeSessionStore.load": { SessionManager: 1, "SessionManager.inMemory": 1 },
	},
	"packages/coding-agent/src/session/codex-session-store.ts": {
		"CodexSessionStore.load": { SessionManager: 1, "SessionManager.inMemory": 1 },
	},
	"packages/coding-agent/src/session/cost-gate.ts": {
		CostLedger: { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/foreign-session-import.ts": {
		createForeignSessionStore: { ClaudeSessionStore: 1, CodexSessionStore: 1 },
		persistForeignSession: { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/foreign-session-store.ts": {
		ForeignSessionStore: { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/provider-fallback-record.ts": {
		ProviderFallbackRecordHost: { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/provider-image-budget.ts": {
		appendImageDrop: { SessionManager: 1 },
		carryImageDrops: { SessionManager: 1 },
		sessionImageDropRecord: { SessionManager: 1 },
	},
	"packages/coding-agent/src/session/session-transfer.ts": {
		appendTransferNotice: { SessionManager: 1 },
		forkIfMovedAway: { SessionManager: 2, "SessionManager.forkFrom": 1 },
		markSessionMoved: { "SessionManager.open": 1 },
		placeSession: { SessionManager: 2 },
		unpackSession: {
			"SessionManager.forkFrom": 1,
			"SessionManager.getDefaultSessionDir": 1,
			"SessionManager.openRelocated": 1,
			placeSession: 2,
		},
	},
	"packages/coding-agent/src/session/turn-recovery.ts": {
		"RecoveryJournal.#leafWriter": { SessionManager: 1 },
		"RecoveryJournal.constructor": { SessionManager: 1 },
		"TurnRecovery.constructor": { SessionManager: 1 },
	},
	"packages/coding-agent/src/spotlight/session.ts": {
		"SpotlightExperiment.#sessionManager": { SessionManager: 1 },
		"SpotlightExperiment.constructor": { SessionManager: 1 },
		startSpotlightExperiment: { SessionManager: 1 },
	},
	"packages/coding-agent/src/spotlight/sink.ts": {
		"ArtifactShapeSink.#sessionManager": { SessionManager: 1 },
		"ArtifactShapeSink.constructor": { SessionManager: 1 },
		readArtifactText: { SessionManager: 1 },
	},
	"packages/coding-agent/src/task/executor.ts": {
		createSubagentRunMonitor: { SessionManager: 1 },
		runSubprocessOnThisThread: {
			SessionManager: 3,
			"SessionManager.forkFrom": 1,
			"SessionManager.inMemory": 1,
			"SessionManager.open": 1,
		},
	},
	"packages/coding-agent/src/task/persisted-revive.ts": {
		createPersistedSubagentReviverFactory: { "SessionManager.peekSessionInit": 1 },
		revivePersistedSubagent: { reopenParkedSubagent: 1 },
	},
	"packages/coding-agent/src/task/seance.ts": {
		resolveSeanceSource: { "SessionManager.listAll": 1 },
	},
	"packages/coding-agent/src/task/subagent-revive.ts": {
		reopenParkedSubagent: { SessionManager: 1, "SessionManager.open": 1 },
		reviveWarmSubagent: { reopenParkedSubagent: 1 },
		warmReviveState: { SessionManager: 1 },
	},
	"packages/coding-agent/src/task/subagent-session-options.ts": {
		SubagentBuildInput: { SessionManager: 1 },
		recordIrcRender: { SessionManager: 1 },
		resolveSubagentIrcRoot: { SessionManager: 1 },
		revivedWakeOptions: { SessionManager: 1 },
		subagentSystemPrompt: { SessionManager: 1 },
	},
	"packages/coding-agent/src/task/workpool.ts": {
		// `live`: the tool session's `sessionManager`, a pick of readers and entry appends, no leaf or file move.
		"WorkPool.#recordDiscards": { [ALIAS]: 1, "SessionManager.appendCustomEntriesToFile": 1 },
	},
	"packages/coding-agent/src/thread/worker-warm-up.ts": {
		warmUpSubagentWorker: { "SessionManager.inMemory": 1 },
	},
	"packages/coding-agent/src/tools/index.ts": {
		ToolSession: { SessionManager: 2 },
	},
	"packages/coding-agent/src/vibe/runtime.ts": {
		VibeParentSession: { SessionManager: 1 },
		"VibeSessionRegistry.#markTerminalRecord": { "SessionManager.peekSessionInit": 1 },
		"VibeSessionRegistry.#retirementOf": { "SessionManager.peekSessionInit": 1 },
	},
};

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"The references to the full SessionManager and the calls of its producers outside session-manager.ts " +
				"are counted per member.",
		},
		messages: {
			unlisted:
				"`{{name}}` in {{member}}: a holder of the full session manager, or a caller of a producer of one, " +
				"that the census does not list. Hold `SessionJournalView` here, or add the count to CENSUS in " +
				`${RULE_FILE} (and the function to PRODUCERS when it returns the full type).`,
			alias:
				"`{{binding}}` in {{member}} takes the session manager named `{{from}}` under a name the name-only " +
				"writer checks do not read (MANAGER_RECEIVER of scripts/oxlint/lib/writer-views.mjs), so a writer " +
				"called on it goes unreported. Keep a session manager's name, annotate the view type " +
				`(\`SessionJournalView\`), or add \`${ALIAS}\` to CENSUS in ${RULE_FILE}.`,
			more:
				"`{{name}}` in {{member}} is a reference beyond the {{expected}} CENSUS counts there in " +
				`${RULE_FILE}. Hold \`SessionJournalView\` here, or raise the count.`,
			fewer:
				"CENSUS counts {{expected}} `{{name}}` in {{member}}, which holds {{found}}. Update the count in " +
				`${RULE_FILE}.`,
			importSource:
				"`SessionManager` is imported from `{{source}}`, not from session-manager: the census reads the class " +
				"by its import. Import it from session/session-manager.",
			renamed:
				"`{{name}}` is imported or exported as `{{local}}`: the census reads it by its own name. Use the name.",
			namespaceImport:
				"A namespace import of session-manager hands its `SessionManager` on under another name. Import the " +
				"names one by one.",
			reexport:
				"`{{name}}` is re-exported here: each module that imports it from here holds the full session manager " +
				`unread. Import it from its own module, or add the re-export to REEXPORTS in ${RULE_FILE} with why.`,
			staleReexport: `REEXPORTS lists \`{{name}}\` in this file, which no longer re-exports it. Remove it from ${RULE_FILE}.`,
			dynamicImport:
				"A dynamic `import()` of session-manager hands `SessionManager` on unread. Import it statically.",
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE) || file === MANAGER_FILE) return {};
		const isManagerModule = source => namesModule(file, source, MANAGER_FILE);
		/** Each counted reference: its node, member and name. */
		const sites = [];
		const reexported = new Set();
		const reexport = (node, name) => {
			if (Object.hasOwn(REEXPORTS[file] ?? {}, name)) reexported.add(name);
			else context.report({ node, messageId: "reexport", data: { name } });
		};
		const count = (node, name, data) => sites.push({ node, member: enclosingMember(node), name, data });
		/** Count `binding`, an identifier that takes `value`, as an alias when it drops a session manager's name. */
		const alias = (binding, value) => {
			if (binding?.type !== "Identifier" || binding.typeAnnotation || MANAGER_RECEIVER.test(binding.name)) return;
			const from = managerNamed(value);
			if (from !== undefined) count(binding, ALIAS, { binding: binding.name, from });
		};
		return {
			VariableDeclarator(node) {
				if (node.init) alias(node.id, node.init);
			},
			AssignmentExpression(node) {
				if (node.operator === "=") alias(node.left, node.right);
			},
			ObjectPattern(node) {
				// `{ sessionManager: journal }` and `{ sessionManager: journal = fallback }`, in a declaration or a
				// parameter: the property's key names the manager, the binding drops the name.
				for (const property of node.properties) {
					const key = patternKey(property);
					if (key === undefined || !MANAGER_RECEIVER.test(key)) continue;
					const value = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
					alias(value, { type: "Identifier", name: key });
				}
			},
			Identifier(node) {
				const use = identifierUse(node);
				if (use === "specifier" || use === "declaration") return;
				if (node.name === FULL) {
					if (use === "type") {
						count(node, FULL);
						return;
					}
					const { parent, child } = valueParent(node);
					const key =
						parent?.type === "MemberExpression" && parent.object === child ? memberKey(parent) : undefined;
					count(node, use === "value" && key !== undefined ? `${FULL}.${key}` : `${FULL} (value)`);
					return;
				}
				if (Object.hasOwn(PRODUCERS, node.name)) count(node, node.name);
			},
			Literal(node) {
				// `x["claimOpenedSession"]`: a producer read by a literal key.
				const parent = node.parent;
				if (
					parent?.type === "MemberExpression" &&
					parent.property === node &&
					typeof node.value === "string" &&
					(node.value === FULL || Object.hasOwn(PRODUCERS, node.value))
				) {
					count(node, node.value);
				}
			},
			ImportDeclaration(node) {
				const source = node.source.value;
				for (const specifier of node.specifiers) {
					if (specifier.type === "ImportNamespaceSpecifier" || specifier.type === "ImportDefaultSpecifier") {
						if (isManagerModule(source)) context.report({ node: specifier, messageId: "namespaceImport" });
						continue;
					}
					const imported = specifier.imported.name ?? specifier.imported.value;
					const local = specifier.local.name;
					if (imported === FULL && !isManagerModule(source)) {
						context.report({ node: specifier, messageId: "importSource", data: { source } });
					}
					if ((imported === FULL || Object.hasOwn(PRODUCERS, imported)) && local !== imported) {
						context.report({ node: specifier, messageId: "renamed", data: { name: imported, local } });
					}
				}
			},
			ExportNamedDeclaration(node) {
				for (const specifier of node.specifiers ?? []) {
					const local = specifier.local.name ?? specifier.local.value;
					const exported = specifier.exported.name ?? specifier.exported.value;
					const name = local === FULL || Object.hasOwn(PRODUCERS, local) ? local : undefined;
					if (name === undefined) continue;
					if (exported !== local) {
						context.report({ node: specifier, messageId: "renamed", data: { name, local: exported } });
					}
					reexport(specifier, name);
				}
			},
			ExportAllDeclaration(node) {
				if (isManagerModule(node.source.value)) reexport(node, "*");
			},
			ImportExpression(node) {
				if (node.source.type === "Literal" && isManagerModule(node.source.value)) {
					context.report({ node, messageId: "dynamicImport" });
				}
			},
			TSImportType(node) {
				// oxlint gives the module as `source`; typescript-estree gives it as `argument`, a literal type.
				const argument = node.source ?? node.argument;
				const literal = argument?.type === "TSLiteralType" ? argument.literal : argument;
				if (literal?.type === "Literal" && isManagerModule(literal.value) && !node.qualifier) {
					context.report({ node, messageId: "namespaceImport" });
				}
			},
			"Program:exit"() {
				const byKey = new Map();
				for (const site of sites) {
					const key = `${site.member}\u0000${site.name}`;
					if (!byKey.has(key)) byKey.set(key, { member: site.member, name: site.name, nodes: [] });
					byKey.get(key).nodes.push(site);
				}
				const listed = CENSUS[file] ?? {};
				for (const { member, name, nodes } of byKey.values()) {
					const expected = listed[member]?.[name] ?? 0;
					for (const site of nodes.slice(expected)) {
						const data = { name, member, expected, ...site.data };
						const messageId = expected > 0 ? "more" : name === ALIAS ? "alias" : "unlisted";
						context.report({ node: site.node, messageId, data });
					}
				}
				for (const [member, names] of Object.entries(listed)) {
					for (const [name, expected] of Object.entries(names)) {
						const found = byKey.get(`${member}\u0000${name}`)?.nodes.length ?? 0;
						if (found < expected) {
							context.report({ loc: FIRST_LINE, messageId: "fewer", data: { name, member, expected, found } });
						}
					}
				}
				for (const name of Object.keys(REEXPORTS[file] ?? {})) {
					if (!reexported.has(name))
						context.report({ loc: FIRST_LINE, messageId: "staleReexport", data: { name } });
				}
			},
		};
	},
};
