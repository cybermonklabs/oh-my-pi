import { vendorRequestFetch } from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import {
	type Api,
	type FetchImpl,
	IMAGE_GENERATION_APIS,
	type ImageGenerationApi,
	type Model,
} from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { guardModelRequest } from "../model-call-guard";
import { getProviderHooks } from "../provider-hooks";
import { assertProviderEnabled } from "../registry/oauth";
<<<<<<< HEAD
import { generateAntigravityCliImage } from "./antigravity-cli";
||||||| 571236a1085b
import { isFactoryDroidModel } from "../providers/factory-droid";
import { generateFactoryDroidImage } from "./factory-droid";
=======
import { isFactoryDroidModel } from "../providers/factory-droid";
import { isRedirectedOpenAIModel, withOpenAIVendorBaseUrl } from "../providers/openai-vendor-model";
import { generateFactoryDroidImage } from "./factory-droid";
>>>>>>> 899836acd5f0
import { generateGoogleImage } from "./google-generative-ai";
import { generateOpenAIImage } from "./openai-images";
import { generateHostedImage } from "./openai-hosted";
import { generateOpenRouterImage } from "./openrouter-images";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

export * from "./antigravity-cli";
export * from "./google-generative-ai";
export * from "./openai-hosted";
export * from "./openai-images";
export * from "./openrouter-images";
export * from "./types";

export type { ImageGenerationApi } from "@oh-my-pi/pi-catalog/types";

/** Whether a catalog API generates images through one of the pi-ai image clients. */
export function isImageGenerationApi(api: Api): api is ImageGenerationApi {
	return (IMAGE_GENERATION_APIS as readonly Api[]).includes(api);
}

/**
 * Generate (or edit, when `request.inputImages` is set) images through the provider's hook, else the
 * transport selected by the model's `api`. The prompt is model-written text, so the request passes the
 * process's model-call guard.
 */
export async function generateImage(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	// A provider turned off in its auth rules is never called, even with a key passed in directly.
	assertProviderEnabled(model.provider);
	return guardModelRequest(model, () => dispatchImage(model, request, options));
}

/**
 * The image client's default fetch, for callers that wrap it before sending.
 * Hosted Responses requests trust extra CAs only when their carrier is redirected.
 */
export function defaultImageFetch(model: Model<Api>, carrier?: Model<Api>): FetchImpl {
	if (!sendsToHostedImage(model)) return fetch;
	const redirected = carrier !== undefined && isRedirectedOpenAIModel(withOpenAIVendorBaseUrl(carrier));
	return vendorRequestFetch(undefined, redirected);
}

/** Factory Droid claims its image models before the hosted Responses client. */
function sendsToHostedImage(model: Model<Api>): boolean {
	return !isFactoryDroidModel(model) && (model.api === "openai-responses" || model.api === "openai-codex-responses");
}

function dispatchImage(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const hooks = getProviderHooks(model.provider);
	if (hooks?.generateImage) return hooks.generateImage(model, request, options);
<<<<<<< HEAD
||||||| 571236a1085b
	if (isFactoryDroidModel(model)) return generateFactoryDroidImage(model, request, options);
=======
	if (isFactoryDroidModel(model)) return generateFactoryDroidImage(model, request, options);
	if (sendsToHostedImage(model)) return generateHostedImage(model, request, options);
>>>>>>> 899836acd5f0
	switch (model.api) {
		case "openai-images":
			return generateOpenAIImage(model, request, options);
		case "openrouter-images":
			return generateOpenRouterImage(model, request, options);
		case "google-generative-ai":
			return generateGoogleImage(model, request, options);
<<<<<<< HEAD
		case "openai-responses":
		case "openai-codex-responses":
			return generateHostedImage(model, request, options);
		case "antigravity-acp":
			return generateAntigravityCliImage(model, request, options);
||||||| 571236a1085b
		case "openai-responses":
		case "openai-codex-responses":
			return generateHostedImage(model, request, options);
=======
>>>>>>> 899836acd5f0
		default:
			throw new AIError.ValidationError(`Image generation does not support model API ${model.api}`);
	}
}
