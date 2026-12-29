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
import { isEexist, isEnoent, logger, prompt, toError } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import type { ModelRegistry } from "../config/model-registry";
import { expandRoleAlias, getModelMatchPreferences, resolveModelFromString } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { type LocalProtocolOptions, resolveLocalRoot } from "../internal-urls";
import { cfgImagesBlockImages } from "../modes/settings";
import type { CostGateApi } from "../session/cost-gate";
import { withSendGates } from "../session/provider-send";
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
	/** Transfer ownership of staged files to the caller until input acceptance. */
	deferSave?: (files: StagedImageDescriptionFiles) => void;
	/** Withdrawal or disposal, distinct from canceling just the vision request. */
	discardSignal?: AbortSignal;
	/** `provider/id` of the active model; a last-resort vision-model candidate (filtered to image-capable). */
	activeModelString?: string;
	telemetryConfig?: AgentTelemetryConfig;
	sessionId?: string;
	/**
	 * The completion the description goes out on: the send point's, with the request's ticket bound in
	 * (`ticketedCompleteImpl` in `session/provider-send.ts`).
	 */
	completeImpl: typeof completeSimple;
	/** The session tree's cost gate: at the cap images are not described, and each description's cost is added. */
	costGate?: CostGateApi;
}

export interface PreparedImageDescriptionPublication {
	/** Replacement blocks when screening rejected any destinations. */
	readonly replacements?: TextContent[];
	/** Publish surviving blocks. Return replacements only if another destination failed. */
	publish(rollback: Array<() => void>): TextContent[] | undefined;
}

export interface StagedImageDescriptionFiles {
	/** Screen without publishing. Rejections belong only to this attempt. */
	preparePublication(): PreparedImageDescriptionPublication;
	/** Publish from the full staging set, then discard staging. */
	publish(): TextContent[];
	discard(): void;
}

