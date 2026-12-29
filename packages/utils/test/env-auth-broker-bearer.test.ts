import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Synthetic values only.
const BEARER = "0b5e7c9a1d3f5b7e9c2a4d6f8b1e3c5a7d9f2b4e6c8a1d3f5b7e9c2a4d6f8b1e";
const NAMES = ["OMP_AUTH_BROKER_TOKEN", "PI_AUTH_BROKER_TOKEN", "SAMI_OMP_AUTH_BROKER_TOKEN"];
const ENV_MODULE = path.join(import.meta.dir, "../src/env.ts");

let root: string;
let home: string;
let project: string;
let agentDir: string;
let credentialFile: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "env-auth-broker-bearer-"));
	home = path.join(root, "home");
	project = path.join(root, "project");
	agentDir = path.join(root, "agent");
	for (const dir of [home, project, agentDir]) fs.mkdirSync(dir, { recursive: true });
	credentialFile = path.join(root, "broker-credential");
	fs.writeFileSync(credentialFile, "synthetic credential file\n");
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/**
 * The environment omp gives a child process, from a fresh omp process started in `project` with
 * `env`: the probe loads the dotenv files as omp does at startup, then asks filterChildShellEnv.
 */
function childEnv(env: Record<string, string>): Record<string, string> {
	const probe = path.join(root, "probe.ts");
	fs.writeFileSync(
		probe,
		`const { filterChildShellEnv } = await import(${JSON.stringify(ENV_MODULE)});\n` +
			"console.log(JSON.stringify(filterChildShellEnv(process.env, process.cwd())));\n",
	);
	const result = Bun.spawnSync([process.execPath, probe], {
		cwd: project,
		env: { PATH: process.env.PATH ?? "", HOME: home, PI_CODING_AGENT_DIR: agentDir, ...env },
	});
	if (result.exitCode !== 0) throw new Error(`probe failed: ${result.stderr.toString()}`);
	return JSON.parse(result.stdout.toString());
}

const dotenv = `OMP_AUTH_BROKER_TOKEN=${BEARER}\nSAMI_OMP_AUTH_BROKER_TOKEN=${BEARER}\n`;

describe("a child process gets no auth-broker bearer while omp has a credential file", () => {
	it.each([
		["$HOME/.env", () => path.join(home, ".env")],
		["the project .env", () => path.join(project, ".env")],
		["the agent dir .env", () => path.join(agentDir, ".env")],
	])("drops a bearer from %s", (_name, file) => {
		fs.writeFileSync(file(), dotenv);
		// The control: without the credential file the dotenv bearer reaches omp's own environment.
		const loaded = childEnv({});
		expect(NAMES.some(name => loaded[name] === BEARER) || file() === path.join(project, ".env")).toBe(true);

		const child = childEnv({ OMP_AUTH_BROKER_TOKEN_FILE: credentialFile });
		expect(child.OMP_AUTH_BROKER_TOKEN_FILE).toBe(credentialFile);
		for (const name of NAMES) expect(child[name]).toBeUndefined();
		expect(JSON.stringify(child)).not.toContain(BEARER);
	});

	it("drops a bearer the caller set, while omp has a credential file", () => {
		const child = childEnv({
			OMP_AUTH_BROKER_TOKEN_FILE: credentialFile,
			OMP_AUTH_BROKER_TOKEN: BEARER,
			PI_AUTH_BROKER_TOKEN: BEARER,
			SAMI_OMP_AUTH_BROKER_TOKEN: BEARER,
		});
		for (const name of NAMES) expect(child[name]).toBeUndefined();
	});

	it("passes a caller's bearer on when omp has no credential file (unchanged behavior)", () => {
		const child = childEnv({ OMP_AUTH_BROKER_TOKEN: BEARER });
		expect(child.OMP_AUTH_BROKER_TOKEN).toBe(BEARER);
	});
});
