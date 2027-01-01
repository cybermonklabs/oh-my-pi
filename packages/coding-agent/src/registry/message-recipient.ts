/**
 * The agent a message or a model control that names `named` means to the caller.
 *
 * The registry keeps one agent per id for the whole process, and other sessions' trees can hold agents of the same
 * names. A caller whose transcript places it in a session tree reaches the agents of that tree and the agents no
 * transcript places, never an agent of another tree: the agent registered under the exact id, the sender's parent for
 * `parent`, or the one agent whose id matches ignoring case. Unless the tree holds an agent under the exact id already,
 * it first restores the parked agents of the tree that the name can mean; a lookup that fails refuses, since it proves
 * nothing about what the tree holds. A qualified id (`owner/name`) matches the whole id. A caller no transcript places
 * resolves across the process.
 *
 * A resolved agent comes with its address ({@link AgentRef.address}): a message bound to it goes to that agent or fails,
 * whichever agent holds the id by then.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	artifactsKeyPrefix,
	artifactsTreeStems,
	customSessionStorage,
	type SessionStorage,
	sameSessionStorage,
} from "../session/session-storage";
import { type AgentRef, type AgentRegistryApi, agentTranscriptStorage } from "./agent-registry";
import { callerTreeRoot, ensurePersistedAgentsNamed } from "./persisted-agents";

/**
 * What a name resolves to: a registered agent and its address; a spawn of the caller's that has not registered its
 * agent yet, and the address that agent will have; a name no agent resolves to yet (`all`, or, for a caller that no
 * transcript places, an agent another process runs or a miss); or a refusal.
 */
export type MessageRecipient =
	| { kind: "agent"; id: string; address: number }
	| { kind: "launch"; id: string; address: number }
	| { kind: "name"; id: string }
	| { kind: "refused"; id: string; reason: string };

export interface MessageRecipientQuery {
	registry: AgentRegistryApi;
	senderId: string;
	/** The recipient as the caller named it. */
	named: string;
	/** The caller's own transcript, when it has one. Without it, the nearest transcript of the sender's ancestors. */
	callerFile?: string | null;
	/** The store that holds {@link callerFile}. */
	callerStorage?: SessionStorage;
	/** The address a spawn of the caller's minted for agent `id`, while that spawn has not started the agent. */
	startingJob?: (id: string) => number | undefined;
}

/** The caller's session tree: its root transcript, and the store that holds it (undefined for files). */
interface CallerTree {
	readonly root: string;
	readonly storage: SessionStorage | undefined;
	/** The root's artifacts directory, with a trailing separator, as the store keys it. */
	readonly prefix: string;
	/** For files: the root and its prefix through symbolic links. */
	readonly real?: { readonly root: string; readonly prefix: string };
	/**
	 * For a store: the other spellings of the artifacts directory a scan of the tree reads ({@link artifactsTreeStems}),
	 * each with the root transcript that spelling would name.
	 */
	readonly spellings: readonly { readonly prefix: string; readonly root: string }[];
	/** For each root of {@link spellings} the store was asked about: whether no stored transcript has that key. */
	readonly unclaimed: Map<string, boolean>;
}

function treeOf(root: string, storage: SessionStorage | undefined): CallerTree {
	const prefix = `${root.slice(0, -".jsonl".length)}${path.sep}`;
	if (storage) {
		const spellings = artifactsTreeStems(root.slice(0, -".jsonl".length))
			.map(stem => ({ prefix: artifactsKeyPrefix(stem), root: `${stem}.jsonl` }))
			.filter(spelling => spelling.root !== root);
		return { root, storage, prefix, spellings, unclaimed: new Map() };
	}
	const resolved = path.resolve(root);
	const real = realFile(resolved);
	return {
		root: resolved,
		storage,
		prefix: `${resolved.slice(0, -".jsonl".length)}${path.sep}`,
		real: { root: real, prefix: `${real.slice(0, -".jsonl".length)}${path.sep}` },
		spellings: [],
		unclaimed: new Map(),
	};
}

