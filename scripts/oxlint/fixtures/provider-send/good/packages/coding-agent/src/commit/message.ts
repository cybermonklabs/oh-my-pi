import type { Model } from "@oh-my-pi/pi-ai";
import { type Context, getEnvApiKey } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { wireModel } from "@oh-my-pi/pi-ai/providers/wire-model";
import "@oh-my-pi/pi-ai/providers/register-builtins";
import { noConversation, sendComplete } from "../session/provider-send";

export async function commitMessage(model: Model, context: Context) {
	const { installGlobalProxyFetch } = await import("@oh-my-pi/pi-ai/utils/proxy");
	const [{ PASTE_CODE_LOGIN_PROVIDERS }, oauth] = await Promise.all([
		import("@oh-my-pi/pi-ai"),
		import("@oh-my-pi/pi-ai/oauth"),
	]);
	installGlobalProxyFetch();
	const reply = sendComplete(model, context, noConversation("commit-message"));
	return [reply, AIError, wireModel, getEnvApiKey, PASTE_CODE_LOGIN_PROVIDERS, oauth];
}
