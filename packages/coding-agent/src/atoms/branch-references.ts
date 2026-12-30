import { skillPromptSecretIds } from "../secrets/session-secrets";
import type { SessionEntry } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import { type AtomRefCounters, observeCustomMessage, observeRichText } from "./session-refs";
import { collectSecretIdsFromRichText } from "./transform";

/** What the rich text on a branch refers to by number or id, which a session takes over as it moves to the branch. */
export interface BranchReferences {
	/** The highest wire IDs the branch's messages bind (`SessionAtomRefs.seed`). */
	readonly atomRefs: Readonly<AtomRefCounters>;
	/**
	 * The saved secrets the branch's user messages and user-invoked skill prompts reference, in the order first
	 * referenced (`SessionSecrets.load`).
	 */
	readonly secretIds: readonly string[];
}

/** How far a branch view was walked, and what that part of it refers to. */
interface ReferenceWalk {
	readonly editRevision: number;
	length: number;
	readonly atomRefs: AtomRefCounters;
	readonly secretIds: Set<string>;
}

const walks = new WeakMap<readonly SessionEntry[], ReferenceWalk>();

/**
 * The {@link BranchReferences} of `session`'s active branch. A session asks for the secrets and for the wire IDs at
 * different moments of an open or a switch, and for the wire IDs again after each prune, and both need the rich text of
 * every user message, which an older message reads back from the cold store. So one walk answers both, and a later call
 * walks only the entries appended since, until the leaf moves (the manager then hands out another view) or an entry
 * changes in place.
 */
export function branchReferences(session: Pick<SessionManager, "getBranchView" | "editRevision">): BranchReferences {
	const branch = session.getBranchView();
	const { editRevision } = session;
	let walk = walks.get(branch);
	if (walk === undefined || walk.editRevision !== editRevision) {
		walk = {
			editRevision,
			length: 0,
			atomRefs: { image: 0, video: 0, audio: 0, attachment: 0 },
			secretIds: new Set(),
		};
		walks.set(branch, walk);
	}
	const { atomRefs, secretIds } = walk;
	for (; walk.length < branch.length; walk.length++) {
		const entry = branch[walk.length]!;
		let ids: Iterable<string> | undefined;
		if (entry.type !== "message") ids = skillPromptSecretIds(entry);
		else if (entry.message.role === "custom") observeCustomMessage(atomRefs, entry.message);
		else if (entry.message.role === "user") {
			// Taken once: each access to a field of a cold message can parse its whole record again.
			const { richText } = entry.message;
			if (!richText) continue;
			observeRichText(atomRefs, richText);
			ids = collectSecretIdsFromRichText(richText);
		}
		if (ids) for (const id of ids) secretIds.add(id);
	}
	return { atomRefs: { ...atomRefs }, secretIds: [...secretIds] };
}