/** `file` through symbolic links; the path of the deepest directory that exists is resolved, the rest kept. */
function realFile(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch {
		const dir = path.dirname(file);
		return dir === file ? file : path.join(realFile(dir), path.basename(file));
	}
}

/** The ref whose transcript places `ref`: `ref` itself, else its nearest ancestor with a transcript. */
function transcriptAnchor(registry: AgentRegistryApi, ref: AgentRef): AgentRef | undefined {
	const seen = new Set<string>();
	let current: AgentRef | undefined = ref;
	while (current && !current.sessionFile) {
		if (seen.has(current.id) || !current.parentId) return undefined;
		seen.add(current.id);
		current = registry.get(current.parentId);
	}
	return current;
}

/**
 * Whether `ref` is an agent of `tree`: its transcript, or that of its nearest ancestor with one, is the root or lies
 * under the root's artifacts directory in the same store. A store compares the keys it holds, under the key of the
 * root's directory or another spelling of it that no other stored root has ({@link settleSpellings}); files compare
 * the paths, then the paths through links.
 */
function inCallerTree(registry: AgentRegistryApi, ref: AgentRef, tree: CallerTree): boolean {
	const anchor = transcriptAnchor(registry, ref);
	const file = anchor?.sessionFile;
	if (!anchor || !file || !sameSessionStorage(agentTranscriptStorage(anchor), tree.storage)) return false;
	if (tree.storage) {
		if (file === tree.root || file.startsWith(tree.prefix)) return true;
		return tree.spellings.some(
			spelling => file.startsWith(spelling.prefix) && tree.unclaimed.get(spelling.root) === true,
		);
	}
	const resolved = path.resolve(file);
	if (resolved === tree.root || resolved.startsWith(tree.prefix)) return true;
	if (!tree.real) return false;
	const real = realFile(resolved);
	return real === tree.real.root || real.startsWith(tree.real.prefix);
}

/** Whether a caller of `tree` reaches `ref`: an agent of the tree, or one that no transcript places in any tree. */
function reachable(registry: AgentRegistryApi, ref: AgentRef, tree: CallerTree): boolean {
	return inCallerTree(registry, ref, tree) || transcriptAnchor(registry, ref) === undefined;
}

function agentRecipient(ref: AgentRef): MessageRecipient {
	return { kind: "agent", id: ref.id, address: ref.address };
}

/**
 * `ref`'s id and address when the caller reaches it. The address is read before the check: an agent that moves to
 * another transcript takes a new address, so a message bound to it reaches the agent the check placed or no agent.
 */
function reachableTarget(
	registry: AgentRegistryApi,
	ref: AgentRef,
	tree: CallerTree,
): { id: string; address: number } | undefined {
	const address = ref.address;
	return reachable(registry, ref, tree) ? { id: ref.id, address } : undefined;
}

/**
 * Asks the store whether another stored root has a spelling of the tree's artifacts directory that holds the
 * transcript of one of `refs` (or of its nearest ancestor with one), for each spelling not asked about yet. A child
 * can have a key under another spelling than the root's own (a fork's is its normalized path, a child a session
 * opened its absolute path); it is of this tree unless another stored root has that spelling. Undefined when there is
 * nothing to ask.
 */
function settleSpellings(
	registry: AgentRegistryApi,
	tree: CallerTree,
	refs: Iterable<AgentRef | undefined>,
): Promise<void> | undefined {
	const storage = tree.storage;
	if (!storage || tree.spellings.length === 0) return undefined;
	const roots = new Set<string>();
	for (const ref of refs) {
		const anchor = ref && transcriptAnchor(registry, ref);
		const file = anchor?.sessionFile;
		if (!anchor || !file || !sameSessionStorage(agentTranscriptStorage(anchor), storage)) continue;
		if (file === tree.root || file.startsWith(tree.prefix)) continue;
		for (const spelling of tree.spellings) {
			if (file.startsWith(spelling.prefix) && !tree.unclaimed.has(spelling.root)) roots.add(spelling.root);
		}
	}
	if (roots.size === 0) return undefined;
	return (async () => {
		const keys = [...roots];
		// A key-indexed store answers `exists` from the keys it loaded, and another process can have written the root.
		await storage.refresh?.({ paths: keys });
		for (const key of keys) tree.unclaimed.set(key, !(await storage.exists(key)));
	})();
}

