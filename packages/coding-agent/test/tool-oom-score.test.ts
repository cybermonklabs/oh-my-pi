import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { encodeMessage, FrameDecoder } from "@oh-my-pi/pi-coding-agent/daemon/modules/speech-frames";
import { resolveWorkerSpawnCmd } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import { tinyWorkerEnv } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { TTS_WORKER_ARG } from "@oh-my-pi/pi-coding-agent/tts/tts-client";
import type { TtsWorkerInbound } from "@oh-my-pi/pi-coding-agent/tts/tts-protocol";
import { TempDir } from "@oh-my-pi/pi-utils";
import { BELOW_TOOL_SCORE, BELOW_TOOL_SCORE_TIMEOUT_MS, belowToolScore } from "../../utils/test/helpers/tool-process";

const SCORE = "/proc/self/oom_score_adj";

describe.skipIf(!BELOW_TOOL_SCORE)("tool processes run with oom_score_adj 1000", () => {
	let dir: TempDir;

	beforeEach(async () => {
		dir = TempDir.createSync("@omp-tool-oom-score-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: dir.path() });
	});

	afterEach(() => {
		resetSettingsForTest();
		dir.removeSync();
	});

	// The embedded shell's external command receives the adjustment before exec; the host keeps its own.
	const EXTERNAL_SCORE = "a program a bash tool command runs";
	it(
		EXTERNAL_SCORE,
		async () => {
			await belowToolScore(import.meta.path, EXTERNAL_SCORE, async before => {
				const result = await executeBash(`/bin/cat ${SCORE}`, { cwd: dir.path(), timeout: 10_000 });
				expect(result.exitCode).toBe(0);
				expect(result.output.trim()).toBe("1000");
				expect(await Bun.file(SCORE).text()).toBe(before);
			});
		},
		BELOW_TOOL_SCORE_TIMEOUT_MS,
	);

	// Non-tool inference workers must not receive the tool adjustment. The TTS worker speaks the daemon speech
	// module's frame protocol on stdin/stdout and SIGKILLs itself when stdin closes, so it is driven the way that
	// module drives it (its command and environment, piped stdio), without a daemon or an inference model.
	const WORKER_SCORE = "leaves an inference worker at this process's value";
	it(
		WORKER_SCORE,
		async () => {
			await belowToolScore(import.meta.path, WORKER_SCORE, async before => {
				const command = resolveWorkerSpawnCmd(TTS_WORKER_ARG);
				const worker = Bun.spawn(command.cmd, {
					cwd: command.cwd,
					env: tinyWorkerEnv(),
					stdin: "pipe",
					stdout: "pipe",
					stderr: "ignore",
				});
				try {
					const ping: TtsWorkerInbound = { type: "ping", id: "oom-score" };
					worker.stdin.write(encodeMessage(ping));
					await worker.stdin.flush();
					// The pong shows the worker's entry ran: its score is the one its startup left.
					const decoder = new FrameDecoder();
					let ponged = false;
					for await (const chunk of worker.stdout) {
						decoder.push(chunk, ({ header }) => {
							if (header.type === "pong" && header.id === ping.id) ponged = true;
						});
						if (ponged) break;
					}
					expect(ponged, "the TTS worker answered the ping").toBe(true);
					expect(await Bun.file(`/proc/${worker.pid}/oom_score_adj`).text()).toBe(before);
				} finally {
					// As the daemon stops a speech worker: there is no close handshake.
					worker.kill("SIGKILL");
					await worker.exited;
				}
			});
		},
		BELOW_TOOL_SCORE_TIMEOUT_MS,
	);
});
