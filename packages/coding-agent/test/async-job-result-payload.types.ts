/**
 * A settled job's result is unreadable from its row by type. The job manager holds it beside the row
 * (async/job-manager.ts) and hands it out only as the payload of `claimResult` or `inspectResult`. Checked by
 * `bun check`; a failure names the keys or members that break it.
 *
 * - The row types (main's `AsyncJob`, a worker's `RemoteAsyncJob`, the wire's `AsyncJobWire`) have no `resultText`,
 *   `errorText` or `structured`, and no member, by any key, whose value can hold the payload or its structured
 *   output under another name.
 * - On the job manager (main's, a worker's, and their interface), only `claimResult` and `inspectResult` return
 *   something that carries the payload.
 * - The job manager's module exports nothing else that is, returns or resolves to the payload: the function that
 *   builds it stays private to the module.
 */
import type * as JobManagerModule from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type {
	AsyncJob,
	AsyncJobManager,
	AsyncJobManagerApi,
	JobResultPayload,
} from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { AsyncJobWire } from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-protocol";
import type {
	RemoteAsyncJob,
	RemoteAsyncJobManager,
} from "@oh-my-pi/pi-coding-agent/thread/services/async-jobs-remote";
import type { StructuredSubagentOutput } from "@oh-my-pi/pi-tui/tools/task";

type Assert<T extends true> = T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : { left: A; right: B }) : { left: A; right: B };

/** The keys a row held its result under before the manager held it. */
type ResultKeys = "resultText" | "errorText" | "structured";

/** Whether `P` is assignable to `T`, undistributed. */
type Fits<P, T> = [P] extends [T] ? true : false;

/** Whether a value of type `T` can hold the payload or its structured output. */
type Holds<T> = true extends Fits<JobResultPayload, T> | Fits<StructuredSubagentOutput, T> ? true : false;

/** The keys of `T` other than an index signature's. */
type KnownKeys<T> = keyof {
	[K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: T[K];
};

/** The keys of `Row` whose value can hold the payload: the payload read from the row by that key. */
type PayloadKeys<Row> = { [K in keyof Row]-?: Holds<NonNullable<Row[K]>> extends true ? K : never }[keyof Row];

/** What a member gives its caller: a method's result, awaited, or a property's value. */
type Given<T> = T extends (...args: never) => infer R ? Awaited<R> : T;

/** Whether a value of `T` carries the payload: holds it, or one of its own named members does (a claim's `payload`). */
type Carries<T> = true extends (
	T extends unknown
		? Holds<T> | (T extends object ? { [K in KnownKeys<T>]-?: Holds<NonNullable<T[K]>> }[KnownKeys<T>] : false)
		: never
)
	? true
	: false;

/** The members of `T` that give their caller the payload. */
type PayloadMembers<T> = {
	[K in KnownKeys<T>]-?: Carries<Given<NonNullable<T[K]>>> extends true ? K : never;
}[KnownKeys<T>];

/** The two members that hand the payload out: the claim and the inspection. */
type Readers = "claimResult" | "inspectResult";

export type RowHasNoResultKeys = Assert<Same<Extract<keyof AsyncJob, ResultKeys>, never>>;
export type RowHoldsNoPayload = Assert<Same<PayloadKeys<AsyncJob>, never>>;
export type WorkerRowHasNoResultKeys = Assert<Same<Extract<keyof RemoteAsyncJob, ResultKeys>, never>>;
export type WorkerRowHoldsNoPayload = Assert<Same<PayloadKeys<RemoteAsyncJob>, never>>;
export type WireRowHasNoResultKeys = Assert<Same<Extract<keyof AsyncJobWire, ResultKeys>, never>>;
export type WireRowHoldsNoPayload = Assert<Same<PayloadKeys<AsyncJobWire>, never>>;

export type ManagerApiReaders = Assert<Same<PayloadMembers<AsyncJobManagerApi>, Readers>>;
export type ManagerReaders = Assert<Same<PayloadMembers<AsyncJobManager>, Readers>>;
export type WorkerManagerReaders = Assert<Same<PayloadMembers<RemoteAsyncJobManager>, Readers>>;

export type ModuleExportsNoReader = Assert<Same<PayloadMembers<typeof JobManagerModule>, never>>;
