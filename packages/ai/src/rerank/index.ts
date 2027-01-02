import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { redactAuthBrokerFileBearersInObject } from "../providers/transform-messages";
import { rerankOpenRouter, type RerankOptions } from "./openrouter-rerank";
import type { RerankRequest, RerankResult } from "./types";

export * from "./openrouter-rerank";
export * from "./types";

/**
 * Dispatch reranking through the transport selected by the catalog model. Conversation text can quote the
 * auth-broker credential file; its bearer is masked before the request leaves.
 */
export function rerank(model: Model<Api>, request: RerankRequest, options: RerankOptions): Promise<RerankResult> {
	request = redactAuthBrokerFileBearersInObject(request);
	if (model.api === "openrouter-rerank") return rerankOpenRouter(model, request, options);
	throw new AIError.ConfigurationError(`Unsupported rerank API: ${model.api}`);
}
