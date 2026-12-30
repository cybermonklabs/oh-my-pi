// Integration test: real timers are required (ts-no-test-timers exception). The helpers are separate processes
// that a client process starts detached, and the bound under test is how long each outlives that client. The test
// waits on each helper's own exit (`Process.waitForExit`, bounded), never on a guessed sleep.
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * How long a helper may outlive the last omp process that uses it. A daemon broker whose last client is gone shuts
 * down after its idle grace (`DEFAULT_IDLE_GRACE_MS` in `src/launch/broker.ts`, 3 s; the client here sets no
 * `OMP_DAEMON_IDLE_GRACE_MS`), and on its way out stops each child it supervises within 2 s (the text-predict
 * daemon). The rest is margin for a loaded machine.
 */
const BOUND_MS = 10_000;

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");

/**
 * Starts the helpers an interactive omp starts (the text-predict daemon under its machine-global broker, and the
 * project broker), prints their pids as one JSON line, waits for its stdin to close, then ends as
 * `OMP_TEST_CLIENT_END` says: `close` (omp's normal end: close every broker connection and exit) or a signal it
 * sends itself.
 */
const CLIENT = [
	`import { getAgentDir } from "@oh-my-pi/pi-utils";`,
	`import { closeDaemonClients, daemonClientForGlobal, daemonClientForProject } from ${JSON.stringify(path.join(PACKAGE_ROOT, "src/launch/client.ts"))};`,
	`import { daemonRuntimeDir } from ${JSON.stringify(path.join(PACKAGE_ROOT, "src/launch/paths.ts"))};`,
	`import { readLiveDaemonBrokerPid } from ${JSON.stringify(path.join(PACKAGE_ROOT, "src/launch/presence.ts"))};`,
	`import { closeTextPrediction, requestTextPrediction } from ${JSON.stringify(path.join(PACKAGE_ROOT, "src/predict/client.ts"))};`,
	`import { TEXT_PREDICT_BROKER_SCOPE, textPredictDaemon } from ${JSON.stringify(path.join(PACKAGE_ROOT, "src/predict/protocol.ts"))};`,
	`await requestTextPrediction("ngram", "please ", "re");`,
	`const project = await daemonClientForProject(process.env.OMP_TEST_PROJECT_DIR);`,
	`await project.request({ op: "ping" });`,
	`const global = await daemonClientForGlobal(TEXT_PREDICT_BROKER_SCOPE);`,
	`const described = await global.request({ op: "describe", name: textPredictDaemon(global.projectDir, getAgentDir()).name });`,
	`console.log("HELPERS " + JSON.stringify({`,
	`	"project broker": (await readLiveDaemonBrokerPid(daemonRuntimeDir(project.projectDir))) ?? null,`,
	`	"text-predict broker": (await readLiveDaemonBrokerPid(global.projectDir)) ?? null,`,
	`	"text-predict daemon": described.op === "describe" ? (described.daemon.pid ?? null) : null,`,
	`}));`,
	`await Bun.stdin.text();`,
	`if (process.env.OMP_TEST_CLIENT_END === "close") {`,
	`	closeTextPrediction();`,
	`	await closeDaemonClients();`,
	`	process.exit(0);`,
	`}`,
	`process.kill(process.pid, process.env.OMP_TEST_CLIENT_END);`,
].join("\n");

/** Runs the client in a fresh HOME, ends it as `end` says, and returns the helpers alive `BOUND_MS` after it exited. */
async function helpersOutlivingTheClient(end: "close" | "SIGKILL" | "SIGTERM"): Promise<string[]> {
	using tempDir = TempDir.createSync("@omp-helper-exit-");
	const home = tempDir.join("home");
	const project = tempDir.join("project");
	await fs.mkdir(home);
	await fs.mkdir(project);
	const child = Bun.spawn([process.execPath, "-e", CLIENT], {
		cwd: PACKAGE_ROOT,
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			PI_CONFIG_DIR: ".omp",
			// Every helper scope lives under this HOME's `.omp`, not the config root the test preload gave this
			// process, which every child would share.
			OMP_CONFIG_ROOT: undefined,
			OMP_DAEMON_IDLE_GRACE_MS: undefined,
			OMP_TEST_PROJECT_DIR: project,
			OMP_TEST_CLIENT_END: end,
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	const pinned = new Map<string, Process>();
	try {
		// The client's first stdout line that starts with `HELPERS ` names its helpers.
		const reader = child.stdout.getReader();
		const decoder = new TextDecoder();
		let text = "";
		let named: string | undefined;
		while (named === undefined) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			named = text
				.split("\n")
				.slice(0, -1)
				.find(line => line.startsWith("HELPERS "));
		}
		// Read the rest too, so the client never waits on a full pipe.
		void (async () => {
			for (;;) if ((await reader.read()).done) return;
		})().catch(() => undefined);
		if (named === undefined) {
			throw new Error(
				`UNKNOWN: the client named no helper (exit ${await child.exited}): ${text.slice(-1000)} ${(await stderr).slice(-2000)}`,
			);
		}
		const helpers = JSON.parse(named.slice("HELPERS ".length)) as Record<string, number | null>;
		// The instrument: each helper is named and alive while its client runs, so a helper that is gone later went
		// after the client, not before the first look.
		for (const [role, pid] of Object.entries(helpers)) {
			const helper = pid === null ? null : Process.fromPid(pid);
			if (!helper) throw new Error(`UNKNOWN: no live ${role} while the client ran (pid ${pid})`);
			pinned.set(role, helper);
		}
		expect([...pinned.keys()].sort()).toEqual(["project broker", "text-predict broker", "text-predict daemon"]);
		child.stdin.end();
		await child.exited;
		// The client ended the way this row names: a signal it sent itself, or its own exit 0 after closing.
		if (end === "close") {
			expect(child.exitCode).toBe(0);
			expect(child.signalCode).toBeNull();
		} else {
			expect(child.signalCode).toBe(end);
		}
		const left: string[] = [];
		await Promise.all(
			[...pinned].map(async ([role, helper]) => {
				if (!(await helper.waitForExit({ timeoutMs: BOUND_MS }))) left.push(role);
			}),
		);
		return left.sort();
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		for (const helper of pinned.values()) {
			await helper.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 }).catch(() => false);
		}
	}
}

describe("omp's helper processes after the last omp process that uses them ends", () => {
	it("are gone within the bound after the client closes its broker connections and exits", async () => {
		expect(await helpersOutlivingTheClient("close")).toEqual([]);
	}, 60_000);

	it("are gone within the bound after the client is killed with SIGKILL", async () => {
		expect(await helpersOutlivingTheClient("SIGKILL")).toEqual([]);
	}, 60_000);

	it("are gone within the bound after the client ends on SIGTERM", async () => {
		expect(await helpersOutlivingTheClient("SIGTERM")).toEqual([]);
	}, 60_000);
});
