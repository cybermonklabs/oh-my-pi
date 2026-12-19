// Marks the subagent init message's arrival before the worker entry handles it.
import { parentPort } from "node:worker_threads";
import { markFirstMessage } from "./plants";

if (parentPort) markFirstMessage(parentPort);