/**
 * The transcript of `ref` (or of its nearest ancestor with one) in the tree's store, with the spelling of the tree's
 * artifacts directory it lies under, when another stored root has that spelling ({@link settleSpellings}): the store
 * cannot tell which of the two sessions the agent is of.
 */
function contestedSpelling(
	registry: AgentRegistryApi,
	ref: AgentRef,
	tree: CallerTree,
): { file: string; prefix: string; root: string } | undefined {
	const anchor = transcriptAnchor(registry, ref);
	const file = anchor?.sessionFile;
	if (!anchor || !file || !tree.storage || !sameSessionStorage(agentTranscriptStorage(anchor), tree.storage)) {
		return undefined;
	}
	if (file === tree.root || file.startsWith(tree.prefix)) return undefined;
	const spelling = tree.spellings.find(
		spelling => file.startsWith(spelling.prefix) && tree.unclaimed.get(spelling.root) === false,
	);
	return spelling && { file, ...spelling };
}

function refused(id: string, reason: string): MessageRecipient {
	return { kind: "refused", id, reason };
}

function isParentName(named: string): boolean {
	return named.toLowerCase() === "parent";
}

function isQualified(named: string): boolean {
	return named.includes("/") || named.includes("\\");
}

/** The last segment of a qualified id (`owner/name`), which its transcript is named after. */
function lastSegment(id: string): string {
	return id.slice(Math.max(id.lastIndexOf("/"), id.lastIndexOf("\\")) + 1);
}

/** The registered agents other than advisors whose whole id is `named` ignoring case. */
function caseInsensitiveMatches(registry: AgentRegistryApi, named: string): AgentRef[] {
	const lower = named.toLowerCase();
	return registry.list().filter(ref => ref.kind !== "advisor" && ref.id.toLowerCase() === lower);
}

/**
 * The resolution for a caller that no transcript places: the exact id, the caller's own starting spawn, the sender's
 * parent for `parent`, the one agent whose id matches ignoring case, else the name as given.
 */
function processRecipient(query: MessageRecipientQuery): MessageRecipient {
	const { registry, senderId, named } = query;
	const exact = registry.get(named);
	if (exact) return agentRecipient(exact);
	const launch = query.startingJob?.(named);
	if (launch !== undefined) return { kind: "launch", id: named, address: launch };
	if (isParentName(named)) {
		const parentId = registry.get(senderId)?.parentId;
		const parent = parentId === undefined ? undefined : registry.get(parentId);
		if (parent) return agentRecipient(parent);
		if (parentId) return { kind: "name", id: parentId };
	}
	const [match, ...others] = caseInsensitiveMatches(registry, named);
	return match && others.length === 0 ? agentRecipient(match) : { kind: "name", id: named };
}

/** The transcript that places the caller, and its store. */
function callerAnchor(
	query: Pick<MessageRecipientQuery, "registry" | "senderId" | "callerFile" | "callerStorage">,
): { file: string; storage: SessionStorage | undefined } | undefined {
	const sender = query.registry.get(query.senderId);
	const own = query.callerFile;
	if (typeof own === "string" && own.endsWith(".jsonl")) {
		const storage =
			query.callerStorage ?? (sender && sender.sessionFile === own ? agentTranscriptStorage(sender) : undefined);
		return { file: own, storage: customSessionStorage(storage) };
	}
	const anchor = sender && transcriptAnchor(query.registry, sender);
	const file = anchor?.sessionFile;
	return anchor && file?.endsWith(".jsonl") ? { file, storage: agentTranscriptStorage(anchor) } : undefined;
}

