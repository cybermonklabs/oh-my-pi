// A TOML parse after the worker closed its transport, when the vehicle sets the flag it handed over.
import { parentPort } from "node:worker_threads";
import { plantAfterTransportCloses, plantedTomlParse } from "./plants";

if (parentPort) plantAfterTransportCloses(parentPort, plantedTomlParse);
