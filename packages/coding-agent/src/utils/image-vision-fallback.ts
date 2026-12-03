/**
 * Vision fallback for text-only models. When a user attaches an image to a model
 * that cannot accept image input, this:
 *  1. saves each image under the session `local://` root (for later analysis), and
 *  2. asks a vision-capable model to describe it and injects that description as
 *     a text block in place of the image:
 *
 *     <image path="local://image-<hash>.png">
 *     <description>
 *     </image>
 *
 * Without this the provider layer drops the image entirely (NON_VISION_IMAGE_PLACEHOLDER).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	agentPauseGate,
	type AgentTelemetry,
	type AgentTelemetryConfig,
	instrumentedCompleteSimple,
	resolveTelemetry,
} from "@oh-my-pi/pi-agent-core";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Api, completeSimple, ImageContent, Model, TextContent } from "@oh-my-pi/pi-ai";
import { getEffectiveTokenCost, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { isEexist, logger, prompt, toError } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import type { ModelRegistry } from "../config/model-registry";
import { expandRoleAlias, getModelMatchPreferences, resolveModelFromString } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { type LocalProtocolOptions, resolveLocalRoot } from "../internal-urls";
import { cfgImagesBlockImages } from "../modes/settings";
import type { CostGateApi } from "../session/cost-gate";
import { cfgImagesDescribeForTextModels } from "../session/settings";
import describeUserPrompt from "../prompts/tools/image-attachment-describe.md" with { type: "text" };
import describeSystemPrompt from "../prompts/tools/image-attachment-describe-system.md" with { type: "text" };

/** Telemetry tag for the oneshot vision-description calls. */
const ONESHOT_KIND = "image_attachment_describe";

const NO_VISION_MODEL_NOTE =
	"[No vision-capable model is configured, so this image could not be described automatically. " +
	"The image was saved; configure a vision model role (modelRoles.vision) and read the saved image with ?q=<question> to analyze it.]";

const DESCRIPTION_UNAVAILABLE_NOTE =
	"[Image description unavailable: the vision model returned no usable text. The image was saved for further analysis.]";

/** Registry surface needed to resolve a vision model and authorize requests. */
export type VisionFallbackRegistry = Pick<ModelRegistry, "getAvailable" | "getApiKey" | "resolver">;

/** Whether user images sent to `model` should be replaced by a vision-model description. */
export function shouldDescribeImagesForTextModel(
	model: Model<Api> | undefined,
	settings: Settings,
): model is Model<Api> {
	return (
		!!model &&
		!sendsImageInputOnWire(model) &&
		!cfgImagesBlockImages.get(settings) &&
		cfgImagesDescribeForTextModels.get(settings)
	);
}

export interface DescribeAttachedImagesDeps {
	/** Active (text-only) model the prompt is destined for. */
	activeModel: Model<Api>;
	modelRegistry: VisionFallbackRegistry;
	settings: Settings;
	/** Inputs for resolving the session-scoped `local://` root. */
	localProtocolOptions: LocalProtocolOptions;
	/** Keep the images in memory until the input is accepted for recording or delivery. */
	deferSave?: (publish: () => void) => void;
	/** `provider/id` of the active model; a last-resort vision-model candidate (filtered to image-capable). */
	activeModelString?: string;
	telemetryConfig?: AgentTelemetryConfig;
	sessionId?: string;
	/** Test seam: overrides the underlying completeSimple call. */
	completeImpl?: typeof completeSimple;
	/** The session tree's cost gate: at the cap images are not described, and each description's cost is added. */
	costGate?: CostGateApi;
}

/** Map an image MIME type to a file extension for the saved artifact. */
function extensionForMime(mimeType: string): string {
	const subtype = mimeType.split("/")[1]?.toLowerCase() ?? "";
	switch (subtype) {
		case "jpeg":
		case "jpg":
			return "jpg";
		case "png":
			return "png";
		case "gif":
			return "gif";
		case "webp":
			return "webp";
		default: {
			const sanitized = subtype.replace(/[^a-z0-9]/g, "");
			return sanitized || "png";
		}
	}
}

/** Content-addressed file name so re-pasting the same image reuses one artifact. */
function imageFileName(image: ImageContent): string {
	const hash = Bun.hash(image.data).toString(16);
	return `image-${hash}.${extensionForMime(image.mimeType)}`;
}

