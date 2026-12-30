import { completeSimple as plantedDirect } from "@oh-my-pi/pi-ai";
import type { callConfiguredCompletion } from "@oh-my-pi/pi-mnemopi/core/local-llm";

export type Completion = typeof callConfiguredCompletion;
export { plantedDirect };
