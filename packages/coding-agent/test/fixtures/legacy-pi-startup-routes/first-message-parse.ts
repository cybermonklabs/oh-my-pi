// Marks the subagent init message's arrival, then runs a planted TOML parse inside the snapshot window.
import { parentPort } from "node:worker_threads";
import { markFirstMessage, plantedTomlParse } from "./plants";

if (parentPort) markFirstMessage(parentPort, plantedTomlParse);
