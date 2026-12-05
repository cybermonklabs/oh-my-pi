/**
 * Opens the session file given as the first argument the way a resume does (`SessionManager.open` on file
 * storage, then an `AgentSession` over it, whose construction runs the readers a session runs at open), runs the
 * `session_start` hooks of the extensions `OMP_TEST_RESUME_EXTENSIONS` names (paths joined by the path delimiter),
 * and prints what the readers and the hooks gave as JSON: the model context, the session's open-time state, the
 * manager's readers, and every action, UI call, log line, error and entry the hooks made. `resume-record.test.ts`
 * runs it on a full session and on the record of its newest compaction plus the entries from the cut on. Each reader
 * at open reads its session reducer: from the record's state plus the entries from the cut on where it can.
 */
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionContextActions,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { branchFactsReducer, sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import "./resume-record-reducers";
import {
	reducerResumeBase,
	sessionReducerIdentities,
	sessionReducersDigest,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";

const file = process.argv[2];
if (!file) throw new Error("Usage: resume-record-open-probe <session file>");
const dir = path.dirname(file);
/** What the hooks did, in order; the session directory reads as `<dir>`, which differs between the two files. */
const trace: unknown[] = [];
const plain = (value: unknown): unknown => {
	try {
		return JSON.parse(JSON.stringify(value ?? null).replaceAll(dir, "<dir>"));
	} catch {
		return String(value);
	}
};
logger.registerLogSink(event => {
	if (event.level === "error" || event.level === "warn" || event.level === "info") {
		trace.push({ log: event.level, message: plain(event.message), context: plain(event.context) });
	}
});
/** An object whose every member is a function that records its call and returns nothing. */
const recorder = <T>(kind: string): T =>
	new Proxy(
		{},
		{
			get: (_target, name) =>
				typeof name === "symbol" || name === "then"
					? undefined
					: (...args: unknown[]) => {
							trace.push({ [kind]: name, args: plain(args) });
							return undefined;
						},
		},
	) as T;

const manager = await SessionManager.open(file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected the bundled anthropic model");
const modelRegistry = new ModelRegistry(authStorage);
const settings = Settings.isolated({ "compaction.enabled": false, "compaction.autoContinue": false });
const extensionPaths = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);
let runner: ExtensionRunner | undefined;
if (extensionPaths.length > 0) {
	const loaded = await loadExtensions(extensionPaths, dir, new EventBus());
	trace.push({ loaded: loaded.extensions.length, loadErrors: plain(loaded.errors) });
	runner = new ExtensionRunner(loaded.extensions, loaded.runtime, dir, manager, modelRegistry, undefined, settings);
	runner.initialize(
		recorder<ExtensionActions>("action"),
		recorder<ExtensionContextActions>("context"),
		undefined,
		recorder<ExtensionUIContext>("ui"),
		"print",
	);
	runner.onError(error => trace.push({ error: plain(error) }));
}
const agent = new Agent({
	initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
	convertToLlm,
});
const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry, extensionRunner: runner });
const before = manager.getEntries().length;
if (runner) {
	await runner.emit({ type: "session_start" });
	await Bun.sleep(500);
}
const checkpoint = session.getCheckpointState();
const observed = {
	context: plain(manager.buildSessionContext()),
	thinkingLevel: session.thinkingLevel ?? null,
	todoPhases: plain(session.getTodoPhases()),
	// The count of messages before a checkpoint comes from the record's path counts, not from this branch.
	checkpoint: checkpoint ? { entryId: checkpoint.checkpointEntryId, startedAt: checkpoint.startedAt } : null,
	completedRewind: plain(session.getLastCompletedRewind()),
	credentialPins: plain([...manager.getCredentialPins()]),
	usage: plain(manager.getUsageStatistics()),
	injectedTtsrRules: manager.buildSessionContext().injectedTtsrRules,
	assignedRole: manager.getLastModelChangeRole({ skipEphemeral: true }) ?? null,
	sessionInit: plain(extractSessionInit([manager.readReducer(sessionFactsReducer).sessionInit ?? []].flat())),
	modelCandidates: plain(manager.readReducer(branchFactsReducer).modelCandidates),
	transfer: plain(manager.readReducer(sessionFactsReducer).transfer),
	// The reducers this process registered, which a record must have been built under for a read to start from it.
	reducers: {
		digest: sessionReducersDigest(),
		identities: plain(sessionReducerIdentities()),
		storeMasksNothing: manager.storeMask() === null,
		recordBase: reducerResumeBase(manager.getEntries(), manager.getBranch(), Date.now())?.record.cutEntryId ?? null,
	},
	appended: manager
		.getEntries()
		.slice(before)
		.map(entry => plain({ ...entry, id: undefined, parentId: undefined, timestamp: undefined, runtime: undefined })),
	trace,
};
process.stdout.write(`${JSON.stringify(observed)}\n`);
await session.dispose();
await manager.close();
authStorage.close();
process.exit(0);
