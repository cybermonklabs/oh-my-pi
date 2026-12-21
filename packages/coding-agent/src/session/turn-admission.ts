import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { asRecord, logger, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import type { ExtensionRunner } from "../extensibility/extensions/runner";
import { type CustomMessage, isCustomMessageContent } from "./messages";
import type { SessionManager } from "./session-manager";

const PARKED = "turn-admission-wake";

type WakeMessage = CustomMessage | (UserMessage & { turnAdmissionWake?: string });

function wakeReceipt(message: WakeMessage): unknown {
	return message.role === "custom" ? asRecord(message.details)?.turnAdmissionWake : message.turnAdmissionWake;
}

export function checkpointTurnWake(store: SessionManager, messages: readonly AgentMessage[]): Promise<void> {
	return store.appendCustomEntryConfirmed(PARKED, () => {
		const staged = new Set<WakeMessage>();
		for (const message of messages) {
			if ((message.role === "custom" || message.role === "user") && typeof wakeReceipt(message) !== "string") {
				staged.add(message);
			}
		}
		if (staged.size === 0) return;
		return {
			// The stored payload must not acquire the live message's consumption marker.
			data: Array.from(staged, message => ({ ...message })),
			confirm(batchId) {
				let index = 0;
				for (const message of staged) {
					const id = `${batchId}:${index++}`;
					if (message.role === "custom") {
						message.details = { ...asRecord(message.details), turnAdmissionWake: id };
					} else {
						message.turnAdmissionWake = id;
					}
				}
			},
		};
	});
}

export function restoreTurnWakes(store: SessionManager): AgentMessage[] {
	const branch = store.getBranchView();
	const firstParked = branch.findIndex(entry => entry.type === "custom" && entry.customType === PARKED);
	if (firstParked === -1) return [];
	const pending = new Map<string, WakeMessage>();
	for (let i = firstParked; i < branch.length; i++) {
		const entry = branch[i];
		if (entry.type === "custom_message") {
			const id = asRecord(entry.details)?.turnAdmissionWake;
			if (typeof id === "string") pending.delete(id);
			continue;
		}
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "user" || message.role === "custom") {
				const id = wakeReceipt(message);
				if (typeof id === "string") pending.delete(id);
			}
			continue;
		}
		if (entry.type !== "custom" || entry.customType !== PARKED || !Array.isArray(entry.data)) continue;
		for (let index = 0; index < entry.data.length; index++) {
			const message = asRecord(entry.data[index]);
			if (!message || !isCustomMessageContent(message.content) || typeof message.timestamp !== "number") continue;
			const id = `${entry.id}:${index}`;
			if (message.role === "user") {
				pending.set(id, {
					...message,
					role: "user",
					content: message.content,
					timestamp: message.timestamp,
					attribution:
						message.attribution === "user" || message.attribution === "agent" ? message.attribution : undefined,
					turnAdmissionWake: id,
				});
			} else if (
				message.role === "custom" &&
				typeof message.customType === "string" &&
				typeof message.display === "boolean"
			) {
				pending.set(id, {
					role: "custom",
					customType: message.customType,
					content: message.content,
					display: message.display,
					timestamp: message.timestamp,
					attribution: message.attribution === "user" ? "user" : "agent",
					details: { ...asRecord(message.details), turnAdmissionWake: id },
				});
			}
		}
	}
	return [...pending.values()];
}

export interface TurnAdmission {
	readonly id: string;
	readonly ready: Promise<boolean>;
	readonly reserved: boolean;
	readonly signal: AbortSignal;
	claim(): boolean;
	finish(): void;
}

interface PendingTurn {
	id: string;
	abort: AbortController;
	state: "waiting" | "claimed" | "started";
}

export class TurnAdmissionQueue {
	readonly #pending = new Set<PendingTurn>();
	#owner: PendingTurn | undefined;
	#changed: PromiseWithResolvers<void> | undefined;
	#closed = false;

