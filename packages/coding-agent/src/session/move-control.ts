import * as path from "node:path";
import { relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";

export const SESSION_LEASES_KIND = "session-leases";

/**
 * Only this module version can coordinate journal ownership and project moves. Version 2 adds SQL keys to a move,
 * rename reservations, durable moves, `resumeMove` and `confirmMove`.
 */
export const SESSION_LEASES_CAPABILITY = { kind: SESSION_LEASES_KIND, version: 2 };

export interface ProjectPathMove {
	from: string;
	to: string;
}

/** One SQL journal key a move gave a new key: an exact key, never a prefix. */
export interface ProjectKeyMove {
	from: string;
	to: string;
}

export type MoveControl =
	/** `recover`: the move can be finished by `omp mv --recover` if its command stops. */
	| { phase: "freeze"; token: string; ids: string[]; recover?: true }
	| { phase: "moved"; token: string; paths: ProjectPathMove[]; keys?: ProjectKeyMove[] }
	| { phase: "thaw"; token: string };

/** A rename the daemon reserved for a session and has not settled yet: the destination beside the current file. */
export interface SessionOwnerReservation {
	file: string;
	reservation: string;
}

export interface SessionOwnerInfo {
	id: string;
	file: string;
	cwd?: string;
	directories?: readonly string[];
	/** The SQL store that holds the session's journal; absent for a file journal. */
	store?: string;
	/** The host scope the SQL store writes the session's rows with. */
	scope?: string;
	/** Set only by the daemon: an unsettled rename, so both files belong to the session until it settles. */
	pending?: SessionOwnerReservation;
}

/**
 * The journal file of `owner` after a move. A SQL journal (an owner with a `store`) maps only by its exact key in
 * `keys`, and an unlisted key stays; a file journal maps by `paths`.
 */
export function remapOwnerFile(
	owner: Pick<SessionOwnerInfo, "file" | "store">,
	keys: readonly ProjectKeyMove[] | undefined,
	paths: readonly ProjectPathMove[],
): string {
	if (owner.store === undefined) return remapMovePath(owner.file, paths);
	return keys?.find(key => key.from === owner.file)?.to ?? owner.file;
}

/** Apply one move only: an explicit journal or bucket mapping wins over its containing project. */
export function remapMovePath(value: string, paths: readonly ProjectPathMove[]): string {
	if (!path.isAbsolute(value)) return value;
	let best: ProjectPathMove | undefined;
	let suffix = "";
	for (const move of paths) {
		if (best && best.from.length >= move.from.length) continue;
		const relative = relativePathWithinNormalizedRoot(move.from, value);
		if (relative === null) continue;
		best = move;
		suffix = relative;
	}
	return best ? path.join(best.to, suffix) : value;
}