interface PreparedImageDescription {
	fileName: string;
	block: TextContent;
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

function readImageChunk(fd: number, buffer: Buffer, length: number, position: number): boolean {
	let filled = 0;
	while (filled < length) {
		const read = fs.readSync(fd, buffer, filled, length - filled, position + filled);
		if (read === 0) return false;
		filled += read;
	}
	return true;
}

function sameImageBytes(source: number, target: number, size: number): boolean {
	if (size === 0) return true;
	const chunkSize = Math.min(size, 64 * 1024);
	const staged = Buffer.allocUnsafe(chunkSize);
	const published = Buffer.allocUnsafe(chunkSize);
	for (let position = 0; position < size; position += chunkSize) {
		const length = Math.min(chunkSize, size - position);
		if (
			!readImageChunk(source, staged, length, position) ||
			!readImageChunk(target, published, length, position) ||
			staged.compare(published, 0, length, 0, length) !== 0
		) {
			return false;
		}
	}
	return true;
}

function isUnchangedImage(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
	return (
		after.isFile() &&
		after.dev === before.dev &&
		after.ino === before.ino &&
		after.size === before.size &&
		after.mtimeNs === before.mtimeNs &&
		after.ctimeNs === before.ctimeNs
	);
}

/** An existing name is reusable only if it still names the same complete bytes. */
function matchesPublishedImage(staged: string, target: string): boolean {
	if (!fs.lstatSync(target).isFile()) return false;
	const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
	const fd = fs.openSync(target, readFlags);
	try {
		const before = fs.fstatSync(fd, { bigint: true });
		if (!before.isFile()) return false;
		const source = fs.openSync(staged, readFlags);
		try {
			const stagedBefore = fs.fstatSync(source, { bigint: true });
			if (!stagedBefore.isFile() || before.size !== stagedBefore.size) return false;
			const size = Number(stagedBefore.size);
			return (
				Number.isSafeInteger(size) &&
				sameImageBytes(source, fd, size) &&
				isUnchangedImage(stagedBefore, fs.fstatSync(source, { bigint: true })) &&
				isUnchangedImage(before, fs.lstatSync(target, { bigint: true }))
			);
		} finally {
			fs.closeSync(source);
		}
	} finally {
		fs.closeSync(fd);
	}
}

/** Publish complete bytes without yielding to withdrawal or replacing an existing path. */
function publishImage(staging: string, localRoot: string, fileName: string, rollback?: Array<() => void>): boolean {
	const staged = path.join(staging, fileName);
	const target = path.join(localRoot, fileName);
	try {
		fs.mkdirSync(localRoot, { recursive: true });
		try {
			fs.linkSync(staged, target);
			rollback?.push(() => unlinkPublishedImage(staged, target));
		} catch (error) {
			if (!isEexist(error) || !matchesPublishedImage(staged, target)) throw error;
		}
		return true;
	} catch (error) {
		logger.warn("failed to publish image attachment file", { fileName, error: toError(error).message });
		return false;
	}
}

function canPublishImage(staged: string, target: string): boolean {
	try {
		return matchesPublishedImage(staged, target);
	} catch (error) {
		return isEnoent(error);
	}
}

function unlinkPublishedImage(staged: string, target: string): void {
	try {
		const source = fs.statSync(staged, { bigint: true });
		const destination = fs.lstatSync(target, { bigint: true });
		if (source.dev === destination.dev && source.ino === destination.ino) fs.unlinkSync(target);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

async function writeStagedImage(
	staged: string,
	image: ImageContent,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	try {
		await fs.promises.writeFile(staged, image.data, { encoding: "base64", flag: "wx", mode: 0o600, signal });
		return true;
	} catch (error) {
		try {
			await fs.promises.unlink(staged);
		} catch (cleanupError) {
			if (!isEnoent(cleanupError)) {
				logger.warn("failed to remove a partially staged image attachment", {
					error: toError(cleanupError).message,
				});
			}
		}
		if (!signal?.aborted) logger.warn("failed to stage an image attachment file", { error: toError(error).message });
		return false;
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
		// The send point puts the request under the session tree's gates: a cost gate at its cap refuses it (the
		// description is then skipped), and the request's cost is added to the gate.
		const response = await withSendGates({ costGate: () => deps.costGate, settings: () => undefined }, () =>
			instrumentedCompleteSimple(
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
			),
		);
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
 * Stage attachments outside local://. A failed save or publication produces no
 * block; a failed description of a saved file still produces a note with its path.
 */
export async function describeAttachedImagesForTextModel(
	images: readonly ImageContent[],
	deps: DescribeAttachedImagesDeps,
	signal?: AbortSignal,
): Promise<TextContent[]> {
	if (images.length === 0) return [];
	const localOptions = deps.localProtocolOptions;
	const localRoot = resolveLocalRoot(localOptions);
	const sessionId = localOptions.getSessionId?.();
	const artifactsDir = localOptions.getArtifactsDir?.();
	const visionModel = resolveVisionModel(deps);
	const apiKey = visionModel ? await deps.modelRegistry.getApiKey(visionModel, deps.sessionId) : undefined;
	const discardSignal = deps.discardSignal;
	if (signal?.aborted || discardSignal?.aborted) return [];
	const telemetry = resolveTelemetry(deps.telemetryConfig, deps.sessionId);

	const localParent = path.dirname(localRoot);
	// A session move relocates its artifact directory. Leave the private staging beside it.
	const parent = artifactsDir && path.resolve(artifactsDir) === localParent ? path.dirname(localParent) : localParent;
	let staging: string;
	try {
		await fs.promises.mkdir(parent, { recursive: true });
		// A private directory keeps incomplete files off local://.
		staging = await fs.promises.mkdtemp(path.join(parent, ".image-"));
	} catch (error) {
		logger.warn("failed to stage image attachments", { error: toError(error).message });
		return [];
	}
	let discarded = false;
	const discard = () => {
		if (discarded) return;
		discarded = true;
		discardSignal?.removeEventListener("abort", discard);
		try {
			fs.rmSync(staging, { recursive: true, force: true });
		} catch (error) {
			logger.warn("failed to remove staged image attachments", { error: toError(error).message });
		}
	};
	let transferred = false;
	try {
		if (discardSignal?.aborted) return [];
		const writes = new Map<string, { data: string; saved: Promise<boolean> }>();
		const pending = await Promise.all(
			images.map(async image => {
				const fileName = imageFileName(image);
				let write = writes.get(fileName);
				if (!write) {
					write = {
						data: image.data,
						saved: writeStagedImage(path.join(staging, fileName), image, discardSignal),
					};
					writes.set(fileName, write);
				}
				return write.data === image.data && (await write.saved) ? { image, fileName } : undefined;
			}),
		);
		if (discardSignal?.aborted) return [];
		const published = new Map<string, boolean>();
		const publish = (fileName: string): boolean => {
			let saved = published.get(fileName);
			if (saved === undefined) {
				saved =
					localOptions.getSessionId?.() === sessionId &&
					publishImage(staging, resolveLocalRoot(localOptions), fileName);
				published.set(fileName, saved);
			}
			return saved;
		};
		if (deps.deferSave) {
			// No writes are in flight. Withdrawal can remove staging even while a vision call unwinds.
			discardSignal?.addEventListener("abort", discard, { once: true });
		} else {
			for (const item of pending) if (item) publish(item.fileName);
			discard();
		}
		const descriptions = await Promise.all(
			pending.map(async (item): Promise<PreparedImageDescription | undefined> => {
				if (!item || (!deps.deferSave && !published.get(item.fileName))) return undefined;
				const description =
					visionModel && apiKey
						? ((await describeImage(item.image, visionModel, deps, telemetry, signal)) ??
							DESCRIPTION_UNAVAILABLE_NOTE)
						: NO_VISION_MODEL_NOTE;
				return {
					fileName: item.fileName,
					block: { type: "text", text: formatImageBlock(`local://${item.fileName}`, description) },
				};
			}),
		);
		if (discardSignal?.aborted) return [];
		const prepared: readonly PreparedImageDescription[] = descriptions.filter(item => item !== undefined);
		if (deps.deferSave && prepared.length > 0) {
			const retain = (
				candidates: readonly PreparedImageDescription[],
				check: (localRoot: string, fileName: string) => boolean,
			): readonly PreparedImageDescription[] => {
				if (candidates.length === 0) return candidates;
				if (discarded || localOptions.getSessionId?.() !== sessionId) return [];
				const localRoot = resolveLocalRoot(localOptions);
				const checked = new Map<string, boolean>();
				let kept: PreparedImageDescription[] | undefined;
				for (let i = 0; i < candidates.length; i++) {
					const candidate = candidates[i]!;
					let passed = checked.get(candidate.fileName);
					if (passed === undefined) {
						passed = check(localRoot, candidate.fileName);
						checked.set(candidate.fileName, passed);
					}
					if (passed) kept?.push(candidate);
					else kept ??= candidates.slice(0, i);
				}
				return kept ?? candidates;
			};
			deps.deferSave({
				preparePublication: () => {
					let remaining = retain(prepared, (localRoot, fileName) =>
						canPublishImage(path.join(staging, fileName), path.join(localRoot, fileName)),
					);
					return {
						replacements: remaining === prepared ? undefined : remaining.map(item => item.block),
						publish: rollback => {
							const next = retain(remaining, (localRoot, fileName) =>
								publishImage(staging, localRoot, fileName, rollback),
							);
							if (next === remaining) return undefined;
							remaining = next;
							return next.map(item => item.block);
						},
					};
				},
				publish: () => {
					try {
						return retain(prepared, (localRoot, fileName) => publishImage(staging, localRoot, fileName)).map(
							item => item.block,
						);
					} finally {
						discard();
					}
				},
				discard,
			});
			transferred = true;
		}
		return prepared.map(item => item.block);
	} finally {
		if (!transferred) discard();
	}
}
