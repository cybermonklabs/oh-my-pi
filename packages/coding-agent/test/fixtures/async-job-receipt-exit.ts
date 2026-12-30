import * as fs from "node:fs";
import { setLogForwarder } from "@oh-my-pi/pi-utils/logger";
import { exitAfterCleanup } from "@oh-my-pi/pi-utils/postmortem";
import { AsyncJobManager } from "../../src/async/job-manager";
import { currentResult, resultOwner } from "../helpers/async-result-owner";

setLogForwarder({
	emit({ message, context }) {
		if (message === "Async results held-at-exit" || message === "Async results unresolved-at-exit") {
			fs.writeSync(1, `${JSON.stringify({ message, context })}\n`);
		}
	},
	flush() {},
});

const ownerBinding = resultOwner("ExitOwner");
const manager = new AsyncJobManager({});
const id = manager.publishCompleted("task", "global result", { text: "still owed" }, { ownerBinding });
const resultId = currentResult(manager, id).resultId;
await manager.dispose();

const warm = new AsyncJobManager({ resultScope: "worker-warm-up" });
const warmId = warm.publishCompleted("task", "warm-up", { text: "warm-up only" }, { ownerBinding });
const warmResultId = currentResult(warm, warmId).resultId;
await warm.dispose();
fs.writeSync(1, `${JSON.stringify({ resultId, warmResultId })}\n`);
if (process.argv[2] === "native") await exitAfterCleanup(0, { exit: "native" });
