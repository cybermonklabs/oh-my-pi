import type * as LocalLlm from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { clipToWindow } from "@oh-my-pi/pi-mnemopi/core/text-window";
import { getEnvApiKey } from "../../../ai/src/env-api-key";

export type Llm = typeof LocalLlm;
export const window = [clipToWindow, getEnvApiKey];
