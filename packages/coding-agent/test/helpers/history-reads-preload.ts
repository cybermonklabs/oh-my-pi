/**
 * Preloaded into a CLI child (`bun --preload <this file> src/cli.ts …`): records each call of the `SessionManager`
 * readers that need the entries before a newest compaction's cut, the to-do HUD's reading, and each history load,
 * with whether the manager held every entry then, the stack of the call and the manager's transcript load counts; and
 * each agent the registry registers. Each record is one JSON line appended to the file `OMP_TEST_HISTORY_READS` names
 * as it happens, so a child that exits through `process.reallyExit` (which skips the `exit` event) still leaves them.
 * A test reads them with {@link readHistoryReads} to tell how the child opened its session, which reader met the cut,
 * and which agents a resume restored. It changes nothing the child does.
 */
import * as fs from "node:fs";
import { AgentRegistry, type RegisterInput } from "../../src/registry/agent-registry";
import { SessionManager } from "../../src/session/session-manager";

/** One recorded reader call. */
export interface HistoryRead {
	method: string;
	/** `isHistoryLoaded()` when the call began. */
	loaded: boolean;
	/** The reason a `loadHistory` call gave. */
	reason?: string;
	/** Whether the call threw, and what. */
	threw?: string;
	/** The frames of the call's stack in the coding agent's sources, innermost first. */
	frames: string[];
}

/** An agent the registry registered: the fields a restore sets. */
export interface RegisteredAgent {
	id: string;
	kind: string;
	status: string | undefined;
	parentId: string | undefined;
	sessionFile: string | undefined;
	/** The frames of the registration's stack in the coding agent's sources, innermost first. */
	frames: string[];
}

/** What a child recorded. */
export interface HistoryReadsReport {
	reads: HistoryRead[];
	registered: RegisteredAgent[];
	/** The manager's transcript load counts at the child's last record. */
	transcriptLoads: typeof SessionManager.transcriptLoads;
}

type Line =
	| { kind: "read"; read: HistoryRead; loads: typeof SessionManager.transcriptLoads }
	| { kind: "agent"; agent: RegisteredAgent; loads: typeof SessionManager.transcriptLoads };

/** The records a child preloaded with this file wrote to `file`, or undefined when it wrote none. */
export async function readHistoryReads(file: string): Promise<HistoryReadsReport | undefined> {
	if (!(await Bun.file(file).exists())) return undefined;
	const lines = (await Bun.file(file).text())
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as Line);
	return {
		reads: lines.flatMap(line => (line.kind === "read" ? [line.read] : [])),
		registered: lines.flatMap(line => (line.kind === "agent" ? [line.agent] : [])),
		transcriptLoads: lines.at(-1)?.loads ?? { partial: 0, full: 0, history: 0, recovery: 0 },
	};
}

/** The frames of `stack` in the coding agent's sources, innermost first, past the recorder's own. */
function sourceFrames(stack: string | undefined): string[] {
	return (stack ?? "")
		.split("\n")
		.slice(2)
		.map(line => line.trim())
		.filter(line => line.includes("/coding-agent/src/"))
		.slice(0, 14);
}

const out = process.env.OMP_TEST_HISTORY_READS;
if (out) {
	const write = (line: Line) => fs.appendFileSync(out, `${JSON.stringify(line)}\n`);
	const register = AgentRegistry.prototype.register;
	AgentRegistry.prototype.register = function (this: AgentRegistry, input: RegisterInput) {
		const agent = {
			id: input.id,
			kind: input.kind,
			status: input.status,
			parentId: input.parentId,
			sessionFile: input.sessionFile ?? undefined,
			frames: sourceFrames(new Error().stack),
		};
		write({ kind: "agent", agent, loads: { ...SessionManager.transcriptLoads } });
		return register.call(this, input);
	};
	const methods = [
		"getBranch",
		"getBranchView",
		"getEntries",
		"getTree",
		"getChildren",
		"getLabel",
		"captureState",
		"snapshotForReplication",
		"loadHistory",
		// A reader from the to-do reducer's stored state; absent on a build without it.
		"getTodoHud",
	] as const;
	const prototype = SessionManager.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	for (const method of methods) {
		const original = prototype[method];
		if (!original) continue;
		prototype[method] = function (this: SessionManager, ...args: unknown[]) {
			const read: HistoryRead = {
				method,
				loaded: this.isHistoryLoaded(),
				frames: sourceFrames(new Error().stack),
			};
			if (method === "loadHistory" && typeof args[0] === "string") read.reason = args[0];
			try {
				return original.apply(this, args);
			} catch (error) {
				read.threw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
				throw error;
			} finally {
				write({ kind: "read", read, loads: { ...SessionManager.transcriptLoads } });
			}
		};
	}
}
