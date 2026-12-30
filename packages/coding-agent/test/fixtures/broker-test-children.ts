/**
 * Run by auth-broker-test-children.test.ts as a direct `bun test` in this package, started
 * without the test-runtime marker, the way a developer's own `bun test` starts, with HOME on a
 * profile whose `config.yml` names a broker and whose token file holds its bearer. It starts
 * the omp CLI the two ways tests do (Bun's default environment, and a copy of `process.env`)
 * and prints what `omp auth-broker status --json` reported each time.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";

const cliPath = path.join(import.meta.dir, "..", "..", "src", "cli.ts");
const command = [process.execPath, cliPath, "auth-broker", "status", "--json"];

async function report(child: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<unknown> {
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.split("\n").findLast(entry => entry.startsWith("{"));
	return line === undefined ? { exitCode, stdout, stderr } : JSON.parse(line);
}

it("starts the omp CLI and reports the broker it found", async () => {
	const reports = [
		await report(Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" })),
		await report(Bun.spawn(command, { env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })),
	];
	console.log(`CLI_REPORTS ${JSON.stringify(reports)}`);
	expect(reports).toHaveLength(2);
}, 50_000);
