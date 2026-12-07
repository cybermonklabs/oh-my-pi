import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveOpenAIVendorBaseUrl } from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import type { Api, Model } from "../types";

/** The rebuilt model per source model, with the address it was rebuilt for. */
const vendorModels = new WeakMap<Model<Api>, { baseUrl: string; model: Model<Api> }>();

/**
 * The model a request for `model` uses. An `openai` model at OpenAI's own
 * address is rebuilt at `OPENAI_BASE_URL` when that variable is set, as a
 * provider file naming that URL builds it, so every flag derived from the
 * address (official endpoint, stateful chaining, prompt-cache retention,
 * computer use, strict tools) is the one that address gets. Every other model,
 * and a model already at the resolved address, comes back as it is.
 */
export function withOpenAIVendorBaseUrl<TApi extends Api>(model: Model<TApi>): Model<TApi> {
	const baseUrl = resolveOpenAIVendorBaseUrl(model.provider, model.baseUrl);
	if (baseUrl === model.baseUrl) return model;
	const cached = vendorModels.get(model);
	if (cached?.baseUrl === baseUrl) return cached.model as Model<TApi>;
	const rebuilt = buildModel({ ...toModelSpec(model), baseUrl });
	vendorModels.set(model, { baseUrl, model: rebuilt });
	return rebuilt;
}
