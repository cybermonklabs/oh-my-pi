import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type AsyncJob, AsyncJobManager } from "../src/async";
import { buildJobResult } from "../src/async/job-control";
import { collectElapsedTails, tailCursors, unseenTerminalOutput } from "../src/async/wait-output";
import { Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";

// A made-up value. The job reads it from a file at run time, so no command text holds it.
const VALUE = "DUMMY-not-a-secret-0001";
const LINE = `printf 'key = %s\\n' "$V"`;

/** One command hands data to the next through a file it writes with a redirection. */
const FILE_FORMS: Record<string, string> = {
	"a mktemp file under umask 077": `umask 077; f=$(mktemp "$PWD/h.XXXXXX"); ${LINE} > "$f"; cat "$f" > /dev/null`,
	"a file under umask 022": `umask 022; f=$PWD/conf; ${LINE} > "$f"; cat "$f" > /dev/null`,
	"a file renamed before use": `t=$(mktemp "$PWD/h.XXXXXX"); ${LINE} > "$t"; mv "$t" "$PWD/conf"; cat "$PWD/conf" > /dev/null`,
	"a file removed after use": `f=$(mktemp "$PWD/h.XXXXXX"); ${LINE} > "$f"; cat "$f" > /dev/null; rm -f "$f"`,
	"a file written through exec 3>": `f=$PWD/conf; exec 3>"$f"; ${LINE} >&3; exec 3>&-; cat "$f" > /dev/null`,
	"a here-document into a file": `f=$PWD/conf; cat > "$f" <<EOF\nkey = $V\nEOF\ncat "$f" > /dev/null`,
	"a config file": `f=$PWD/toolrc; printf 'option = "key = %s"\\n' "$V" > "$f"; cat "$f" > /dev/null`,
};

/** Where the form runs: the job's own shell, a function, a script `bash` runs in-engine, a command substitution. */
const WRAPPERS: Record<string, (body: string, dir: string) => Promise<string>> = {
	inline: async body => body,
	"a function": async body => `send() {\n${body}\n}\nsend`,
	"bash script.sh": async (body, dir) => {
		await Bun.write(`${dir}/script.sh`, `${body}\n`);
		return "bash script.sh";
	},
	"$( )": async body => `out=$(\n${body}\n)`,
};

let dir: TempDir;
let manager: AsyncJobManager;
let artifacts: string[];

function session(): ToolSession {
	return {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => dir.path(),
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		asyncJobManager: manager,
		settings: Settings.isolated(),
		allocateOutputArtifact: async () => {
			const path = dir.join(`artifact-${artifacts.length}.log`);
			artifacts.push(path);
			return { id: String(artifacts.length - 1), path };
		},
	};
}

/** Polls a shell-side marker: the job signals that its form has run. */
async function until(done: () => Promise<boolean>, what: string): Promise<void> {
	for (let waited = 0; waited < 10_000; waited += 10) {
		if (await done()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/**
 * Starts `form` in `wrapper` as a background job that stays running until the test releases it:
 * a `&` child of the bash tool, or the bash tool's own run sent to the background.
 */
async function startJob(form: string, wrapper: string, launch: "child" | "async"): Promise<AsyncJob> {
	await Bun.write(dir.join("value.txt"), `${VALUE}\n`);
	const body = await WRAPPERS[wrapper]!(`V=$(cat "$PWD/value.txt")\n${form}`, dir.path());
	const command = `${body}\ntouch ready\nuntil test -e release; do sleep 0.02; done`;
	const tool = new BashTool(session());
	const result =
		launch === "child"
			? await tool.execute("child", { command: `{\n${command}\n} &` })
			: await tool.execute("async", { command, async: true });
	const id = launch === "child" ? result.details?.backgroundJobs?.[0]?.id : result.details?.async?.jobId;
	const job = id ? manager.getJob(id) : undefined;
	if (!job) throw new Error("expected a background job");
	expect(JSON.stringify(result)).not.toContain(VALUE);
	await until(() => Bun.file(dir.join("ready")).exists(), "the form to run");
	return job;
}

/** The text an elapsed `wait` would show for `job` now, without consuming it. */
async function elapsedWaitRow(job: AsyncJob) {
	const tails = await collectElapsedTails(tailCursors(manager), "Main", [job], Date.now());
	tails.session.release();
	return tails.jobs[0];
}

async function settle(job: AsyncJob): Promise<string> {
	await Bun.write(dir.join("release"), "");
	await manager.waitForAll();
	const report = buildJobResult(session(), manager, "wait", [job], []).content[0];
	return report?.type === "text" ? report.text : "";
}

async function savedArtifacts(): Promise<string> {
	return (await Promise.all(artifacts.map(path => fs.readFile(path, "utf8").catch(() => "")))).join("\n");
}

beforeEach(() => {
	dir = TempDir.createSync("omp-stage-input-");
	manager = new AsyncJobManager({ onJobComplete: () => {} });
	artifacts = [];
});

afterEach(async () => {
	manager.cancelAll();
	await manager.dispose();
	releaseShellSessions(dir.path());
	await dir.remove();
});

describe("a file one command writes for the next stays out of what a job shows unasked", () => {
	for (const [wrapper] of Object.entries(WRAPPERS)) {
		for (const [name, form] of Object.entries(FILE_FORMS)) {
			for (const launch of ["child", "async"] as const) {
				const how = launch === "child" ? "a shell child" : "the bash tool's backgrounded run";
				it(`in a wait while it runs, as ${how}: ${name}, ${wrapper}`, async () => {
					const job = await startJob(form, wrapper, launch);
					const row = await elapsedWaitRow(job);
					expect(JSON.stringify(row)).not.toContain(VALUE);
					expect(row?.alsoNew).toContain(`proc://${job.id}/streams/`);
				});
			}

			it(`in its result, as a shell child: ${name}, ${wrapper}`, async () => {
				const job = await startJob(form, wrapper, "child");
				const text = await settle(job);
				expect(job.status).toBe("completed");
				expect(text).not.toContain(VALUE);
				expect(JSON.stringify(job.resultTail ?? null)).not.toContain(VALUE);
				expect(unseenTerminalOutput(job, "Main", manager) ?? "").not.toContain(VALUE);
				expect(await savedArtifacts()).not.toContain(VALUE);
				expect(text).toMatch(new RegExp(`Files written: proc://${job.id}/streams/\\d+ \\(1 line, \\d+B\\)`));

				// Asked for by its address, the file is still there to read.
				const file = (await job.outputs?.list())?.find(stream => stream.kind === "file");
				if (!file) throw new Error("expected the redirected file as a stream");
				const page = await job.outputs?.readLines(file.id, { from: 1, max: 1 });
				expect(page?.lines.join("\n")).toContain(VALUE);
			});
		}
	}
});

describe("the job's own output still shows unasked", () => {
	const OWN = `echo "key = $V"`;
	for (const wrapper of ["inline", "bash script.sh"]) {
		it(`as a shell child, ${wrapper}`, async () => {
			const job = await startJob(OWN, wrapper, "child");
			const row = await elapsedWaitRow(job);
			expect(row?.block).toContain(VALUE);
			await settle(job);
			expect(job.resultTail?.lines.join("\n")).toContain(VALUE);
			expect(await savedArtifacts()).toContain(VALUE);
		});
	}

	it("as the bash tool's backgrounded run", async () => {
		const job = await startJob(OWN, "inline", "async");
		expect((await elapsedWaitRow(job))?.block).toContain(VALUE);
	});
});

describe("a build log redirected into a file", () => {
	it("is named with its address and size, and read by that address", async () => {
		const job = await startJob(
			"{ printf 'compiling 1/2\\n'; printf 'compiling 2/2\\n'; } > build.log 2>&1",
			"inline",
			"child",
		);
		const row = await elapsedWaitRow(job);
		expect(row?.block).toBeUndefined();
		expect(row?.alsoNew).toBe(`also new: proc://${job.id}/streams/1 (+2 lines)`);

		const text = await settle(job);
		expect(text).toContain(`Files written: proc://${job.id}/streams/1 (2 lines, 28B)`);
		// The label repeats the command; no line of the log itself is in the result.
		expect(text.split("\n")).not.toContain("compiling 1/2");
		expect(text.split("\n")).not.toContain("compiling 2/2");
		const page = await job.outputs?.readLines(1, { from: 1, max: 2 });
		expect(page?.lines).toEqual(["compiling 1/2", "compiling 2/2"]);
	});

	it("lists the five newest files and counts the rest", async () => {
		const job = await startJob('for i in 1 2 3 4 5 6 7; do echo "log $i" > "log-$i.txt"; done', "inline", "child");
		const text = await settle(job);
		const line = text.split("\n").find(entry => entry.startsWith("Files written:"));
		expect(line).toBe(
			`Files written: ${[7, 6, 5, 4, 3].map(n => `proc://${job.id}/streams/${n} (1 line, 6B)`).join(", ")}, +2 more`,
		);
	});
});
