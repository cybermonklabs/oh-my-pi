// Mnemopi's completion transport (SEND_MODULES): it wraps pi-ai's completeSimple.
import { completeSimple } from "@oh-my-pi/pi-ai";

export async function callConfiguredCompletion(prompt: string): Promise<unknown> {
	return [completeSimple, prompt];
}
