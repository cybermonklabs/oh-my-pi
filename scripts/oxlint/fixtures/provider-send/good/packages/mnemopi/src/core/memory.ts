import { callConfiguredCompletion } from "./local-llm";

export function consolidate(prompt: string): Promise<unknown> {
	return callConfiguredCompletion(prompt);
}
