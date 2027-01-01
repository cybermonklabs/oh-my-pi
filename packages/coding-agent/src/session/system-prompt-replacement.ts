import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

/**
 * Custom session entry written when an extension that opted in (`replaceSystemPromptPrefix`) replaced the leading
 * system prompt, with `promptHash`, the override's hash: an export or a share carries the entry, and the prompt holds
 * workspace rules and context files. `at` is the timestamp of the newest assistant reply before the
 * replacement (absent when there was none): a prefix-bound Responses model replays no reasoning from that reply or
 * earlier ones, also after a resume. A later run that moves the prompt off that override without opting in writes one
 * with `promptHash: null`, keeping `at`.
 */
export const SYSTEM_PROMPT_REPLACED_ENTRY_TYPE = "system-prompt-replaced";

/** What a {@link SYSTEM_PROMPT_REPLACED_ENTRY_TYPE} record says. */
export interface SystemPromptReplacement {
	at: number | undefined;
	/** Null when the record says the prompt moved off an opted-in override. */
	promptHash: string | null;
}

function replacementOf(entry: SessionEntry): SystemPromptReplacement | undefined {
	if (entry.type !== "custom" || entry.customType !== SYSTEM_PROMPT_REPLACED_ENTRY_TYPE) return undefined;
	const { at, promptHash } = isRecord(entry.data) ? entry.data : {};
	if (typeof promptHash !== "string" && promptHash !== null) return undefined;
	return { at: typeof at === "number" ? at : undefined, promptHash };
}

/**
 * The newest {@link SYSTEM_PROMPT_REPLACED_ENTRY_TYPE} record on a session's branch since its last reset. A read goes on
 * from where the last one stopped: the branch view grows only at its end while it is the same array, and an entry
 * changed in place moves the session's change count, so a read walks only the entries added or changed since.
 */
export class SystemPromptReplacementReader {
	#memo:
		| {
				/** Held weakly: the view holds the transcript. */
				branch: WeakRef<readonly SessionEntry[]>;
				length: number;
				changes: number;
				/** Position of the record or reset the answer comes from, -1 for none: the entries after it hold neither. */
				stop: number;
				replacement: SystemPromptReplacement | undefined;
		  }
		| undefined;

	read(
		session: Pick<SessionManager, "getBranchView" | "changeCount" | "firstChangedSince">,
	): SystemPromptReplacement | undefined {
		const branch = session.getBranchView();
		const changes = session.changeCount;
		const memo = this.#memo;
		let read = 0;
		if (memo && memo.branch.deref() === branch && memo.length <= branch.length) {
			read = memo.length;
			if (memo.changes !== changes) {
				// The entries before the first changed one still hold no record or reset after `stop`.
				const first = session.firstChangedSince(memo.changes);
				read = first > memo.stop ? Math.min(read, first) : 0;
			}
		}
		let replacement = read > 0 ? memo!.replacement : undefined;
		let stop = read > 0 ? memo!.stop : -1;
		for (let index = branch.length - 1; index >= read; index--) {
			const entry = branch[index]!;
			if (entry.type === "reset_boundary") {
				replacement = undefined;
				stop = index;
				break;
			}
			const found = replacementOf(entry);
			if (!found) continue;
			replacement = found;
			stop = index;
			break;
		}
		this.#memo = { branch: new WeakRef(branch), length: branch.length, changes, stop, replacement };
		return replacement;
	}
}
