/**
 * Probe for the `DEATH_STAGES` lookup swap (`Set.has` -> `Object.hasOwn` over an object
 * literal): a stage named like a property every object inherits must still read as "not a death
 * stage". `in`, or a truthy index, would answer yes for these.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	logSubagentRunDeath,
	type SubagentRunDeath,
	type SubagentRunDeathStage,
	watchSubagentRunDeath,
} from "@oh-my-pi/pi-coding-agent/task/run-death";
import { logger } from "@oh-my-pi/pi-utils";

let logDir = "";

beforeEach(() => {
	logDir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-stage-lookup-"));
	logger.setTransports({ console: false, file: logDir });
});

afterEach(() => {
	logger.setTransports({ console: false, file: true });
	fs.rmSync(logDir, { recursive: true, force: true });
});

function namedFor(stage: string): { named: boolean; onDisk: number } {
	const watch = watchSubagentRunDeath("ProbeInherited");
	try {
		logSubagentRunDeath({
			id: "ProbeInherited",
			agent: "probe",
			stage: stage as SubagentRunDeathStage,
			launch: watch.token,
			transcript: "unknown",
			error: "boom",
			durationMs: 1,
		} as SubagentRunDeath);
		logger.flush();
		const onDisk = fs
			.readdirSync(logDir)
			.flatMap(name => fs.readFileSync(path.join(logDir, name), "utf8").split("\n"))
			.filter(line => line.includes(watch.token)).length;
		return { named: watch.named, onDisk };
	} finally {
		watch.close();
	}
}

test("CONTROL: a stage the list holds is found", () => {
	expect(namedFor("worker-lost")).toEqual({ named: true, onDisk: 1 });
});

test.each(["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"])(
	"a stage named %p is not a death stage",
	stage => {
		expect(namedFor(stage)).toEqual({ named: false, onDisk: 1 });
	},
);
