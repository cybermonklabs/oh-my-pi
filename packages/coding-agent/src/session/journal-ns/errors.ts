/**
 * Refusals and usage errors of the journal namespace module.
 *
 * An expected refusal is a value (`NsRefusal`), never a throw. A programmer error (a wrong token, nested gates, a
 * promise returned from a gate body) throws `JournalNsUsageError`.
 */
import type { EntryKind } from "./names";

export type NsRefusal =
	| { readonly kind: "busy"; readonly path: string }
	| {
			readonly kind: "pending-tree-intent";
			readonly path: string;
			readonly operationId: string;
			readonly dirs: readonly string[];
	  }
	| {
			readonly kind: "lock-domain-unavailable";
			readonly dir: string;
			readonly reason: string;
			readonly rerun?: string;
	  }
	| { readonly kind: "unsupported"; readonly path: string; readonly reason: string }
	| { readonly kind: "occupied"; readonly path: string }
	| { readonly kind: "changed"; readonly path: string; readonly reason: string }
	| {
			readonly kind: "needs-recovery";
			readonly path: string;
			readonly reason: string;
			readonly evidence: readonly string[];
	  }
	| { readonly kind: "protected"; readonly path: string; readonly entry: EntryKind }
	| {
			readonly kind: "not-admitted";
			readonly path: string;
			readonly reason:
				| "missing"
				| "revoked"
				| "settled"
				| "sealed-epoch"
				| "other-slot"
				| "other-scope"
				| "prepared"
				| "stale-revision";
	  }
	| { readonly kind: "io"; readonly path: string; readonly code: string; readonly message: string };

const REFUSAL_KINDS: Record<NsRefusal["kind"], true> = {
	busy: true,
	"pending-tree-intent": true,
	"lock-domain-unavailable": true,
	unsupported: true,
	occupied: true,
	changed: true,
	"needs-recovery": true,
	protected: true,
	"not-admitted": true,
	io: true,
};

/** True for a refusal value; false for every result, `Unknown` included. */
export function isRefusal(value: unknown): value is NsRefusal {
	if (typeof value !== "object" || value === null || !("kind" in value)) return false;
	const kind = value.kind;
	return typeof kind === "string" && Object.hasOwn(REFUSAL_KINDS, kind);
}

/** An answer the module cannot determine (design I, L5): never read as "free" or "empty". */
export interface Unknown {
	readonly kind: "unknown";
	readonly reason: string;
	readonly scope?: string;
}

/** A programmer error: a wrong token, nested gates, a promise returned from a gate body, a revoked binding used. */
export class JournalNsUsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JournalNsUsageError";
	}
}

/** The `io` refusal for a thrown filesystem or native error at `path`. */
export function ioRefusal(path: string, error: unknown): NsRefusal {
	const code = errorCode(error) ?? "EIO";
	const message = error instanceof Error ? error.message : String(error);
	return { kind: "io", path, code, message };
}

/**
 * A refusal as one diagnostic line: its kind, its path, its reason, and an I/O error's code and message. A refusal
 * another one wraps keeps its errno this way, not only its kind.
 */
export function describeRefusal(refusal: NsRefusal | Unknown): string {
	const reason = "reason" in refusal ? `: ${refusal.reason}` : "";
	const at = "path" in refusal ? ` at ${refusal.path}` : "";
	const io = refusal.kind === "io" ? `: ${refusal.code} ${refusal.message}` : "";
	return `${refusal.kind}${at}${reason}${io}`;
}

/** The errno-style `code` of a thrown error, if it has one. */
export function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	const code = error.code;
	return typeof code === "string" ? code : undefined;
}
