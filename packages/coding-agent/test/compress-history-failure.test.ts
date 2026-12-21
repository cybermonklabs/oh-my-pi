/**
 * Contract: `omp compress` subscribes no host to its sessions, so it writes their `error` notices to stderr itself,
 * naming the file, and a history-guard failure that ends a file's run reports the file `failed`, never `cancelled`.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { runCompressCommand } from "@oh-my-pi/pi-coding-agent/compress/index";
import * as compressSession from "@oh-my-pi/pi-coding-agent/compress/session";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	failAssistantStore,
	HISTORY_FAILURE_KINDS,
	meetHistoryFailure,
	openResumedSession,
	type ResumedSession,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";

let fixtureDir: TempDir;
let fixtureFile: string;
let target: string;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-compress-history-failure-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	target = path.join(fixtureDir.path(), "notes.md");
	await Bun.write(target, "The timeout parameter defaults to thirty seconds when no value is supplied.\n");
	return () => fixtureDir.remove();
});

afterEach(() => {
	vi.restoreAllMocks();
});
/** Compress `target` with each file's session the resumed one, collecting what compress writes to stderr. */
async function compressWith(resumed: ResumedSession) {
	spyOn(compressSession, "createCompressSession").mockResolvedValue({ session: resumed.session, model: "mock" });
	const lines: string[] = [];
	spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	});
	const sink = captureHistoryFailureSink();
	try {
		const result = await runCompressCommand({ files: [target], maxRounds: 1 });
		return { result, lines, sink };
	} finally {
		sink.restore();
		// Compress disposed the session; this closes the auth store the helper opened for it.
		await resumed.close();
	}
}

describe("omp compress and a history-guard failure", () => {
	// If this regresses, a failure its session reports as a notice reaches no one until the session's close.
	it.each(HISTORY_FAILURE_KINDS)("writes the error notice of a %s its session met to stderr", async kind => {
		const resumed = await openResumedSession(fixtureFile, fixtureDir.path());
		const { thrown } = failAssistantStore(kind, resumed);
		const { lines, sink } = await compressWith(resumed);

		expect(thrown).toHaveLength(1);
		expect(lines.filter(line => line.includes(thrown[0]!.message))).toEqual([
			`  ${shortenPath(target)}: Handling the agent's message_end event failed: ${thrown[0]!.message}`,
		]);
		expect(sink.reports).toEqual([]);
	});

	// If this regresses, a run that met a guard failure reads as cancelled, as if someone stopped it.
	it.each(HISTORY_FAILURE_KINDS)("reports a file whose run met a %s as failed", async kind => {
		const resumed = await openResumedSession(fixtureFile, fixtureDir.path());
		const error = meetHistoryFailure(kind, resumed);
		spyOn(resumed.session, "prompt").mockRejectedValue(error);
		const { result, lines, sink } = await compressWith(resumed);

		expect(result.files).toEqual([{ path: target, status: "failed", rounds: 0, error: error.message }]);
		expect(result.exitCode).toBe(1);
		expect(lines.filter(line => line.includes(error.message))).toHaveLength(1);
		expect(sink.reports).toEqual([]);
	});
});
