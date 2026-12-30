/**
 * Run as a child by auth-broker-test-declaration.test.ts, with HOME naming a temporary
 * directory that holds a planted `config.yml` and broker token file, as a developer's own
 * home does. Prints where the profile lives and the broker connection
 * resolveAuthBrokerConfig found there, as one JSON line. With `declare` it first declares
 * the planted broker as one it set up itself.
 */
import * as authBroker from "@oh-my-pi/pi-ai/auth-broker";
import { getAgentDir, getConfigRootDir, isBunTestRuntime } from "@oh-my-pi/pi-utils";

const brokerUrl = process.env.PROBE_BROKER_URL;
if (!brokerUrl) throw new Error("PROBE_BROKER_URL is required");

if (process.argv[2] === "declare") authBroker.allowAuthBrokerForTests(brokerUrl);
const resolved = await authBroker.resolveAuthBrokerConfig();
console.log(
	`PROBE: ${JSON.stringify({ testRuntime: isBunTestRuntime(), configRoot: getConfigRootDir(), agentDir: getAgentDir(), resolved })}`,
);
