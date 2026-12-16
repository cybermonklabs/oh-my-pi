/**
 * The process-wide state a top-level session publishes for callers that name no session: the skill and rule lists
 * `skill://` and `rule://` fall back to ({@link getActiveSkills}, {@link getActiveRules}), which the TUI's `skill://`
 * completion and a worker thread's rules read; the `local://` override ({@link localProtocolOverride}), which a TUI
 * hyperlink reads; and the MCP manager `MCPManager.instance()` names ({@link mcpManagerInstance}), which `mcp://`
 * without a session, a revived subagent and a vibe worker fall back to.
 *
 * Holds stack, like the settings holds (`bindEffects`, `initializeWithSettings`): the newest outstanding hold is
 * published, and releasing it hands the lists back to the previous hold or, once none is left, to what the process
 * held before the first one. A list set outside the holds in the meantime (a worker thread mirrors its host's rules)
 * stays, unless the newest hold published over it since. A hold's later lists (a skill reload, a prompt rebuild's
 * rules) replace its own and are published only while it is the newest, so an older session's refresh never takes the
 * lists from a newer one. The `local://` override and the MCP manager each have their own stack, which only holds that
 * bring one join, with the same rules and their own record of what the process had before their first hold. This module
 * owns both values; `LocalProtocolHandler` and `MCPManager` read and install them here.
 */
import { getActiveRules, type Rule, setActiveRules } from "../capability/rule";
import { getActiveSkills, type Skill, setActiveSkills } from "../extensibility/skills";
import type { LocalProtocolOptions } from "../internal-urls/local-protocol";
import type { MCPManager } from "../mcp/manager";

/** What one session publishes while it holds the process snapshots. */
export interface ProcessSnapshots {
	skills: readonly Skill[];
	rules: readonly Rule[];
	/** The session's `local://` mapping; undefined leaves the override to other holds. */
	localProtocolOptions?: LocalProtocolOptions;
	/** The session's own MCP manager; undefined leaves the process instance to other holds. */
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

/** The lists every hold publishes. */
type Lists = Pick<ProcessSnapshots, "skills" | "rules">;

/** One outstanding hold's lists, and its number: how many holds had been taken when it was. */
interface Held extends Lists {
	readonly number: number;
}

const holds: Held[] = [];
/** How many holds have been taken so far, outstanding or not. */
let taken = 0;
/** What the process published before the first outstanding hold; published again once the last is released. */
let unheld: Lists | undefined;

/** Publishes `snapshots` until the returned hold is released (see the module comment for the stacking). */
export function holdProcessSnapshots(snapshots: ProcessSnapshots): ProcessSnapshotHold {
	if (holds.length === 0) unheld = { skills: getActiveSkills(), rules: getActiveRules() };
	const hold: Held = { skills: snapshots.skills, rules: snapshots.rules, number: ++taken };
	holds.push(hold);
	publish();
	const releaseLocalProtocol = snapshots.localProtocolOptions && localProtocol.hold(snapshots.localProtocolOptions);
	const releaseMcpManager = snapshots.mcpManager && mcp.hold(snapshots.mcpManager);
	return {
		setSkills: skills => {
			hold.skills = skills;
			if (holds.at(-1) === hold && getActiveSkills() !== skills) setActiveSkills(skills);
		},
		setRules: rules => {
			hold.rules = rules;
			if (holds.at(-1) === hold && getActiveRules() !== rules) setActiveRules(rules);
		},
		release: () => {
			releaseMcpManager?.();
			releaseLocalProtocol?.();
			const index = holds.indexOf(hold);
			if (index === -1) return;
			holds.splice(index, 1);
			publish(hold);
			if (holds.length === 0) unheld = undefined;
		},
	};
}

/** How many holds have been taken so far: a mark to pass to {@link isProcessSnapshotHeldSince}. */
export function processSnapshotHoldMark(): number {
	return taken;
}

/**
 * Whether a hold taken after `mark` ({@link processSnapshotHoldMark}) is still outstanding: of the lists, or of the
 * `local://` mapping or the MCP manager, which only the holds that bring one take.
 */
export function isProcessSnapshotHeldSince(
	mark: number,
	value: "lists" | "localProtocolOptions" | "mcpManager" = "lists",
): boolean {
	if (value === "localProtocolOptions") return localProtocol.heldSince(mark);
	if (value === "mcpManager") return mcp.heldSince(mark);
	return (holds.at(-1)?.number ?? 0) > mark;
}

/**
 * Whether `candidate` may still be published as the `local://` mapping or the MCP manager: false once its owner withdrew
 * it ({@link ProcessValue.withdraw}). A hold and a starting session's factory reads both ask this.
 */
export function isProcessSnapshotPublishable(value: "localProtocolOptions" | "mcpManager", candidate: object): boolean {
	return (value === "mcpManager" ? mcp : localProtocol).publishable(candidate);
}

function publish(released?: Lists): void {
	const newest = holds.at(-1) ?? unheld;
	if (!newest) return;
	const skills = getActiveSkills();
	if (skills !== newest.skills && (!released || skills === released.skills)) setActiveSkills(newest.skills);
	const rules = getActiveRules();
	if (rules !== newest.rules && (!released || rules === released.rules)) setActiveRules(newest.rules);
}

/**
 * A process-wide value that sessions hold ({@link holdProcessSnapshots}) and that its owner also reads and installs
 * directly: the `local://` override ({@link localProtocolOverride}) and the MCP manager ({@link mcpManagerInstance}).
 */
export interface ProcessValue<T> {
	/** The installed value. */
	get(): T | undefined;
	/** Installs `value` outside the holds, as a host does with its own override; a later release leaves it in place. */
	set(value: T | undefined): void;
	/**
	 * Takes `value` away for good: drops every session's hold of it, never restores it, installs the next value if it
	 * was installed, and keeps any later hold or startup read from publishing it ({@link isProcessSnapshotPublishable}).
	 * The owner of an MCP manager does this just before it disconnects the manager, so no caller that names no session
	 * reaches it, also through a session that reused it or is still starting with it.
	 */
	withdraw(value: T): void;
}

/** One process-wide value with its own stack of holds. */
class HeldValue<T extends object> implements ProcessValue<T> {
	#value: T | undefined;
	readonly #holds: { value: T; number: number }[] = [];
	#unheld: T | undefined;
	#withdrawn = new WeakSet<object>();

