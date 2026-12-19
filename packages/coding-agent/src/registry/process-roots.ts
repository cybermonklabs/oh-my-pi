/**
 * The top-level sessions ("roots") of this process that are live or closing, each from its creation until its
 * dispose has ended. A root owns the agents of its tree: those recording its root owner token
 * ({@link AgentRef.rootOwner}), and an agent recording none whose transcript lies most deeply in the root's current
 * transcript tree, or, contained by no root, under the root's agent id when no other root holds that id.
 *
 * Module state of the main thread, where every top-level session runs: a session built off the main thread is a
 * subagent. The global agent lifecycle reads it to decide which agents a root's close releases.
 */
import * as path from "node:path";
import type { AgentRef, AgentRegistryApi } from "./agent-registry";
import { sessionFileBelongsToRoot } from "./persisted-agents";

/** A live or closing top-level session, as the ledger sees it. */
export interface ProcessRoot {
	/** The agent id the root holds (`Main` for most). */
	readonly agentId: string;
	/** The root owner token its agents record; undefined until its registry ref has one. */
	owner(): string | undefined;
	/** The transcript the root holds now; undefined for a session kept in memory. */
	transcript(): string | undefined;
}

const roots = new Set<ProcessRoot>();

/** Enter `root` into the ledger; returns its retirement. */
export function addProcessRoot(root: ProcessRoot): () => void {
	roots.add(root);
	return () => {
		roots.delete(root);
	};
}

/** The live and closing roots of the process. */
export function processRoots(): ReadonlySet<ProcessRoot> {
	return roots;
}

/** A root's transcript, with `holding` standing in for the transcript a departing root still holds at its handoff. */
interface Holding {
	root: ProcessRoot;
	transcript: string;
}

/**
 * The root whose transcript tree contains `file` most deeply: `"none"` when no root's tree contains it, `"tie"` when
 * two roots contain it equally deeply (two in-memory views of one file), else that root.
 */
export function deepestRootContaining(file: string, holding?: Holding): ProcessRoot | "none" | "tie" {
	let best: ProcessRoot | undefined;
	let bestDepth = -1;
	let tie = false;
	for (const root of roots) {
		const transcript = holding && root === holding.root ? holding.transcript : root.transcript();
		if (!transcript || !sessionFileBelongsToRoot(file, transcript)) continue;
		const depth = path.resolve(transcript).length;
		if (depth > bestDepth) {
			best = root;
			bestDepth = depth;
			tie = false;
		} else if (depth === bestDepth) {
			tie = true;
		}
	}
	if (!best) return "none";
	return tie ? "tie" : best;
}

/**
 * Whether the root that `owner` names owns `ref`, an agent under its agent id `ancestorId`. A ref recording a root
 * owner belongs to that owner. A ref recording none belongs to the unique root whose current transcript tree contains
 * its transcript most deeply; contained by no root (or kept in memory), to the closing root when no other root holds
 * `ancestorId`.
 */
export function rootOwnsAgent(ref: AgentRef, owner: string, ancestorId: string): boolean {
	if (ref.rootOwner !== undefined) return ref.rootOwner === owner;
	const container = typeof ref.sessionFile === "string" ? deepestRootContaining(ref.sessionFile) : "none";
	if (container === "tie") return false;
	if (container !== "none") return container.owner() === owner;
	for (const root of roots) if (root.agentId === ancestorId && root.owner() !== owner) return false;
	return true;
}

/** Whether a live or closing root holds the root owner token `owner`. */
export function isLiveRootOwner(owner: string): boolean {
	for (const root of roots) if (root.owner() === owner) return true;
	return false;
}

/**
 * Whether a roster scan of the root that `owner` names may record that owner on the agent whose transcript is `file`:
 * no root's tree contains it (the ledger says nothing against the scan's own root), or that root is its unique deepest
 * container. Another root holding it more deeply, or a tie, leaves it ownerless.
 */
export function rootMayClaim(file: string, owner: string): boolean {
	const container = deepestRootContaining(file);
	if (container === "none") return true;
	return container !== "tie" && container.owner() === owner;
}

/**
 * Bind `ref`, recording no root owner, to the root that verifies as its own: the unique root whose current transcript
 * tree (with `holding` for a departing root) contains its transcript most deeply. With `only`, bind it only to that
 * root. Binds the exact record through the registry's guarded bind; returns whether it bound.
 */
export function bindToContainingRoot(
	registry: AgentRegistryApi,
	ref: AgentRef,
	options: { holding?: Holding; only?: ProcessRoot } = {},
): boolean {
	if (ref.rootOwner !== undefined || typeof ref.sessionFile !== "string") return false;
	const container = deepestRootContaining(ref.sessionFile, options.holding);
	if (container === "none" || container === "tie") return false;
	if (options.only && container !== options.only) return false;
	const owner = container.owner();
	return owner !== undefined && registry.bindRootOwner(ref.id, owner, ref);
}

/**
 * A root's transcript handoff (`/new`, a resume, a fork), just before its session manager releases its claim on
 * `previous`: bind to the root the refs with a live session under `previous` that verify as its own while it still
 * holds that file. A parked ref stays unbound: the root that next revives it while it is its deepest container owns it.
 */
export function bindAtHandoff(registry: AgentRegistryApi, root: ProcessRoot, previous: string): void {
	for (const ref of registry.list()) {
		if (!ref.session || typeof ref.sessionFile !== "string") continue;
		if (!sessionFileBelongsToRoot(ref.sessionFile, previous)) continue;
		bindToContainingRoot(registry, ref, { holding: { root, transcript: previous }, only: root });
	}
}
