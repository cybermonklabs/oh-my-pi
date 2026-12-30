/**
 * Process-wide state a top-level session publishes for callers that name no session: the skill and rule snapshots
 * `skill://` and `rule://` fall back to ({@link getActiveSkills}, {@link getActiveRules}), the `local://` override
 * ({@link LocalProtocolHandler.setOverride}) and the session MCP manager {@link MCPManager.instance} names (what
 * `mcp://`, a revived subagent and a vibe worker reach for when their caller has none). The TUI's `skill://`
 * completion, a worker thread's rules and a TUI hyperlink read them.
 *
 * Holds stack, like the settings holds (`bindEffects`, `initializeWithSettings`): the newest outstanding hold is
 * published, and releasing it hands the snapshots back to the previous hold or, once none is left, to what the process
 * held before the first one. A hold without `local://` options or without an MCP manager leaves that one to the newest
 * hold that has it. The MCP manager has its own session slot ({@link MCPManager.setSessionInstance}), so a host's
 * instance and a deferred load stay apart from it and are what callers read once no hold has one. A hold's later
 * lists (a prompt rebuild's rules) replace its own and are published only while it is the newest, so an older
 * session's refresh never takes the snapshots from a newer one.
 */
import { getActiveRules, type Rule, setActiveRules } from "./capability/rule";
import { getActiveSkills, type Skill, setActiveSkills } from "./extensibility/skills";
import { LocalProtocolHandler, type LocalProtocolOptions } from "./internal-urls/local-protocol";
import { MCPManager } from "./mcp/manager";

/** What one session publishes while it holds the process snapshots. */
export interface ProcessSnapshots {
	skills: readonly Skill[];
	rules: readonly Rule[];
	/** The caller's `local://` mapping; undefined leaves the override to other holds. */
	localProtocolOptions?: LocalProtocolOptions;
	/** The session's own MCP manager; undefined leaves the session slot to other holds. */
	mcpManager?: MCPManager;
}

/** One session's hold on the process snapshots ({@link holdProcessSnapshots}). */
export interface ProcessSnapshotHold {
	/** Replaces this hold's skills; published while the hold is the newest. */
	readonly setSkills: (skills: readonly Skill[]) => void;
	/** Replaces this hold's rules; published while the hold is the newest. */
	readonly setRules: (rules: readonly Rule[]) => void;
	/** Ends the hold and hands the snapshots back. Idempotent; never ends another holder's hold. */
	readonly release: () => void;
}

const holds: ProcessSnapshots[] = [];
/** What the process published before the first outstanding hold; published again once the last is released. */
let unheld: ProcessSnapshots | undefined;

/** Publishes `snapshots` until the returned hold is released (see the module comment for the stacking). */
export function holdProcessSnapshots(snapshots: ProcessSnapshots): ProcessSnapshotHold {
	if (holds.length === 0) {
		unheld = {
			skills: getActiveSkills(),
			rules: getActiveRules(),
			localProtocolOptions: LocalProtocolHandler.getOverride(),
		};
	}
	const hold: ProcessSnapshots = { ...snapshots };
	holds.push(hold);
	publish();
	return {
		// A later list republishes only its own slot, and only while this hold is the newest: a host's direct
		// `setOverride` between holds and releases is not rewritten by a skill reload or a rebuild.
		setSkills: skills => {
			hold.skills = skills;
			if (holds.at(-1) === hold && getActiveSkills() !== skills) setActiveSkills(skills);
		},
		setRules: rules => {
			hold.rules = rules;
			if (holds.at(-1) === hold && getActiveRules() !== rules) setActiveRules(rules);
		},
		release: () => {
			const index = holds.indexOf(hold);
			if (index === -1) return;
			holds.splice(index, 1);
			publish();
			if (holds.length === 0) unheld = undefined;
		},
	};
}

/** Publishes every slot from the newest holds, on a hold or a release. */
function publish(): void {
	const newest = holds.at(-1) ?? unheld;
	if (!newest) return;
	// Each setter runs only on a change: `setActiveRules` notifies observers (worker threads mirror the rules).
	if (getActiveSkills() !== newest.skills) setActiveSkills(newest.skills);
	if (getActiveRules() !== newest.rules) setActiveRules(newest.rules);
	const local =
		holds.findLast(hold => hold.localProtocolOptions !== undefined)?.localProtocolOptions ??
		unheld?.localProtocolOptions;
	if (LocalProtocolHandler.getOverride() !== local) LocalProtocolHandler.setOverride(local);
	const mcp = holds.findLast(hold => hold.mcpManager !== undefined)?.mcpManager;
	if (MCPManager.sessionInstance() !== mcp) MCPManager.setSessionInstance(mcp);
}
