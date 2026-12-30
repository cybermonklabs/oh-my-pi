import { appendFileSync } from "node:fs";
import { isBunTestRuntime } from "./test-runtime";

export const guardsSessionPublication = Bun.env.PI_TEST_SESSION_ENTRY_GUARD === "1" && isBunTestRuntime();
const ledger = guardsSessionPublication ? Bun.env.PI_TEST_SESSION_ENTRY_LEDGER : undefined;
if (ledger) appendFileSync(ledger, `${JSON.stringify({ event: "active", pid: process.pid, script: Bun.main })}\n`);

export interface SessionPublicationDependency {
	readonly manager: string;
	readonly kind: string;
	readonly id?: string;
	readonly origin: string;
	settled: boolean;
}

export interface SessionDispatchSite {
	readonly dispatch: string;
	readonly source: string;
	readonly dependency?: SessionPublicationDependency;
	readonly publication?: SessionPublicationDependency;
}

const stack: SessionPublicationDependency[] = [];
let preparation: SessionPublicationDependency | undefined;
const visited = new Set<string>();
let violation = false;

function callSite(caller: Function, skip: number): string {
	const error = new Error();
	Error.captureStackTrace(error, caller);
	return error.stack?.split("\n")[1 + skip]?.trim().replace(/^at /, "") ?? "unknown origin";
}

export function sessionPublicationDependency(
	manager: string,
	kind: string,
	id?: string,
	skip = 0,
): SessionPublicationDependency | undefined {
	if (guardsSessionPublication) {
		return { manager, kind, id, origin: callSite(sessionPublicationDependency, skip), settled: false };
	}
}

export function withSessionPublication<T>(dependency: SessionPublicationDependency | undefined, publish: () => T): T {
	if (!dependency) return publish();
	stack.push(dependency);
	try {
		return publish();
	} finally {
		stack.pop();
		dependency.settled = true;
	}
}

export function withSessionPreparation<T>(dependency: SessionPublicationDependency | undefined, prepare: () => T): T {
	if (!dependency) return prepare();
	dependency.settled = true;
	const previous = preparation;
	preparation = dependency;
	try {
		return prepare();
	} finally {
		preparation = previous;
	}
}

export function sessionDispatchSite(
	dispatch: string,
	dependency = stack.at(-1) ?? preparation,
	skip = 0,
): SessionDispatchSite | undefined {
	if (guardsSessionPublication) {
		return { dispatch, source: callSite(sessionDispatchSite, skip), dependency, publication: stack.at(-1) };
	}
}

export class SessionObserverBeforePublication extends Error {
	#publicationViolation = true;

	static is(error: unknown): error is SessionObserverBeforePublication {
		return typeof error === "object" && error !== null && #publicationViolation in error;
	}
}

export function sessionObserverErrorMessage(error: unknown): string {
	if (SessionObserverBeforePublication.is(error)) throw error;
	try {
		return String(error instanceof Error ? error.message : error);
	} catch {
		return "Unprintable thrown value";
	}
}

export function assertSessionCanDispatch(site: SessionDispatchSite | undefined): void {
	if (!site) return;
	const current = stack.at(-1);
	const dependency = current ?? site.dependency;
	const record = {
		dispatch: site.dispatch,
		source: site.source,
		kind: dependency?.kind ?? "settled",
		origin: dependency?.origin,
		manager: dependency?.manager,
		id: dependency?.id,
		publication: site.publication?.kind,
		publicationOrigin: site.publication?.origin,
	};
	if (current || (dependency && !dependency.settled) || (site.publication && !site.publication.settled)) {
		const error = new SessionObserverBeforePublication(
			`Session observer before publication: ${record.dispatch} at ${record.source}; ` +
				`${record.kind} from ${record.origin}, manager ${record.manager}, entry/operation ${record.id ?? "none"}`,
		);
		if (ledger)
			appendFileSync(
				ledger,
				`${JSON.stringify({ event: "violation", pid: process.pid, ...record, stack: error.stack })}\n`,
			);
		if (!violation) {
			violation = true;
			process.on("beforeExit", () => {
				process.exitCode = 1;
			});
		}
		throw error;
	}
	if (ledger) {
		const key = JSON.stringify([
			record.dispatch,
			record.source,
			record.kind,
			record.origin,
			record.publication,
			record.publicationOrigin,
		]);
		if (!visited.has(key)) {
			visited.add(key);
			appendFileSync(ledger, `${JSON.stringify({ event: "visited", pid: process.pid, ...record })}\n`);
		}
	}
}

export function recordSuppressedSessionDispatch(site: SessionDispatchSite | undefined, id: string): void {
	if (ledger && site) {
		appendFileSync(
			ledger,
			`${JSON.stringify({
				event: "suppressed",
				pid: process.pid,
				dispatch: site.dispatch,
				source: site.source,
				kind: site.dependency?.kind,
				origin: site.dependency?.origin,
				manager: site.dependency?.manager,
				publication: site.publication?.kind,
				publicationOrigin: site.publication?.origin,
				id,
			})}\n`,
		);
	}
}
