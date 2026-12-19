// Marks the subagent init message's arrival, then runs a planted configuration read inside the snapshot window.
import { parentPort } from "node:worker_threads";
import { markFirstMessage, plantedConfigRead } from "./plants";

if (parentPort) markFirstMessage(parentPort, plantedConfigRead);
