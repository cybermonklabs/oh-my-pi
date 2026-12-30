import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";

const PLANTED_URL = "https://planted-broker.example";
const PLANTED_TOKEN = "planted-broker-bearer";
/** Variables that would send the probe somewhere other than its temporary home. */
const CLEARED_ENV = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"PI_TEST_RUNTIME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
];

/**
 * Run the declaration probe with HOME naming a temporary directory whose profile holds a
 * `config.yml` that names a broker and the token file for it, a stand-in for a developer's
 * own. Reports where the probe found the profile and what it resolved there.
 */
async function runDeclarationProbe(testChild: boolean, ...args: string[]) {
	using home = TempDir.createSync("@pi-ai-broker-declaration-");
	await Bun.write(home.join(".omp", "agent", "config.yml"), `auth.broker.url: ${PLANTED_URL}\n`);
	await Bun.write(home.join(".omp", "auth-broker.token"), `${PLANTED_TOKEN}\n`);
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name of CLEARED_ENV) delete env[name];
	env.HOME = home.path();
	env.USERPROFILE = home.path();
	env.PROBE_BROKER_URL = PLANTED_URL;
	// The probe is no test entrypoint, so without the marker it runs as production.
	if (testChild) env.PI_TEST_RUNTIME = "1";
	const probe = fileURLToPath(new URL("./fixtures/auth-broker-declaration-probe.ts", import.meta.url));
	const proc = Bun.spawn([process.execPath, probe, ...args], {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const line = stdout.split("\n").find(entry => entry.startsWith("PROBE: "));
	return {
		exitCode,
		profile: path.join(home.path(), ".omp"),
		observed: line ? JSON.parse(line.slice("PROBE: ".length)) : stderr,
	};
}

describe("auth broker resolution in a test process", () => {
	it("reads neither the profile's config.yml nor its token file while the test declared no broker", async () => {
		const { exitCode, profile, observed } = await runDeclarationProbe(true);
		expect({ exitCode, observed }).toEqual({
			exitCode: 0,
			observed: { testRuntime: true, configRoot: profile, agentDir: path.join(profile, "agent"), resolved: null },
		});
	}, 20_000);

	it("reads them in a production process", async () => {
		const { exitCode, profile, observed } = await runDeclarationProbe(false);
		expect({ exitCode, observed }).toEqual({
			exitCode: 0,
			observed: {
				testRuntime: false,
				configRoot: profile,
				agentDir: path.join(profile, "agent"),
				resolved: { url: PLANTED_URL, token: PLANTED_TOKEN },
			},
		});
	}, 20_000);

	it("reads them in a test process that declared the broker they name", async () => {
		const { exitCode, observed } = await runDeclarationProbe(true, "declare");
		expect({ exitCode, resolved: observed.resolved }).toEqual({
			exitCode: 0,
			resolved: { url: PLANTED_URL, token: PLANTED_TOKEN },
		});
	}, 20_000);
});
