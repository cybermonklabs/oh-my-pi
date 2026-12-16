import { VirtualTerminal } from "../virtual-terminal";

/**
 * A terminal whose output queue backs up: once `stall` is armed, writes wait in a queue and a
 * settle delivers at most `stall` of them (given a pattern, every write up to and including the
 * first that matches it), then discards the rest, as a slow PTY does at a handoff. After that
 * first discard the queue runs free again. `delivered` lists every write
 * that reached the terminal, in order. Like the process terminal, it reports the bytes it
 * accepted and the bytes still queued, which the TUI's output-backlog checks read.
 *
 * With `preserveFullScreenClear`, it also behaves as tmux and Windows conhost do with a
 * full-screen clear: an ED from the first cell, or an ED2, pushes the visible screen into
 * scrollback before clearing it (counted in `archivedClears`).
 */
export class SlowOutputTerminal extends VirtualTerminal {
	#queue: string[] | undefined;
	#budget: number | RegExp = 0;
	#accepted = 0;
	discarded = 0;
	archivedClears = 0;
	preserveFullScreenClear = false;
	readonly delivered: string[] = [];

	stall(deliverable: number | RegExp): void {
		this.#queue = [];
		this.#budget = deliverable;
	}

	/** The terminal reads again: deliver every queued write, in order, and stop queuing. */
	resume(): void {
		const queue = this.#queue ?? [];
		this.#queue = undefined;
		for (const data of queue) this.#deliver(data);
	}

	/** Every byte written, delivered or queued. */
	get outputBytesAccepted(): number {
		return this.#accepted;
	}

	/** Bytes written but still queued. */
	get pendingOutputBytes(): number {
		return (this.#queue ?? []).reduce((sum, data) => sum + Buffer.byteLength(data, "utf8"), 0);
	}

	/** What is queued and not yet delivered, joined. */
	get queuedOutput(): string {
		return (this.#queue ?? []).join("");
	}

	override write(data: string): void {
		this.#accepted += Buffer.byteLength(data, "utf8");
		if (this.#queue) this.#queue.push(data);
		else this.#deliver(data);
	}

	settleOutput(): boolean {
		const queue = this.#queue;
		if (!queue) return true;
		const budget = this.#budget;
		let deliverable = typeof budget === "number" ? budget : queue.findIndex(data => budget.test(data)) + 1;
		while (queue.length > 0 && deliverable > 0) {
			deliverable--;
			this.#deliver(queue.shift()!);
		}
		this.#budget = deliverable;
		if (queue.length === 0) return true;
		this.discarded += queue.length;
		this.#queue = undefined;
		return false;
	}

	#deliver(data: string): void {
		this.delivered.push(data);
		if (!this.preserveFullScreenClear) {
			super.write(data);
			return;
		}
		const erase = /\x1b\[([0-2]?)J/g;
		let cursor = 0;
		for (let match = erase.exec(data); match; match = erase.exec(data)) {
			super.write(data.slice(cursor, match.index));
			cursor = match.index + match[0].length;
			const mode = match[1] === "" ? "0" : match[1];
			const position = this.getCursor();
			if (mode === "2" || (mode === "0" && position.row === 0 && position.col === 0)) {
				this.archivedClears++;
				super.write(`\x1b[${this.rows};1H${"\n".repeat(this.rows)}`);
			}
			super.write(match[0]);
		}
		super.write(data.slice(cursor));
	}
}