	get closed(): boolean {
		return this.#closed;
	}

	get waiting(): number {
		return this.#pending.size;
	}

	/** Wait for the next queue change, then recheck the session's idle conditions. */
	waitForIdle(): Promise<void> | undefined {
		return this.#owner !== undefined || this.#pending.size > 0 ? this.#untilChanged() : undefined;
	}

	request(runner: ExtensionRunner, source: string, rpcRequestId?: string): TurnAdmission {
		const turn: PendingTurn = { id: String(Snowflake.next()), abort: new AbortController(), state: "waiting" };
		if (this.#closed) turn.abort.abort("Session closing");
		const { signal } = turn.abort;
		this.#pending.add(turn);
		const finish = () => {
			if (turn.state !== "started") turn.abort.abort();
			const removed = this.#pending.delete(turn);
			if (this.#owner === turn) {
				this.#owner = undefined;
				this.#notify();
			} else if (removed) this.#notify();
		};
		let grantedReservation = false;
		const ready = untilAborted(signal, async () => {
			const attempt = { id: turn.id, source, signal, rpcRequestId };
			let bypass = false;
			if (rpcRequestId !== undefined && !this.#isIdleHead(turn)) {
				const probe = runner.getTurnReservationProbe();
				if (probe) {
					const lookup = new AbortController();
					const lookupSignal = AbortSignal.any([signal, lookup.signal]);
					const lookupState: { result?: boolean | { error: unknown } } = {};
					const settle = (result: boolean | { error: unknown }) => {
						if (lookupSignal.aborted) return;
						lookupState.result = result;
						this.#notify();
					};
					void probe({ ...attempt, rpcRequestId, lookupSignal }).then(settle, error => settle({ error }));
					try {
						// A slow lookup cannot hold the FIFO head hostage, and a miss
						// cannot acquire a new permit ahead of it.
						while (lookupState.result === undefined && !this.#isIdleHead(turn)) {
							await untilAborted(signal, this.#untilChanged());
						}
						const result = lookupState.result;
						if (typeof result === "object") throw result.error;
						bypass = result === true;
					} finally {
						if (lookupState.result === undefined) lookup.abort();
					}
				}
			}
			if (!bypass) {
				while (!this.#isIdleHead(turn)) await untilAborted(signal, this.#untilChanged());
			}
			const reserved = bypass || (await runner.requestTurnAdmission(attempt));
			while (bypass ? this.#owner !== undefined : !this.#isIdleHead(turn)) {
				await untilAborted(signal, this.#untilChanged());
			}
			signal.throwIfAborted();
			this.#owner = turn;
			return reserved;
		}).then(
			reserved => {
				grantedReservation = reserved;
				return true;
			},
			error => {
				if (!signal.aborted) logger.warn("Turn admission refused", { source, error: String(error) });
				finish();
				return false;
			},
		);
		return {
			id: turn.id,
			ready,
			get reserved() {
				return grantedReservation;
			},
			signal,
			claim: () => {
				if (this.#owner !== turn || signal.aborted || turn.state !== "waiting") return false;
				turn.state = "claimed";
				return true;
			},
			finish,
		};
	}

	started(): string | undefined {
		const turn = this.#owner;
		if (turn?.state !== "claimed") return;
		turn.state = "started";
		this.#pending.delete(turn);
		return turn.id;
	}

	cancel(reason?: unknown, close = false): void {
		if (close) this.#closed = true;
		for (const turn of this.#pending) {
			if (turn.state === "waiting") turn.abort.abort(reason);
		}
	}

	#isIdleHead(turn: PendingTurn): boolean {
		return this.#owner === undefined && this.#pending.values().next().value === turn;
	}

	#untilChanged(): Promise<void> {
		return (this.#changed ??= Promise.withResolvers<void>()).promise;
	}

	#notify(): void {
		const previous = this.#changed;
		this.#changed = undefined;
		previous?.resolve();
	}
}
