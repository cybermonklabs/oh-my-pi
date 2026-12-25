import type { SessionManager } from "../../src/session/session-manager";

/**
 * Every SessionManager method that answers from the session's history, by what it takes: a `reducer` read takes the
 * reducer and its query as its first two arguments, and a `history` read loads or reads the entries before the cut.
 * The harnesses that recognize a read by its method's name (the replay's observer and accounting, the resume-same
 * ledger) take the names from here, and session-read-methods.test.ts fails on a method its naming rule marks that
 * this table does not name.
 */
export const SESSION_READ_METHODS = {
	readReducer: "reducer",
	readReducerAsync: "reducer",
	readReducerWindow: "reducer",
	readMaintenanceReducerWindow: "reducer",
	readReducerBranchFallback: "reducer",
	admitHistory: "history",
	captureState: "history",
	loadHistory: "history",
	loadSessionScope: "history",
	readFullRetentionMessages: "history",
	withHistory: "history",
	withHistoryAsync: "history",
	withHistoryBeforeWrite: "history",
	withMaintenanceHistory: "history",
	withMaintenanceHistoryAsync: "history",
} as const satisfies Partial<Record<keyof SessionManager, "reducer" | "history">>;

export type SessionReducerReadMethod = {
	[Name in keyof typeof SESSION_READ_METHODS]: (typeof SESSION_READ_METHODS)[Name] extends "reducer" ? Name : never;
}[keyof typeof SESSION_READ_METHODS];

export const SESSION_REDUCER_READS: readonly SessionReducerReadMethod[] = Object.entries(SESSION_READ_METHODS)
	.filter(([, kind]) => kind === "reducer")
	.map(([name]) => name as SessionReducerReadMethod);

/** Whether `name`, bare or as `<Class>.<method>`, names a reducer read. */
export function isSessionReducerRead(name: string): boolean {
	const method = name.slice(name.lastIndexOf(".") + 1);
	return (SESSION_REDUCER_READS as readonly string[]).includes(method);
}