/**
 * The refusal's account of `holder`, an agent of another session's tree that holds the id: which agent holds it, and
 * where its transcript is.
 */
function heldBy(holder: AgentRef): string {
	const where = [
		holder.parentId ? `child of ${holder.parentId}` : undefined,
		holder.sessionFile ? `transcript ${holder.sessionFile}` : undefined,
	].filter(part => part !== undefined);
	return `${holder.id} is an agent of another session in this process${where.length > 0 ? ` (${where.join(", ")})` : ""}`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The caller's session tree, found afresh (a transcript written above the last root found makes that root a
 * subagent's); undefined when no transcript places the caller. A store it cannot read gives the error.
 */
async function findCallerTree(
	query: Pick<MessageRecipientQuery, "registry" | "senderId" | "callerFile" | "callerStorage">,
): Promise<CallerTree | { error: string } | undefined> {
	const anchor = callerAnchor(query);
	if (!anchor) return undefined;
	try {
		const root = await callerTreeRoot(query.registry, anchor.file, anchor.storage);
		return root ? treeOf(root, anchor.storage) : undefined;
	} catch (error) {
		return { error: errorText(error) };
	}
}

/**
 * The agents of `refs` a broadcast from the caller reaches: those of the caller's tree and those no transcript places,
 * or all of them when no transcript places the caller. A tree it cannot read refuses with the reason.
 */
export async function broadcastAudience(
	query: Pick<MessageRecipientQuery, "registry" | "senderId" | "callerFile" | "callerStorage">,
	candidates: () => readonly AgentRef[],
): Promise<{ targets: { id: string; address: number }[] } | { reason: string }> {
	const { registry } = query;
	const tree = await findCallerTree(query);
	if (tree === undefined) return { targets: candidates().map(ref => ({ id: ref.id, address: ref.address })) };
	if ("error" in tree) return { reason: `Could not read this session's agent tree to broadcast: ${tree.error}` };
	const settling = settleSpellings(registry, tree, candidates());
	if (settling) {
		try {
			await settling;
		} catch (error) {
			return { reason: `Could not read this session's agent tree to broadcast: ${errorText(error)}` };
		}
	}
	// Listed, checked and bound at once: the agents the caller reaches now, each at the address it has now.
	const targets: { id: string; address: number }[] = [];
	for (const ref of candidates()) {
		const target = reachableTarget(registry, ref, tree);
		if (target) targets.push(target);
	}
	return { targets };
}

/**
 * The agent `named` means to the caller; see the module comment. It reads the store to find the caller's root
 * transcript, and, unless the caller's tree holds an agent registered under the exact name, the caller's transcripts
 * of that name.
 */
export async function resolveMessageRecipient(query: MessageRecipientQuery): Promise<MessageRecipient> {
	const { registry, senderId, named } = query;
	if (named === "all") return { kind: "name", id: named };
	const tree = await findCallerTree(query);
	if (tree === undefined) return processRecipient(query);
	if ("error" in tree) {
		return refused(named, `Could not read this session's agent tree to find ${named}: ${tree.error}`);
	}
	const canReach = (ref: AgentRef) => reachable(registry, ref, tree);
	const target = (ref: AgentRef | undefined): MessageRecipient | undefined => {
		const found = ref && reachableTarget(registry, ref, tree);
		return found && { kind: "agent", ...found };
	};
	const unreadable = (error: unknown) =>
		refused(named, `Could not read this session's agent tree to find ${named}: ${errorText(error)}`);
	// The store is asked only about the agents each step below examines: an agent the name cannot mean decides
	// nothing, and a store that cannot answer about it must not refuse the message.
	const settleError = async (refs: Iterable<AgentRef | undefined>): Promise<unknown> => {
		try {
			await settleSpellings(registry, tree, refs);
			return undefined;
		} catch (error) {
			return error ?? new Error("unknown error");
		}
	};
	const exactError = await settleError([registry.get(named)]);
	if (exactError !== undefined) return unreadable(exactError);
	const exact = target(registry.get(named));
	if (exact) return exact;
	const launch = query.startingJob?.(named);
	if (launch !== undefined) return { kind: "launch", id: named, address: launch };
	// `parent` can name a parked agent of that name too, which the registry holds only once the lookup restores it:
	// the exact id wins over the sender's parent.
	const parentId = isParentName(named) ? registry.get(senderId)?.parentId : undefined;
	const names = [...new Set([lastSegment(named), ...(parentId ? [lastSegment(parentId)] : [])])];
	const lookup = await ensurePersistedAgentsNamed(registry, tree.root, tree.storage, names);
	if (lookup.failed) return refused(named, `Could not read this session's agents to find ${named}; try again.`);
	// The store is asked about the parent only once the exact id is not this tree's agent: a store that cannot answer
	// about the parent must not refuse a message the exact id takes.
	const restoredError = await settleError([registry.get(named)]);
	if (restoredError !== undefined) return unreadable(restoredError);
	const restored = target(registry.get(named));
	if (restored) return restored;
	const parentError = await settleError([parentId === undefined ? undefined : registry.get(parentId)]);
	if (parentError !== undefined) return unreadable(parentError);
	const parent = target(parentId === undefined ? undefined : registry.get(parentId));
	if (parent) return parent;
	const exactRef = registry.get(named);
	const contested = exactRef && contestedSpelling(registry, exactRef, tree);
	if (contested) {
		return refused(
			named,
			`${named}'s transcript ${contested.file} is under ${contested.prefix}, the artifacts directory of the stored session ${contested.root}; this session's artifacts directory has that path only by another spelling, so ${named} is not known to be an agent of this session.`,
		);
	}
	const matchesError = await settleError(caseInsensitiveMatches(registry, named));
	if (matchesError !== undefined) return unreadable(matchesError);
	const matches = caseInsensitiveMatches(registry, named);
	const own = matches.filter(canReach);
	const [only, ...more] = own;
	const one = more.length === 0 ? target(only) : undefined;
	if (one) return one;
	if (more.length > 0) {
		return refused(
			named,
			`${named} matches several agents of this session (${own.map(ref => ref.id).join(", ")}); use the exact id.`,
		);
	}
	// The registry keeps one agent per id for the whole process, with no key per tree: while an agent of another tree
	// holds the id, this tree's own agent of the name cannot take messages. The refusals below name that holder and
	// deliver to neither agent; once the holder leaves, the lookup restores this tree's agent under the id.
	const foreign = registry.get(parentId ?? named) ?? matches[0];
	if (isQualified(named)) {
		return refused(
			named,
			foreign
				? `${heldBy(foreign)}; this session has no agent ${named}.`
				: `No agent of this session is named ${named}; check the subagent roster or read history:// for known peers.`,
		);
	}
	const transcriptNames = new Set(names.map(name => `${name}.jsonl`.toLowerCase()));
	const transcripts = [...lookup.transcripts].filter(file => transcriptNames.has(path.basename(file).toLowerCase()));
	if (transcripts.length === 0) {
		return refused(
			named,
			foreign
				? `${heldBy(foreign)}; this session has no agent named ${named}.`
				: `No agent of this session is named ${named}; check the subagent roster or read history:// for known peers.`,
		);
	}
	// The tree has a transcript of the name, and no agent it reaches holds the name.
	const ofTranscripts = registry
		.list()
		.filter(ref => ref.sessionFile !== null && transcripts.includes(path.resolve(ref.sessionFile)));
	const holdersError = await settleError(ofTranscripts);
	if (holdersError !== undefined) return unreadable(holdersError);
	const holders = ofTranscripts.filter(canReach).map(ref => ref.id);
	return refused(
		named,
		holders.length > 0
			? `This session's ${named} is registered as ${holders.join(", ")}; message that id.`
			: foreign
				? `${heldBy(foreign)}; this session's own ${named} cannot take messages while that agent holds the id.`
				: `This session has a transcript of ${named}, but no agent of this session holds that name yet; try again.`,
	);
}
