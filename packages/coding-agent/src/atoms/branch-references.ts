import { isProxy } from "node:util/types";
import { skillPromptSecretIds } from "../secrets/session-secrets";
import { type ColdBranchReferences, coldBranchReferencesMark } from "../session/cold-message";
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

/** References contributed by one entry's fields, or undefined for an entry the branch walk ignores. */
export function entryBranchReferences(entry: SessionEntry): ColdBranchReferences | undefined {
	const atomRefs: AtomRefCounters = { image: 0, video: 0, audio: 0, attachment: 0 };
	let ids: Iterable<string> | undefined;
	if (entry.type === "custom_message") {
		ids = skillPromptSecretIds(entry);
		if (!ids) return undefined;
	} else if (entry.type === "message" && entry.message.role === "custom") {
		observeCustomMessage(atomRefs, entry.message);
	} else if (entry.type === "message" && entry.message.role === "user") {
		// A cold message without a mark may read its record for this field.
		const { richText } = entry.message;
		if (
			!richText ||
			typeof richText === "string" ||
			(Array.isArray(richText) && richText.every(part => typeof part === "string"))
		) {
			return null;
		}
		observeRichText(atomRefs, richText);
		ids = collectSecretIdsFromRichText(richText);
	} else {
		return undefined;
	}
	const secretIds = ids ? [...ids] : [];
	return secretIds.length === 0 && Object.values(atomRefs).every(value => value === 0)
		? null
		: { atomRefs, secretIds };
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
 * The {@link BranchReferences} of the active branch, using the references its older messages recorded when they went
 * cold. One walk serves the session's wire IDs and secret IDs. Later calls walk the appended entries until the leaf
 * moves or an entry changes in place.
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
		if (entry.type === "message") {
			const { message } = entry;
			if (message.role === "user") {
				// A plain message without rich text has no references, even if it replaced a cold message.
				if (!isProxy(message)) {
					const prototype: unknown = Object.getPrototypeOf(message);
					if ((prototype === Object.prototype || prototype === null) && !("richText" in message)) continue;
				}
			} else if (message.role !== "custom") continue;
		} else if (entry.type !== "custom_message") continue;
		const mark = coldBranchReferencesMark(entry);
		const references = mark === undefined ? entryBranchReferences(entry) : mark;
		if (!references) continue;
		atomRefs.image = Math.max(atomRefs.image, references.atomRefs.image);
		atomRefs.video = Math.max(atomRefs.video, references.atomRefs.video);
		atomRefs.audio = Math.max(atomRefs.audio, references.atomRefs.audio);
		atomRefs.attachment = Math.max(atomRefs.attachment, references.atomRefs.attachment);
		for (const id of references.secretIds) secretIds.add(id);
	}
	return { atomRefs: { ...atomRefs }, secretIds: [...secretIds] };
}
