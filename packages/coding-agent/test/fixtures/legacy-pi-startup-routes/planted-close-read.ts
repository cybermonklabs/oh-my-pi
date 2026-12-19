// A configuration read after the worker closed its transport, when the vehicle sets the flag it handed over.
import { parentPort } from "node:worker_threads";
import { plantAfterTransportCloses, plantedConfigRead } from "./plants";

if (parentPort) plantAfterTransportCloses(parentPort, plantedConfigRead);
