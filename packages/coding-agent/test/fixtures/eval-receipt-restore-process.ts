import { Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { restoreSession } from "../../src/task/restore";
import { restoringSessionManager } from "../helpers/restoring-session-manager";

async function restoreJournal(file: string) {
	// The journals can contain the same agent ID. Give each restore a fresh registry.
	AgentRegistry.resetGlobalForTests();
	const journal = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
	const entries = journal.getEntries();
	const leaf = journal.getLeafId();
	await journal.close();

	// Stop at the launch boundary so restore can be observed without credentials or a model server.
	const registrations: string[] = [];
	const outcome = await restoreSession({
		sessionManager: restoringSessionManager(file, entries, leaf),
		asyncJobManager: {
			register(_type: string, label: string, _run: unknown, options?: { id?: string }) {
				const id = options?.id ?? label;
				registrations.push(id);
				return id;
			},
		},
		settings: Settings.isolated(),
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession);
	return { ...outcome, registrations };
}

const files = Bun.argv.slice(2);
if (files.length === 0) throw new Error("Expected a parent journal file");
const outcomes = [];
for (const file of files) {
	outcomes.push(await restoreJournal(file));
}
process.stdout.write(JSON.stringify(files.length === 1 ? outcomes[0] : outcomes));
