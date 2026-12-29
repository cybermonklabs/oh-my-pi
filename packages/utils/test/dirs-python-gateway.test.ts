import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __saveDirsForTests, getConfigDirName, getPythonGatewayDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { saveEnv } from "./helpers/Uutils2";

it("uses shared XDG state only for the default agent directory", async () => {
	if (process.platform === "win32") return;
	const restoreDirs = __saveDirsForTests();
	const restoreEnv = saveEnv("PI_CONFIG_DIR", "XDG_STATE_HOME", "OMP_CONFIG_ROOT", "OMP_DOWNLOAD_ROOT");
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-python-gateway-"));
	const homedir = spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
	try {
		delete process.env.OMP_CONFIG_ROOT;
		delete process.env.OMP_DOWNLOAD_ROOT;
		process.env.PI_CONFIG_DIR = `.omp-test-${Snowflake.next()}`;
		process.env.XDG_STATE_HOME = path.join(root, "state");
		const app = path.join(root, "state", "omp");
		await fs.mkdir(app, { recursive: true });
		setAgentDir(path.join(os.homedir(), getConfigDirName(), "agent"));
		expect(getPythonGatewayDir()).toBe(path.join(app, "python-gateway"));
		const custom = path.join(root, "custom-agent");
		setAgentDir(custom);
		expect(getPythonGatewayDir()).toBe(path.join(custom, "python-gateway"));
	} finally {
		homedir.mockRestore();
		restoreEnv();
		restoreDirs();
		await fs.rm(root, { recursive: true, force: true });
	}
});
