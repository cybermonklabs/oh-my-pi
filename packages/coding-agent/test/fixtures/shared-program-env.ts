import * as path from "node:path";
import { getAgentDir, setProfile } from "@oh-my-pi/pi-utils";
import { CustomToolLoader } from "../../src/extensibility/custom-tools/loader";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { brokerEnvFromParent } from "../../src/subprocess/worker-client";

const [scenario, dir] = process.argv.slice(2);
if (!dir) throw new Error("Expected a fixture directory");

switch (scenario) {
	case "profile": {
		await loadExtensions([], dir);
		setProfile("shared-env-test");
		process.env.PATH = "/session/bin";
		process.env.HTTPS_PROXY = "http://session-proxy.invalid";
		process.stdout.write(JSON.stringify({ ...brokerEnvFromParent({}), EXPECTED_AGENT_DIR: getAgentDir() }));
		break;
	}
	case "custom-tool": {
		const tool = path.join(dir, "tool.ts");
		await Bun.write(tool, `process.env.PI_TEST_CUSTOM_TOOL_ENV = "from-custom-tool"; export default () => [];`);
		const loader = new CustomToolLoader(dir, []);
		await loader.load([{ path: tool }]);
		if (loader.errors.length !== 0) throw new Error(JSON.stringify(loader.errors));
		process.stdout.write(
			JSON.stringify({ ...brokerEnvFromParent({}), CONTROL_TOOL_EXPORT: process.env.PI_TEST_CUSTOM_TOOL_ENV }),
		);
		break;
	}
	default:
		throw new Error(`Unknown environment fixture ${scenario}`);
}
