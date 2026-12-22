/**
 * Contract: `omp compress` counts a history-guard failure that ends a file's run as delivered only when it prints the
 * file's failed result. Where the session's dispose then rejects, that rejection replaces the result, and the failure
 * reaches the process sink from the session's close.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { runCompressCommand } from "@oh-my-pi/pi-coding-agent/compress/index";
import * as compressSession from "@oh-my-pi/pi-coding-agent/compress/session";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	meetHistoryFailure,
	openResumedSession,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";

let fixtureDir: TempDir;
let fixtureFile: string;
let target: string;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-compress-dispose-failure-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	target = path.join(fixtureDir.path(), "notes.md");
	await Bun.write(target, "The timeout parameter defaults to thirty seconds when no value is supplied.\n");
	return () => fixtureDir.remove();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("omp compress, a history-guard failure and a dispose that rejects", () => {
	// If this regresses, the failure counts as reported when the run's catch builds a result that the dispose's
	// rejection then replaces, so compress prints the dispose's error and the failure reaches no one.
	it.each(HISTORY_FAILURE_KINDS)("sends a %s whose result the dispose replaced to the process sink", async kind => {
		const resumed = await openResumedSession(fixtureFile, fixtureDir.path());
		const error = meetHistoryFailure(kind, resumed);
		spyOn(resumed.session, "prompt").mockRejectedValue(error);
		const dispose = resumed.session.dispose.bind(resumed.session);
		const disposeFailure = new Error("the session store did not close");
		const disposeSpy = spyOn(resumed.session, "dispose").mockImplementation(async options => {
			await dispose(options);
			throw disposeFailure;
		});
		spyOn(compressSession, "createCompressSession").mockResolvedValue({ session: resumed.session, model: "mock" });
		const lines: string[] = [];
		spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		const sink = captureHistoryFailureSink();
		try {
			const result = await runCompressCommand({ files: [target], maxRounds: 1 });

			expect(result.files.map(file => file.error)).toEqual([expect.stringContaining(disposeFailure.message)]);

			expect(lines.filter(line => line.includes(error.message))).toEqual([]);
			expect(sink.reports).toEqual([{ work: expect.any(String), error }]);
		} finally {
			sink.restore();
			disposeSpy.mockRestore();
			await resumed.close();
		}
	});
});
