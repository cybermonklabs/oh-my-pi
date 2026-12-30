import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const BEARER = "developer-broker-bearer";
const packageDir = path.resolve(import.meta.dir, "..");
const fixture = path.join(import.meta.dir, "fixtures", "broker-test-children.ts");
/** Variables that would point the run at a profile or broker other than its planted home's. */
const CLEARED_ENV = [
	"PI_TEST_RUNTIME",
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
];

/**
 * An omp CLI that a test spawns has a production entrypoint, so only the test-runtime marker
 * it inherits keeps it off the broker that the developer's own `config.yml` and broker token
 * file name. A direct `bun test` starts without that marker; the test preload must give it to
 * the children the test starts.
 */
describe("an omp CLI that a direct `bun test` starts", () => {
	it("reads no broker from the developer's config.yml and token file", async () => {
		using dir = TempDir.createSync("@omp-broker-test-children-");
		const requests: string[] = [];
		const broker = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				requests.push(`${req.method} ${url.pathname} ${req.headers.get("authorization") ?? "(no bearer)"}`);
				return Response.json({ ok: true, version: "developer-broker" });
			},
		});
		try {
			// The developer's home: config.yml names their broker, the token file holds its bearer.
			await Bun.write(dir.join("home", ".omp", "agent", "config.yml"), `auth.broker.url: ${broker.url.origin}\n`);
			await Bun.write(dir.join("home", ".omp", "auth-broker.token"), `${BEARER}\n`);
			const env: Record<string, string | undefined> = {
				...process.env,
				HOME: dir.join("home"),
				USERPROFILE: dir.join("home"),
			};
			for (const name of CLEARED_ENV) delete env[name];
			const run = Bun.spawn([process.execPath, "test", fixture], {
				// The package's own bunfig.toml decides what a `bun test` started here preloads.
				cwd: packageDir,
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(run.stdout).text(),
				new Response(run.stderr).text(),
				run.exited,
			]);
			const line = `${stdout}\n${stderr}`.split("\n").find(entry => entry.startsWith("CLI_REPORTS "));
			const notConfigured = { ok: false, reason: "not_configured" };
			expect({ exitCode, reports: line ? JSON.parse(line.slice("CLI_REPORTS ".length)) : stderr, requests }).toEqual(
				{
					exitCode: 0,
					reports: [notConfigured, notConfigured],
					requests: [],
				},
			);
		} finally {
			await broker.stop(true);
		}
	}, 60_000);
});
