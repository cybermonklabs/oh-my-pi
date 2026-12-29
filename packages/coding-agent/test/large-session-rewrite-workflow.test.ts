/**
 * The verdict step of `.github/workflows/large-session-rewrite-2gib.yml`, run as the workflow runs it (bash, the
 * step's own `set -o pipefail`, python3 piped through `tee` into the step summary) on JUnit fixtures. The job passes
 * only when the 2 GiB file passed one case for each of its two rewrite modes and bun exited 0.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const WORKFLOW = path.resolve(import.meta.dir, "../../../.github/workflows/large-session-rewrite-2gib.yml");
const START = "          set -o pipefail\n";
const END = "          PY\n";
/** The names bun gives the two cases of large-session-rewrite.integration.test.ts. */
const PLAIN = "rewrites a synthetic session beyond the string limit within the memory cap after a plain open";
const FAIL_CLOSED =
	"rewrites a synthetic session beyond the string limit within the memory cap after a fail-closed open that checks the content digest";

/** The verdict step's script, from its `set -o pipefail` to the end of the Python heredoc, without the YAML indent. */
function verdictScript(): string {
	const workflow = fs.readFileSync(WORKFLOW, "utf8");
	const start = workflow.indexOf(START);
	expect(start, "UNKNOWN: the workflow has no `set -o pipefail` line").toBeGreaterThan(-1);
	expect(workflow.indexOf(START, start + 1), "UNKNOWN: two `set -o pipefail` lines").toBe(-1);
	const end = workflow.indexOf(END, start);
	expect(end, "UNKNOWN: the verdict heredoc does not end").toBeGreaterThan(start);
	return workflow
		.slice(start, end + END.length)
		.split("\n")
		.map(line => line.replace(/^ {10}/, ""))
		.join("\n");
}

type CaseState = "pass" | "skip" | "fail";

function junit(cases: ReadonlyArray<[name: string, state: CaseState]>): string {
	const body = cases
		.map(([name, state]) => {
			const inner =
				state === "skip" ? "<skipped/>" : state === "fail" ? '<failure message="peak over the cap"/>' : "";
			return `<testcase name="${name}" classname="multi-gibabyte session rewrite">${inner}</testcase>`;
		})
		.join("");
	return `<?xml version="1.0"?><testsuites><testsuite name="large-session-rewrite">${body}</testsuite></testsuites>`;
}

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Runs the verdict step on a report (`undefined`: none written) and bun's exit code. */
async function verdict(report: string | undefined, bunExit: number) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rewrite-verdict-"));
	dirs.push(dir);
	if (report !== undefined) fs.writeFileSync(path.join(dir, "junit.xml"), report);
	const summary = path.join(dir, "step-summary.md");
	const proc = Bun.spawn(["bash", "-e", "-c", verdictScript()], {
		env: { PATH: "/usr/bin:/bin", RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary, rc: String(bunExit) },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(stdout.startsWith("VERDICT "), `UNKNOWN: the verdict code did not run: ${stderr}`).toBe(true);
	expect(fs.readFileSync(summary, "utf8")).toBe(stdout);
	return { line: stdout.trim(), exitCode };
}

describe("the 2 GiB workflow's verdict", () => {
	it("control: passes when both rewrite modes pass and bun exits 0", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "pass"],
				[FAIL_CLOSED, "pass"],
			]),
			0,
		);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT PASS: 2 pass/), exitCode: 0 });
	});

	it("fails when the fail-closed mode is skipped", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "pass"],
				[FAIL_CLOSED, "skip"],
			]),
			0,
		);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT INCOMPLETE: 1 pass, 1 skip/), exitCode: 1 });
	});

	it("fails when the plain mode is skipped", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "skip"],
				[FAIL_CLOSED, "pass"],
			]),
			0,
		);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT INCOMPLETE/), exitCode: 1 });
	});

	it("fails when a mode has no case in the report", async () => {
		const result = await verdict(junit([[PLAIN, "pass"]]), 0);
		expect(result).toEqual({
			line: expect.stringMatching(/^VERDICT INCOMPLETE: .*fail-closed missing/),
			exitCode: 1,
		});
	});

	it("fails when one mode ran twice and the other not at all", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "pass"],
				[PLAIN, "pass"],
			]),
			0,
		);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT INCOMPLETE/), exitCode: 1 });
	});

	it("fails when one case's name names both modes, so neither has a distinct case", async () => {
		const result = await verdict(
			junit([
				[
					"rewrites a synthetic session beyond the string limit within the memory cap after a plain or fail-closed open",
					"pass",
				],
			]),
			0,
		);
		expect(result).toEqual({
			line: expect.stringMatching(
				/^VERDICT INCOMPLETE: 1 pass, 0 skip, 0 fail \(plain missing; fail-closed missing\)/,
			),
			exitCode: 1,
		});
	});

	it("fails when a case that names both modes stands in for a missing one", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "pass"],
				[`${PLAIN} or a fail-closed open`, "pass"],
			]),
			0,
		);
		expect(result).toEqual({
			line: expect.stringMatching(/^VERDICT INCOMPLETE: 2 pass, .*fail-closed missing/),
			exitCode: 1,
		});
	});

	it("fails when every case is skipped", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "skip"],
				[FAIL_CLOSED, "skip"],
			]),
			0,
		);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT SKIPPED/), exitCode: 1 });
	});

	it("fails on a report with no case", async () => {
		const result = await verdict(junit([]), 0);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT UNKNOWN/), exitCode: 1 });
	});

	it("fails when bun wrote no report", async () => {
		const result = await verdict(undefined, 1);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT UNKNOWN: no JUnit report/), exitCode: 1 });
	});

	it("fails when a mode fails", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "pass"],
				[FAIL_CLOSED, "fail"],
			]),
			1,
		);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT FAIL/), exitCode: 1 });
	});

	it("fails when both modes pass but bun exits non-zero", async () => {
		const result = await verdict(
			junit([
				[PLAIN, "pass"],
				[FAIL_CLOSED, "pass"],
			]),
			1,
		);
		expect(result).toEqual({ line: expect.stringMatching(/^VERDICT UNKNOWN/), exitCode: 1 });
	});
});
