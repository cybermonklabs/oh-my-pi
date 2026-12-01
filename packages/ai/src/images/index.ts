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
import { assertProviderEnabled } from "../registry/oauth";
import { isFactoryDroidModel } from "../providers/factory-droid";
import { isRedirectedOpenAIModel, withOpenAIVendorBaseUrl } from "../providers/openai-vendor-model";
import { generateFactoryDroidImage } from "./factory-droid";
import { generateAntigravityImage } from "./google-antigravity";
import { generateGoogleImage } from "./google-generative-ai";
import { generateOpenAIImage } from "./openai-images";
import { generateHostedImage } from "./openai-hosted";
import { generateOpenRouterImage } from "./openrouter-images";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

export * from "./factory-droid";
export * from "./google-antigravity";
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
 * Generate (or edit, when `request.inputImages` is set) images through the transport selected by the
 * model's `api`. The prompt is model-written text, so the request passes the process's model-call guard.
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
 * The fetch the image client that {@link generateImage} picks for `model` sends with when its caller passes
 * none. The hosted Responses client trusts `NODE_EXTRA_CA_CERTS` only when `OPENAI_BASE_URL` sends its
 * carrier's request away from OpenAI's own address; every other client uses Bun's own `fetch`. A caller that
 * must wrap the fetch it passes (the image tool's `/pause` hold) starts from this one, with the carrier it
 * passes, so the client sends the request it sends with no fetch.
 */
export function defaultImageFetch(model: Model<Api>, carrier?: Model<Api>): FetchImpl {
	if (!sendsToHostedImage(model)) return fetch;
	const redirected = carrier !== undefined && isRedirectedOpenAIModel(withOpenAIVendorBaseUrl(carrier));
	return vendorRequestFetch(undefined, redirected);
}

/** Whether {@link dispatchImage} sends `model` to {@link generateHostedImage}: Factory Droid claims its models first. */
function sendsToHostedImage(model: Model<Api>): boolean {
	return !isFactoryDroidModel(model) && (model.api === "openai-responses" || model.api === "openai-codex-responses");
}

function dispatchImage(
	model: Model<Api>,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	if (isFactoryDroidModel(model)) return generateFactoryDroidImage(model, request, options);
	if (sendsToHostedImage(model)) return generateHostedImage(model, request, options);
	switch (model.api) {
		case "openai-images":
			return generateOpenAIImage(model, request, options);
		case "openrouter-images":
			return generateOpenRouterImage(model, request, options);
		case "google-generative-ai":
			return generateGoogleImage(model, request, options);
		case "google-gemini-cli":
			return generateAntigravityImage(model, request, options);
		default:
			throw new AIError.ValidationError(`Image generation does not support model API ${model.api}`);
	}
}