	get(): T | undefined {
		return this.#value;
	}

	set(value: T | undefined): void {
		this.#value = value;
	}

	/** Whether `value` may still be published: false once it was withdrawn. */
	publishable(value: object): boolean {
		return !this.#withdrawn.has(value);
	}

	/** Publishes `value` until the returned release runs; the release is idempotent. A withdrawn value is not held. */
	hold(value: T): () => void {
		if (!this.publishable(value)) return () => {};
		if (this.#holds.length === 0) this.#unheld = this.#value;
		const hold = { value, number: ++taken };
		this.#holds.push(hold);
		this.#value = value;
		return () => {
			const index = this.#holds.indexOf(hold);
			if (index === -1) return;
			this.#holds.splice(index, 1);
			if (this.#value === value) this.#value = this.#holds.at(-1)?.value ?? this.#unheld;
			if (this.#holds.length === 0) this.#unheld = undefined;
		};
	}

	withdraw(value: T): void {
		this.#withdrawn.add(value);
		for (let index = this.#holds.length - 1; index >= 0; index--) {
			if (this.#holds[index].value === value) this.#holds.splice(index, 1);
		}
		if (this.#unheld === value) this.#unheld = undefined;
		if (this.#value === value) this.#value = this.#holds.at(-1)?.value ?? this.#unheld;
		if (this.#holds.length === 0) this.#unheld = undefined;
	}

	heldSince(mark: number): boolean {
		return (this.#holds.at(-1)?.number ?? 0) > mark;
	}

	resetForTests(): void {
		this.#holds.length = 0;
		this.#unheld = undefined;
		this.#withdrawn = new WeakSet();
	}
}

const localProtocol = new HeldValue<LocalProtocolOptions>();
const mcp = new HeldValue<MCPManager>();
/** The process `local://` override, which `LocalProtocolHandler` reads and installs. */
export const localProtocolOverride: ProcessValue<LocalProtocolOptions> = localProtocol;
/** The process MCP manager, which `MCPManager.instance()` names and `MCPManager.setInstance` installs. */
export const mcpManagerInstance: ProcessValue<MCPManager> = mcp;

/** Drops every outstanding hold without publishing, so a test that left a session undisposed cannot leak its hold. */
export function resetProcessSnapshotsForTests(): void {
	holds.length = 0;
	unheld = undefined;
	localProtocol.resetForTests();
	mcp.resetForTests();
}
