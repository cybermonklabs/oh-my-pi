import { afterEach, describe, expect, it, vi } from "bun:test";
import { ClaudeMessagesProxy, runClaudeMessagesCapture } from "@oh-my-pi/pi-coding-agent/cli/claude-trace-cli";
import { type PtyRunResult, PtySession } from "@oh-my-pi/pi-natives";

/** Stubs the Claude PTY: it writes `partial` and exits with `result` before any request; the capture's error. */
async function captureError(result: PtyRunResult): Promise<string> {
	const start = vi.spyOn(PtySession.prototype, "start").mockImplementation((_options, onChunk) => {
		onChunk?.(null, "partial");
		return Promise.resolve(result);
	});
	vi.spyOn(PtySession.prototype, "write").mockImplementation(() => {});
	vi.spyOn(PtySession.prototype, "kill").mockImplementation(() => {});
	const error = await runClaudeMessagesCapture({ port: 0, timeoutMs: 10_000, inputDelayMs: 0 }).catch(
		caught => caught,
	);
	expect(start).toHaveBeenCalled();
	expect(error).toBeInstanceOf(Error);
	return (error as Error).message;
}

describe("a claude-trace capture whose Claude PTY exits first", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Failure mode: the capture's PTY result is not read, so a short PTY output is quoted as all that Claude wrote.
	it("marks the quoted PTY output when the PTY dropped part of it", async () => {
		const message = await captureError({ exitCode: 0, cancelled: false, timedOut: false, outputDropped: true });
		expect(message).toStartWith("Claude command exited before /v1/messages completed");
		expect(message).toEndWith("Claude output:\npartial\n[omp: part of the PTY output was dropped]");
	});

	it("quotes the PTY output alone when the PTY dropped nothing", async () => {
		const message = await captureError({ exitCode: 0, cancelled: false, timedOut: false });
		expect(message).toEndWith("Claude output:\npartial");
	});
});

describe("a claude-trace capture that fails while its Claude PTY runs", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Stubs the Claude PTY (it writes `partial`, then reports `ended`) and a capture that fails; the error. */
	async function captureFailure(ended: Promise<PtyRunResult>): Promise<string> {
		vi.spyOn(PtySession.prototype, "start").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "partial");
			return ended;
		});
		vi.spyOn(PtySession.prototype, "write").mockImplementation(() => {});
		vi.spyOn(PtySession.prototype, "kill").mockImplementation(() => {});
		vi.spyOn(ClaudeMessagesProxy.prototype, "waitForCapture").mockRejectedValue(new Error("capture deadline"));
		const error = await runClaudeMessagesCapture({ port: 0, timeoutMs: 10_000, inputDelayMs: 0 }).catch(
			caught => caught,
		);
		expect(error).toBeInstanceOf(Error);
		return (error as Error).message;
	}

	// Failure mode: the PTY output is quoted as all that Claude wrote, though a drop the PTY reports later is lost.
	it("says the quoted PTY output may be incomplete when the PTY had not reported", async () => {
		const ended = Promise.withResolvers<PtyRunResult>();
		try {
			const message = await captureFailure(ended.promise);
			expect(message).toStartWith("capture deadline");
			expect(message).toEndWith(
				"Claude output:\npartial\n[omp: the PTY had not ended, so its output above may be incomplete]",
			);
		} finally {
			ended.resolve({ cancelled: false, timedOut: true, outputDropped: true });
		}
	});

	it("marks the drop the PTY reported before the capture failed", async () => {
		const message = await captureFailure(
			Promise.resolve({ exitCode: 0, cancelled: false, timedOut: false, outputDropped: true }),
		);
		expect(message).toEndWith("Claude output:\npartial\n[omp: part of the PTY output was dropped]");
	});

	it("quotes the PTY output alone when the PTY reported no drop before the capture failed", async () => {
		const message = await captureFailure(Promise.resolve({ exitCode: 0, cancelled: false, timedOut: false }));
		expect(message).toEndWith("Claude output:\npartial");
	});
});
