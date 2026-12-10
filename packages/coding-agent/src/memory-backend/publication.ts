import { untilAborted } from "@oh-my-pi/pi-utils";

/** The canonical manager owns clear admission, including reads made before AgentSession exists. */
interface MemoryPublicationOwner {
	sessionManager: object;
}

export interface MemoryClearSession extends MemoryPublicationOwner {
	invalidatePublishedMemory?(): void;
}

export interface MemoryPublicationStamp {
	readonly generation: number | undefined;
}

export interface AdvisorMemoryBuild {
	prompt: string | undefined;
	stamp?: MemoryPublicationStamp;
}

interface MemoryClearState {
	started: number;
	running: number;
	settled: PromiseWithResolvers<void> | undefined;
}

const clearsByManager = new WeakMap<object, MemoryClearState>();

function clearState(session: MemoryPublicationOwner): MemoryClearState {
	let state = clearsByManager.get(session.sessionManager);
	if (!state) {
		state = { started: 0, running: 0, settled: undefined };
		clearsByManager.set(session.sessionManager, state);
	}
	return state;
}

/** Undefined excludes reads made while deletion can expose a partially cleared bank. */
export function memoryReadGeneration(session: MemoryPublicationOwner): number | undefined {
	const state = clearsByManager.get(session.sessionManager);
	return state && state.running > 0 ? undefined : (state?.started ?? 0);
}

export function memoryPublicationStamp(session: MemoryPublicationOwner): MemoryPublicationStamp {
	return { generation: memoryReadGeneration(session) };
}

export function isPublishedMemoryCurrent(
	session: MemoryPublicationOwner,
	stamp: MemoryPublicationStamp | undefined,
): boolean {
	return stamp?.generation !== undefined && stamp.generation === memoryReadGeneration(session);
}

/** A standalone invalidation fences in-flight reads without claiming deletion is running. */
export function invalidateMemoryPublication(session: MemoryPublicationOwner): void {
	clearState(session).started++;
}

/** Called synchronously at the backend's entry, never behind a session or registry queue. */
function beginMemoryClear(session: MemoryClearSession | undefined): () => void {
	if (!session) return () => {};
	const state = clearState(session);
	state.started++;
	if (state.running++ === 0) state.settled = Promise.withResolvers<void>();
	const finishClear = () => {
		if (--state.running === 0) {
			state.settled?.resolve();
			state.settled = undefined;
		}
	};
	try {
		session.invalidatePublishedMemory?.();
	} catch (error) {
		finishClear();
		throw error;
	}
	return finishClear;
}

/**
 * Runs a backend's clear: the clear starts synchronously as this is called, and runs until `work`, which removes what
 * the backend stores, settles.
 */
export async function runMemoryClear(
	session: MemoryClearSession | undefined,
	work: () => Promise<void>,
): Promise<void> {
	const finishClear = beginMemoryClear(session);
	try {
		await work();
	} finally {
		finishClear();
	}
}

/** Wait outside mutation/transition scopes. A subsequent clear invalidates the one repair attempt. */
export async function waitForMemoryClears(session: MemoryPublicationOwner, signal?: AbortSignal): Promise<void> {
	const pending = clearsByManager.get(session.sessionManager)?.settled;
	if (pending) await untilAborted(signal, pending.promise);
	else signal?.throwIfAborted();
}

/**
 * A request's memory admission, taken once its prompt is captured: while the request's publication is stale, calling
 * it records its refusal with the recorder its capture was given ({@link refuseMemoryRequest}) and throws it, and
 * `isClosed` reads the same without throwing, so a transport can probe it in the same synchronous step as its send
 * (`DispatchHold.isClosed`).
 */
export interface MemoryRequestHold {
	(): void;
	isClosed(): boolean;
}

const MEMORY_PUBLICATION_REFUSAL =
	"Memory changed before this request could be sent. Retry after memory refresh succeeds.";

export class MemoryPublicationError extends Error {
	constructor(message = MEMORY_PUBLICATION_REFUSAL, options?: ErrorOptions) {
		super(message, options);
		this.name = "MemoryPublicationError";
	}
}

/**
 * Makes a memory admission's refusal of a request: a new {@link MemoryPublicationError}, which the producer throws once
 * `onRefusal`, the record of the operation it refuses, has it. Nothing was sent, and the next request retries the
 * refresh. An owner tells the refusal from any other failure by that record alone, never by the error's class or text,
 * which a provider's failure can carry too: no recovery sends a recorded refusal again, on this model or another, or
 * another way.
 */
export function refuseMemoryRequest(onRefusal: ((error: unknown) => void) | undefined): MemoryPublicationError {
	const refusal = new MemoryPublicationError();
	onRefusal?.(refusal);
	return refusal;
}
