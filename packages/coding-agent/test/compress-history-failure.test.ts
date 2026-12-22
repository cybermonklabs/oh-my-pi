/**
 * Contract: `omp compress` subscribes no host to its sessions, so it writes an `error` notice that carries a
 * history-guard failure to stderr itself, naming the file, and no other notice; a history-guard failure that ends a
 * file's run reports the file `failed`, never `cancelled`.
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
	// If this regresses, a failure its session reports as a notice reaches no one until the session's close, or compress
	// writes error notices it never showed, such as a setting that failed to apply.
	it.each(HISTORY_FAILURE_KINDS)("writes only the error notice of a %s its session met to stderr", async kind => {
		const resumed = await openResumedSession(fixtureFile, fixtureDir.path());
		const { thrown } = failAssistantStore(kind, resumed);
		const ordinary = "Refreshing the model list failed: the network is down";
		const causeless = "Failed to apply external thinking: Error: no think tool";
		const prompt = resumed.session.prompt.bind(resumed.session);
		spyOn(resumed.session, "prompt").mockImplementation((text, options) => {
			resumed.session.emitNotice("error", ordinary, "session", new Error("the network is down"));
			resumed.session.emitNotice("error", causeless);
			return prompt(text, options);
		});
		const { lines, sink } = await compressWith(resumed);

		expect(thrown).toHaveLength(1);
		const guard = `Handling the agent's message_end event failed: ${thrown[0]!.message}`;
		const written = lines.filter(line => [ordinary, causeless, guard].some(text => line.includes(text)));
		expect(written).toEqual([`  ${shortenPath(target)}: ${guard}`]);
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
		// The session closes before compress prints the file's result, so its close reports the failure as well.
		expect(sink.reports).toEqual([{ work: expect.any(String), error }]);
	});
});
