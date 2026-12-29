import { startDaemonBrokerFromEnvironment } from "../../src/launch/broker";

await startDaemonBrokerFromEnvironment({ endpointCheckMs: 60_000 });
