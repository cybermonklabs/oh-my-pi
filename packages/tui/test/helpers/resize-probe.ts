import { CURSOR_MARKER, type TerminalFrameProvider } from "@oh-my-pi/pi-tui";
import type { RenderTimer } from "@oh-my-pi/pi-tui/tui";
import type { ClockScheduler } from "../clock-scheduler";
import { VirtualTerminal } from "../virtual-terminal";

export const ALT_ENTER = "\x1b[?1049h";
export const ALT_EXIT = "\x1b[?1049l";
export const ED3 = "\x1b[3J";
export const PROBE = /\x1b\[(\d+)G\x1b\[6n/g;
export const FULLSCREEN = { width: "100%", maxHeight: "100%", fullscreen: true } as const;

/**
 * Records writes; with `answering`, owes a cursor report for each query at the
 * cell the cursor is on when the terminal reads it. `blocked` reports output
 * backlog, which holds the renderer's frames. `stale` is a size the process
 * still reads after the terminal resized (Bun's cached size while suspended);
 * the inherited `resizedWhileStopped` is set while start()'s size refresh is
 * delivered, or undefined for a terminal that cannot say. With `notices`
 * false, resizes reach the renderer as nothing: signals it never saw.
 */
export class ProbeTerminal extends VirtualTerminal {
	readonly writes: string[] = [];
	readonly replies: string[] = [];
	answering = true;
	blocked = false;
	notices = true;
	stale: { columns: number; rows: number } | undefined;

	get pendingOutputBytes(): number {
		return this.blocked ? 1_000_000 : 0;
	}

	override start(onInput: (data: string) => void, onResize: () => void): void {
		super.start(onInput, () => {
			if (this.notices) onResize();
		});
	}

	override get columns(): number {
		return this.stale?.columns ?? super.columns;
	}

	override get rows(): number {
		return this.stale?.rows ?? super.rows;
	}

	override write(data: string): void {
		this.writes.push(data);
		const parts = data.split("\x1b[6n");
		for (const [index, part] of parts.entries()) {
			super.write(part);
			if (index < parts.length - 1 && this.answering) {
				const cursor = this.getCursor();
				this.replies.push(`\x1b[${cursor.row + 1};${cursor.col + 1}R`);
			}
		}
	}

	/** Send the reports the terminal owes. */
	answer(): void {
		for (const reply of this.replies.splice(0)) this.sendInput(reply);
	}

	since(mark: number): string {
		return this.writes.slice(mark).join("");
	}

	probes(mark = 0): string[] {
		return [...this.since(mark).matchAll(PROBE)].map(match => match[1]!);
	}
}

/** Advance in 5 ms steps, answering each cursor report the step asked for. */
export function run(scheduler: ClockScheduler, term: ProbeTerminal, ms: number): void {
	for (let elapsed = 0; elapsed < ms; elapsed += 5) {
		scheduler.advance(5);
		term.answer();
	}
}

export function nonBlank(rows: readonly string[]): string[] {
	return rows.map(row => row.trimEnd()).filter(row => row !== "");
}

/** The coding agent's frame shape: committed history rows, then live rows. */
export function committedThen(
	viewport: readonly string[],
	history: readonly string[] = ["committed"],
): TerminalFrameProvider {
	let pending = true;
	return {
		renderFrame: () => ({ history: pending ? { id: 1, rows: [...history] } : undefined, viewport: [...viewport] }),
		acknowledgeHistory() {
			pending = false;
		},
	};
}

/** Enough history that the screen scrolls: rows sit in scrollback above it. */
export const LONG_HISTORY = Array.from({ length: 20 }, (_, i) => `committed-${i}`);

export const EDITOR_ROWS = ["transcript", "status", `editor${CURSOR_MARKER}`];
export const SHOWN = ["committed", "transcript", "status", "editor"];
export const modal = () => ({ render: () => ["modal"], invalidate() {} });

export function inTmux(): void {
	Bun.env.TMUX = "/tmp/tmux-1000/default,1,0";
}

/** Synchronous scheduler: delay-ignoring timers fire on settle(). */
export class SyncScheduler {
	#pending = new Set<() => void>();
	t = 0;
	now(): number {
		return this.t;
	}
	scheduleImmediate(callback: () => void): void {
		callback();
	}
	scheduleRender(callback: () => void): RenderTimer {
		this.#pending.add(callback);
		return { cancel: () => this.#pending.delete(callback) };
	}
	settle(): void {
		const pending = [...this.#pending];
		this.#pending.clear();
		for (const callback of pending) callback();
	}
}