/** Publish without yielding to withdrawal or replacing an existing file. */
function publishImages(localRoot: string, images: ReadonlyMap<string, string>): void {
	fs.mkdirSync(localRoot, { recursive: true });
	for (const [fileName, data] of images) {
		try {
			fs.writeFileSync(path.join(localRoot, fileName), data, { encoding: "base64", flag: "wx" });
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
	}
}

function formatImageBlock(localUrl: string, description: string): string {
	return `<image path="${localUrl}">\n${description}\n</image>`;
}

/**
 * Resolve a vision-capable model, honoring explicit roles and the active model
 * before choosing the least expensive priced vision model as a last resort.
 */
function resolveVisionModel(deps: DescribeAttachedImagesDeps): Model<Api> | undefined {
	const available = deps.modelRegistry.getAvailable();
	if (available.length === 0) return undefined;
	const preferences = getModelMatchPreferences(deps.settings);
	const resolvePattern = (pattern: string | undefined): Model<Api> | undefined => {
		if (!pattern) return undefined;
		const expanded = expandRoleAlias(pattern, deps.settings);
		const model = resolveModelFromString(expanded, available, preferences);
		return model && sendsImageInputOnWire(model) ? model : undefined;
	};
	const preferred = resolvePattern("@vision") ?? resolvePattern("@default") ?? resolvePattern(deps.activeModelString);
	if (preferred) return preferred;

	let cheapest: Model<Api> | undefined;
	let cheapestPrice = Number.POSITIVE_INFINITY;
	let firstImageModel: Model<Api> | undefined;
	for (const model of available) {
		if (!sendsImageInputOnWire(model)) continue;
		firstImageModel ??= model;
		// Rows without a rate card rank last; a declared free row prices at 0.
		if (getModelPricingStatus(model) === "unknown") continue;
		const cost = getEffectiveTokenCost(model.cost);
		const price = cost.input + cost.output;
		if (price < cheapestPrice) {
			cheapest = model;
			cheapestPrice = price;
		}
	}
	return cheapest ?? firstImageModel;
}

/** Run one vision-description round-trip; returns trimmed text or `null` on any failure. */
async function describeImage(
	image: ImageContent,
	visionModel: Model<Api>,
	deps: DescribeAttachedImagesDeps,
	telemetry: AgentTelemetry | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	try {
		// The caller holds before this helper, but reaching here crosses the
		// api-key resolution and the image's save — awaits long enough for a
		// `/pause` to land (an OAuth refresh, a slow disk). This call is paid,
		// so it holds at the gate itself rather than following an older test.
		if (agentPauseGate.paused) await agentPauseGate.waitUntilResumed(signal);
		signal?.throwIfAborted();
		if (deps.costGate?.check()) return null;
		const response = await instrumentedCompleteSimple(
			visionModel,
			{
				systemPrompt: [prompt.render(describeSystemPrompt)],
				messages: [
					{
						role: "user",
						content: [
							{ type: "image", data: image.data, mimeType: image.mimeType },
							{ type: "text", text: prompt.render(describeUserPrompt) },
						],
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: deps.modelRegistry.resolver(visionModel, deps.sessionId),
				signal,
				// Every request the completion layer puts on the wire holds here,
				// immediately before the transport: this one, a thinking-loop
				// re-sample, and each attempt with a rotated credential.
				beforeDispatch: agentPauseGate.dispatchHold(signal),
			},
			{ telemetry, oneshotKind: ONESHOT_KIND, completeImpl: deps.completeImpl },
		);
		deps.costGate?.record(response.usage.cost.total);
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			logger.warn("image attachment description did not complete", {
				stopReason: response.stopReason,
				model: `${visionModel.provider}/${visionModel.id}`,
			});
			return null;
		}
		const text = extractTextContent(response).trim();
		return text.length > 0 ? text : null;
	} catch (err) {
		logger.warn("image attachment description failed", {
			error: toError(err).message,
			model: `${visionModel.provider}/${visionModel.id}`,
		});
		return null;
	}
}

/**
 * Save each attached image under `local://` and replace it with a descriptive
 * text block, or leave publication to the caller when it supplies {@link DescribeAttachedImagesDeps.deferSave}.
 * Returns no blocks if canceled before preparing the images. Otherwise a failed
 * description falls back to a note with the image path.
 */
export async function describeAttachedImagesForTextModel(
	images: readonly ImageContent[],
	deps: DescribeAttachedImagesDeps,
	signal?: AbortSignal,
): Promise<TextContent[]> {
	const localRoot = resolveLocalRoot(deps.localProtocolOptions);
	const visionModel = resolveVisionModel(deps);
	const apiKey = visionModel ? await deps.modelRegistry.getApiKey(visionModel, deps.sessionId) : undefined;
	if (signal?.aborted) return [];
	const canDescribe = Boolean(visionModel && apiKey);
	const telemetry = resolveTelemetry(deps.telemetryConfig, deps.sessionId);

	const pending = deps.deferSave ? new Map<string, string>() : undefined;
	const blocks = await Promise.all(
		images.map(async (image): Promise<TextContent> => {
			const fileName = imageFileName(image);
			if (pending) pending.set(fileName, image.data);
			else await Bun.write(path.join(localRoot, fileName), Buffer.from(image.data, "base64"));
			let description: string;
			if (canDescribe && visionModel) {
				description =
					(await describeImage(image, visionModel, deps, telemetry, signal)) ?? DESCRIPTION_UNAVAILABLE_NOTE;
			} else {
				description = NO_VISION_MODEL_NOTE;
			}
			return { type: "text", text: formatImageBlock(`local://${fileName}`, description) };
		}),
	);
	if (pending?.size) deps.deferSave?.(() => publishImages(localRoot, pending));
	return blocks;
}
