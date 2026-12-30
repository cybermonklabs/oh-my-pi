/**
 * Vision fallback for text-only models. When a request to a model that cannot
 * accept image input carries an input image, this:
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
<<<<<<< HEAD
import { AsyncLocalStorage } from "node:async_hooks";
||||||| 571236a1085b
=======
import * as fs from "node:fs";
>>>>>>> 899836acd5f0
import * as path from "node:path";
import {
	type AgentMessage,
	type InputMessageReplacements,
	type PreparedInputSettlement,
	agentPauseGate,
	type AgentTelemetry,
	type AgentTelemetryConfig,
	instrumentedCompleteSimple,
	resolveTelemetry,
} from "@oh-my-pi/pi-agent-core";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Api, Context, completeSimple, ImageContent, Message, Model, TextContent } from "@oh-my-pi/pi-ai";
import { isBlobRef, parseBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { getEffectiveTokenCost, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { isEexist, isEnoent, logger, prompt, toError, untilAborted } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { extractTextContent } from "../commit/utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	expandRoleAlias,
	formatModelString,
	getModelMatchPreferences,
	resolveModelFromString,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { type LocalProtocolOptions, resolveLocalRoot } from "../internal-urls";
import { cfgImagesBlockImages } from "../modes/settings";
import { cachedBlobDisplayPath } from "../session/blob-store";
import type { CostGateApi } from "../session/cost-gate";
import { journalCompletion, type ModelUsageLedger } from "../session/model-usage-journal";
import { cfgImagesDescribeForTextModels } from "../session/settings";
import describeUserPrompt from "../prompts/tools/image-attachment-describe.md" with { type: "text" };
import describeSystemPrompt from "../prompts/tools/image-attachment-describe-system.md" with { type: "text" };
import offlineNoVisionTemplate from "../prompts/tools/image-attachment-offline.md" with { type: "text" };

/** Telemetry tag for the oneshot vision-description calls. */
const ONESHOT_KIND = "image_attachment_describe";

const NO_VISION_MODEL_NOTE =
	"[No vision-capable model is configured, so this image could not be described automatically. " +
	"The image was saved; configure a vision model role (modelRoles.vision) and read the saved image with ?q=<question> to analyze it.]";

const DESCRIPTION_UNAVAILABLE_NOTE =
	"[Image description unavailable: the vision model returned no usable text. The image was saved for further analysis.]";

/** Registry surface needed to resolve a vision model and authorize requests. */
export type VisionFallbackRegistry = Pick<
	ModelRegistry,
	"getAvailable" | "getAvailableForProviders" | "getApiKey" | "resolver"
>;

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
	/** Test seam: overrides the underlying completeSimple call. */
	completeImpl?: typeof completeSimple;
	/** The session tree's cost gate: at the cap images are not described, and each description's cost is added. */
	costGate?: CostGateApi;
	/** The session the images were attached to; each description request is journaled there as `image-describe`. */
	usageLedger?: Partial<ModelUsageLedger>;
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

interface StagedImageFile extends StagedImageDescriptionFiles {
	readonly block: TextContent;
	publishImage(): boolean;
	saveDescription(description: string): Promise<void>;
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

const imageDescriptionKeys = new WeakMap<ImageContent, { data: string; mimeType: string; key: string | undefined }>();

/** Inline and retained owners must share a claim before asynchronous preparation starts. */
function imageDescriptionKey(image: ImageContent): string | undefined {
	const cached = imageDescriptionKeys.get(image);
	if (cached?.data === image.data && cached.mimeType === image.mimeType) return cached.key;
	const hash = isBlobRef(image.data)
		? parseBlobRef(image.data)
		: new Bun.SHA256().update(Buffer.from(image.data, "base64")).digest("hex");
	const key = hash ? `${hash}.${extensionForMime(image.mimeType)}` : undefined;
	imageDescriptionKeys.set(image, { data: image.data, mimeType: image.mimeType, key });
	return key;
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
 * Offline mode (`models.offline`) keeps every candidate on the active model's provider.
 */
function resolveVisionModel(deps: DescribeAttachedImagesDeps): Model<Api> | undefined {
	const available = cfgOffline.get(deps.settings)
		? deps.modelRegistry.getAvailableForProviders(new Set([deps.activeModel.provider]))
		: deps.modelRegistry.getAvailable();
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
	// Usage only: the request carries a fixed instruction and the image, and the description lands in the request
	// that needed it.
	const journal = journalCompletion(deps.usageLedger, { purpose: "image-describe", usageOnly: true });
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
		journal?.(response);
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
 * One image's `<image path>` block and how it came about: `described` (final), `unrequested` (a note made
 * without a vision request: no vision model, or the cost cap; worth redoing once a request is possible), or
 * `failed` (the vision request gave nothing usable; worth redoing later).
 */
interface ImageDescription {
	text: string;
	outcome: "described" | "unrequested" | "failed";
	files?: StagedImageFile;
}

/** Stage complete bytes privately; each publication attempt filters its own view. */
async function stageImageFile(
	image: ImageContent,
	deps: DescribeAttachedImagesDeps,
	sessionId: string | null | undefined,
	discardSignal: AbortSignal | undefined,
): Promise<StagedImageFile> {
	discardSignal?.throwIfAborted();
	const options = deps.localProtocolOptions;
	const localRoot = resolveLocalRoot(options);
	const localParent = path.dirname(localRoot);
	const artifacts = options.getArtifactsDir?.();
	const parent = artifacts && path.resolve(artifacts) === localParent ? path.dirname(localParent) : localParent;
	await fs.promises.mkdir(parent, { recursive: true });
	const staging = await fs.promises.mkdtemp(path.join(parent, ".image-"));
	const fileName = imageFileName(image);
	const block: TextContent = { type: "text", text: "" };
	const names = [fileName];
	let discarded = false;
	const discard = () => {
		if (discarded) return;
		discarded = true;
		discardSignal?.removeEventListener("abort", discard);
		// Staging is private, so a leftover directory is harmless; a throw here would drop a published image's block.
		try {
			fs.rmSync(staging, { recursive: true, force: true });
		} catch (error) {
			logger.warn("failed to remove staged image attachments", { error: toError(error).message });
		}
	};
	try {
		if (!(await writeStagedImage(path.join(staging, fileName), image, discardSignal))) {
			throw new Error("Image attachment could not be staged");
		}
		discardSignal?.throwIfAborted();
		discardSignal?.addEventListener("abort", discard, { once: true });
	} catch (error) {
		discard();
		throw error;
	}
	const current = () => !discarded && options.getSessionId?.() === sessionId;
	const canPublish = () =>
		current() &&
		names.every(name => canPublishImage(path.join(staging, name), path.join(resolveLocalRoot(options), name)));
	const publish = (rollback?: Array<() => void>) =>
		current() && names.every(name => publishImage(staging, resolveLocalRoot(options), name, rollback));
	return {
		block,
		publishImage: () => current() && publishImage(staging, resolveLocalRoot(options), fileName),
		saveDescription: async description => {
			discardSignal?.throwIfAborted();
			const name = `${fileName}.description.md`;
			await fs.promises.writeFile(path.join(staging, name), description, {
				flag: "wx",
				mode: 0o600,
				signal: discardSignal,
			});
			if (!names.includes(name)) names.push(name);
		},
		preparePublication: () => {
			// `remaining` belongs to this attempt, never to the owner's complete staging set.
			let remaining = canPublish();
			return {
				replacements: remaining ? undefined : [],
				publish: rollback => {
					if (!remaining) return undefined;
					if (publish(rollback)) return undefined;
					remaining = false;
					return [];
				},
			};
		},
		publish: () => {
			try {
				return publish() ? [block] : [];
			} finally {
				discard();
			}
		},
		discard,
	};
}

/** Preserve every image in the owner set when one corrected attempt is abandoned. */
function combineImageFiles(files: readonly StagedImageFile[]): StagedImageDescriptionFiles {
	return {
		preparePublication: () => {
			const attempts = files.map(file => ({ file, publication: file.preparePublication(), content: [file.block] }));
			let changed = false;
			for (const attempt of attempts) {
				const replacement = attempt.publication.replacements;
				if (!replacement) continue;
				attempt.content = replacement;
				changed = true;
			}
			return {
				replacements: changed ? attempts.flatMap(attempt => attempt.content) : undefined,
				publish: rollback => {
					let changed = false;
					for (const attempt of attempts) {
						const replacement = attempt.publication.publish(rollback);
						if (!replacement) continue;
						attempt.content = replacement;
						changed = true;
					}
					return changed ? attempts.flatMap(attempt => attempt.content) : undefined;
				},
			};
		},
		publish: () => files.flatMap(file => file.publish()),
		discard: () => {
			for (const file of files) file.discard();
		},
	};
}

/** Describes images for one text-only model: resolves the vision model once, then each image on demand. */
interface ImageDescriber {
	/** Whether a vision request can be made now. */
	canRequest(): boolean;
	describe(image: ImageContent, signal?: AbortSignal, discardSignal?: AbortSignal): Promise<ImageDescription>;
}

async function createImageDescriber(
	deps: DescribeAttachedImagesDeps,
	deferSave = deps.deferSave !== undefined,
): Promise<ImageDescriber> {
	const localRoot = resolveLocalRoot(deps.localProtocolOptions);
	// Read before the credential lookup: a session that takes over during it must not receive these images.
	const sessionId = deps.localProtocolOptions.getSessionId?.();
	const visionModel = resolveVisionModel(deps);
	const apiKey = visionModel ? await deps.modelRegistry.getApiKey(visionModel, deps.sessionId) : undefined;
	const telemetry = resolveTelemetry(deps.telemetryConfig, deps.sessionId);
	const canRequest = () => Boolean(visionModel && apiKey) && !deps.costGate?.check();
	// Equal images save one description under one name, so they share the request that gives it.
	const requests = new Map<string, Promise<string | null>>();
	const describe = async (
		image: ImageContent,
		signal?: AbortSignal,
		discardSignal = deps.discardSignal,
	): Promise<ImageDescription> => {
		signal?.throwIfAborted();
		discardSignal?.throwIfAborted();
		if (isBlobRef(image.data)) {
			const cached = cachedBlobDisplayPath(image.data, undefined);
			if (!cached) throw new Error("Image attachment has no cached bytes");
			const bytes = await fs.promises.readFile(cached, { signal: signal ?? discardSignal });
			signal?.throwIfAborted();
			discardSignal?.throwIfAborted();
			if (new Bun.SHA256().update(bytes).digest("hex") !== parseBlobRef(image.data)) {
				throw new Error("Image attachment cached bytes do not match its reference");
			}
			image = { ...image, data: bytes.toString("base64") };
		}
		const files = await stageImageFile(image, deps, sessionId, discardSignal);
		let transferred = false;
		try {
			if (!deferSave && !files.publishImage()) throw new Error("Image attachment could not be published");
			const localUrl = `local://${imageFileName(image)}`;
			const saved = path.join(localRoot, `${imageFileName(image)}.description.md`);
			let description: string | undefined;
			let outcome: ImageDescription["outcome"] = "described";
			try {
				description = (await Bun.file(saved).text()).trim() || undefined;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			if (!description) {
				if (!visionModel || !apiKey) {
					outcome = "unrequested";
					description =
						!visionModel && cfgOffline.get(deps.settings)
							? prompt.render(offlineNoVisionTemplate, { provider: deps.activeModel.provider }).trim()
							: NO_VISION_MODEL_NOTE;
				} else if (deps.costGate?.check()) {
					outcome = "unrequested";
					description = DESCRIPTION_UNAVAILABLE_NOTE;
				} else {
					const fileName = imageFileName(image);
					let request = requests.get(fileName);
					if (!request) {
						request = describeImage(image, visionModel, deps, telemetry, signal);
						requests.set(fileName, request);
					}
					description = (await request) ?? undefined;
					if (!description) {
						outcome = "failed";
						description = DESCRIPTION_UNAVAILABLE_NOTE;
					}
				}
			}
			discardSignal?.throwIfAborted();
			files.block.text = formatImageBlock(localUrl, description);
			if (outcome === "described") await files.saveDescription(description);
			if (deferSave) {
				transferred = true;
				return { text: files.block.text, outcome, files };
			}
			const published = files.publish();
			if (published.length === 0) throw new Error("Image attachment could not be published");
			return { text: files.block.text, outcome };
		} finally {
			if (!transferred) files.discard();
		}
	};
	return { canRequest, describe };
}

/**
 * Stage each attached image privately, then save it under `local://` (at once, or through `deps.deferSave` when
 * the input is accepted) with a text block that describes it and names its saved path. Returns one entry per input
 * image, in order, so a caller can pair each description with its image by position. An image that cannot be
 * staged, or saved into the session this call started in, has `undefined` in its place; a failed description of a
 * saved image still gives a note with its path. Returns an empty array once `signal` or `deps.discardSignal`
 * aborts. Never throws for an individual image.
 */
export async function describeAttachedImagesForTextModel(
	images: readonly ImageContent[],
	deps: DescribeAttachedImagesDeps,
	signal?: AbortSignal,
): Promise<Array<TextContent | undefined>> {
	if (images.length === 0) return [];
	const describer = await createImageDescriber(deps);
	if (signal?.aborted || deps.discardSignal?.aborted) return [];
	const results = await Promise.all(
		images.map(async image => {
			try {
				return await describer.describe(image, signal);
			} catch (error) {
				if (!signal?.aborted && !deps.discardSignal?.aborted)
					logger.warn("Image attachment preparation failed", { error: toError(error).message });
				return undefined;
			}
		}),
	);
	const files = results.flatMap(result => (result?.files ? [result.files] : []));
	if (signal?.aborted || deps.discardSignal?.aborted) {
		for (const file of files) file.discard();
		return [];
	}
	if (files.length > 0) deps.deferSave?.(combineImageFiles(files));
	return results.map(result => (result ? { type: "text" as const, text: result.text } : undefined));
}

/** Bounds each vision request, and how long a request to a text-only model waits for descriptions. */
const IMAGE_DESCRIPTION_TIMEOUT_MS = 20_000;
/** Past a vision request's timeout, how long its caller still waits for the outcome to be recorded. */
const IMAGE_DESCRIPTION_SETTLE_GRACE_MS = 1_000;
/** Vision requests in flight at once: a switch to a text-only model may need one per image in history. */
const IMAGE_DESCRIPTION_CONCURRENCY = 4;
/** How long a failed vision request stands before the next use asks again. */
const FAILED_DESCRIPTION_RETRY_MS = 60_000;
const IMAGE_DESCRIPTION_CACHE_MAX_ENTRIES = 512;

/** The form an image was first sent in for one epoch, and the newest text the model was told. */
interface SentImageForm {
	readonly epoch: number;
	/** The text the image was sent as, or `null` when it went out as the image itself. */
	readonly text: string | null;
	/** The newest text the model has (the sent form, or a later description notice). */
	announced: string | null;
	/** Whether the main conversation sent it; a form only side requests sent is never announced to it. */
	main: boolean;
}

/** What {@link ImageDescriptions} reads per use; the model the images go to is given each time. */
export type ImageDescriptionDeps = Omit<DescribeAttachedImagesDeps, "activeModel" | "activeModelString"> & {
	/** Test seam: overrides {@link IMAGE_DESCRIPTION_TIMEOUT_MS}. */
	timeoutMs?: number;
	/**
	 * `model`'s prefix epoch: moves when that model's cached prefix is re-decided anyway (forced events,
	 * a fold that changed its bytes, a transcript change). Within one value an image keeps the text it was
	 * first sent to that model as (its description or a failure note), so a retry that succeeds later does
	 * not rewrite a message already sent; the next move picks up the newest form.
	 */
	sentFormEpoch?: (model: Model<Api>) => number;
};

/** Prefix of {@link ImageDescriptions}' sent-form keys for `model`: a form is frozen per model, like its head. */
function sentFormPrefix(model: Model<Api>): string {
	return `${model.provider}\0${model.id}\0\0`;
}

/** Roles whose image blocks are the user's input images; summary archive frames excluded. */
const DESCRIBABLE_ROLES: Record<string, true> = { user: true, developer: true, custom: true, hookMessage: true };

/** The content blocks of a message whose images a description stands in for, or undefined. */
function describableContent(message: Message | AgentMessage): (TextContent | ImageContent)[] | undefined {
	if (!DESCRIBABLE_ROLES[message.role] || !("content" in message) || !Array.isArray(message.content)) return;
	if ("historyRewriteAt" in message && message.historyRewriteAt !== undefined) return;
	return message.content as (TextContent | ImageContent)[];
}

function describableImages(messages: readonly (Message | AgentMessage)[]): ImageContent[] {
	const images: ImageContent[] = [];
	for (const message of messages) {
		for (const block of describableContent(message) ?? []) {
			if (block.type === "image" && block.data) images.push(block);
		}
	}
	return images;
}

interface DescriptionEntry {
	/** The `<image path>` block of the latest settled attempt; kept while a retry is in flight. */
	text?: string;
	outcome?: ImageDescription["outcome"];
	/** For a `failed` outcome: when the next use may ask again. */
	retryAt?: number;
	/** The attempt in flight, if any. */
	pending?: Promise<void>;
	files?: StagedImageFile;
	cancel?: AbortController;
	accepted?: boolean;
	excluded?: boolean;
}

/**
 * Vision-model descriptions of input images for models that cannot see them, decided per use from the
 * model the images go to: a text-only model gets each image replaced by its description, a vision model
 * the image itself, so every model switch is followed, history included. Each image is described once per
 * session; a resumed session reads the description from beside the saved image.
 */
export class ImageDescriptions {
	readonly #getDeps: () => ImageDescriptionDeps;
	readonly #entries = new LRUCache<string, DescriptionEntry>({ max: IMAGE_DESCRIPTION_CACHE_MAX_ENTRIES });
<<<<<<< HEAD
	/** The text each image was first sent to a model as in its current {@link ImageDescriptionDeps.sentFormEpoch}, keyed per model. */
	readonly #sentForms = new LRUCache<string, SentImageForm>({
		max: IMAGE_DESCRIPTION_CACHE_MAX_ENTRIES,
	});
	/** Set while a side request's context is built (see {@link sideRequest}). */
	readonly #sideRequest = new AsyncLocalStorage<true>();
||||||| 571236a1085b
=======
	readonly #lifetime = new AbortController();
	readonly #owners = new Map<AgentMessage, Set<string>>();
	readonly #imageOwners = new Map<string, Set<AgentMessage>>();
	readonly #ownedEntries = new Map<string, DescriptionEntry>();
>>>>>>> 899836acd5f0

	constructor(getDeps: () => ImageDescriptionDeps) {
		this.#getDeps = getDeps;
	}

<<<<<<< HEAD
	/**
	 * Runs `build`, a side request's context build (`/btw`), so the images its transform sends count
	 * as sent by that side request only: they share the main conversation's forms and descriptions,
	 * but a description that settles late for an image only a side request sent is never announced
	 * to the main conversation.
	 */
	sideRequest<T>(build: () => Promise<T>): Promise<T> {
		return this.#sideRequest.run(true, build);
||||||| 571236a1085b
=======
	/** End shared work with its owning session, not with any one caller. */
	dispose(): void {
		this.#lifetime.abort(new Error("Session disposed"));
		for (const entry of this.#ownedEntries.values()) entry.files?.discard();
		this.#owners.clear();
		this.#imageOwners.clear();
		this.#ownedEntries.clear();
	}

	/** Bind private artifacts to exact input identities without starting description work. */
	bindInput(message: AgentMessage): void {
		if (this.#owners.has(message)) return;
		const images = describableImages([message]);
		if (images.length === 0) return;
		const root = resolveLocalRoot(this.#getDeps().localProtocolOptions);
		const keys = new Set<string>();
		for (const image of images) {
			const identity = imageDescriptionKey(image);
			if (identity === undefined) continue;
			const key = `${root}\0${identity}`;
			keys.add(key);
			let owners = this.#imageOwners.get(key);
			if (!owners) this.#imageOwners.set(key, (owners = new Set()));
			owners.add(message);
			const entry = this.#ownedEntries.get(key) ?? this.#entries.get(key) ?? {};
			this.#ownedEntries.set(key, entry);
			this.#entries.set(key, entry);
		}
		this.#owners.set(message, keys);
	}

	/** Withdrawal cancels only work with no surviving or previously accepted owner. */
	discardInput(message: AgentMessage): void {
		this.#releaseInput(message, false);
	}

	#releaseInput(message: AgentMessage, accepted: boolean): void {
		const keys = this.#owners.get(message);
		if (!keys) return;
		this.#owners.delete(message);
		for (const key of keys) {
			const entry = this.#ownedEntries.get(key) ?? this.#entries.get(key);
			const owners = this.#imageOwners.get(key);
			owners?.delete(message);
			if (accepted && entry) entry.accepted = true;
			if (owners?.size) continue;
			this.#imageOwners.delete(key);
			this.#ownedEntries.delete(key);
			if (!entry) continue;
			if (entry.accepted) {
				this.#entries.set(key, entry);
			} else {
				entry.cancel?.abort(new DOMException("Queued input withdrawn", "AbortError"));
				entry.files?.discard();
				entry.files = undefined;
				if (this.#entries.get(key) === entry) this.#entries.delete(key);
			}
		}
	}

	/** Record-only acceptance has no provider draft to correct. */
	settleInputs(messages: readonly AgentMessage[]): InputMessageReplacements | undefined {
		for (const message of messages) {
			for (const key of this.#owners.get(message) ?? []) {
				const entry = this.#ownedEntries.get(key);
				if (!entry?.files) continue;
				if (entry.files.publish().length === 0) {
					entry.text = undefined;
					entry.outcome = undefined;
				}
				entry.files = undefined;
			}
			this.#releaseInput(message, true);
		}
		return undefined;
	}

	/** A failed destination corrects this draft, never the original persisted input or the full staging set. */
	prepareInputSettlement(messages: readonly AgentMessage[]): PreparedInputSettlement | undefined {
		const originals = messages.filter(message => this.#owners.has(message));
		if (originals.length === 0) return undefined;
		const attempts = new Map<DescriptionEntry, PreparedImageDescriptionPublication>();
		for (const message of originals) {
			for (const key of this.#owners.get(message)!) {
				const entry = this.#ownedEntries.get(key);
				if (entry?.files && !attempts.has(entry)) attempts.set(entry, entry.files.preparePublication());
			}
		}
		let replacements: Map<AgentMessage, readonly AgentMessage[]> | undefined;
		const correction = () => {
			// Presence requests another provider transform; raw inputs and their independently prepared companions stay intact.
			if (!replacements) replacements = new Map<AgentMessage, readonly AgentMessage[]>();
			return replacements;
		};
		let screened = false;
		for (const [entry, publication] of attempts) {
			if (!publication.replacements) continue;
			entry.excluded = true;
			screened = true;
		}
		const linked: Array<() => void> = [];
		const rollback = () => {
			for (const unlink of linked) unlink();
			linked.length = 0;
		};
		return {
			replacements: screened ? correction() : undefined,
			publish: () => {
				let changed = false;
				for (const [entry, publication] of attempts) {
					// A different owner may have accepted this same artifact since this attempt was screened.
					if (entry.accepted && !entry.files) continue;
					const start = linked.length;
					const replacement = publication.publish(linked);
					for (let index = start; index < linked.length; index++) {
						const unlink = linked[index]!;
						linked[index] = () => {
							if (!entry.accepted) unlink();
						};
					}
					if (!replacement) continue;
					entry.excluded = true;
					changed = true;
				}
				if (!changed) return undefined;
				rollback();
				return correction();
			},
			finish: result => {
				if (result === "rollback") rollback();
				for (const entry of attempts.keys()) {
					if (result === "accept") {
						entry.files?.discard();
						entry.files = undefined;
						if (entry.excluded) {
							entry.text = undefined;
							entry.outcome = undefined;
						}
					}
					entry.excluded = false;
				}
				if (result === "accept") for (const message of originals) this.#releaseInput(message, true);
			},
		};
>>>>>>> 899836acd5f0
	}

	/** Whether images sent to `model` must be replaced by their descriptions. */
	describesFor(model: Model<Api> | undefined): model is Model<Api> {
		return shouldDescribeImagesForTextModel(model, this.#getDeps().settings);
	}

	/** The first of `models` that cannot see images, which a description must therefore be made for. */
	textOnlyModel(...models: (Model<Api> | undefined)[]): Model<Api> | undefined {
		return models.find(model => this.describesFor(model));
	}

	/** Provider-context transform: describes a text-only request's input images. */
	readonly transform = async (context: Context, model: Model<Api>, signal?: AbortSignal): Promise<Context> => {
		if (!this.describesFor(model)) return context;
		const images = describableImages(context.messages);
		if (images.length === 0) return context;
		await this.#prepareImages(images, model, signal);
		return { ...context, messages: context.messages.map(message => this.withDescriptions(message, model)) };
	};

	/**
	 * Describe the input images of `messages` for `model` when it cannot see them, so
	 * {@link withDescriptions} can apply the results synchronously. The vision requests are not tied to
	 * `signal`: an aborted caller leaves them to finish for the next use, unless the session is disposed.
	 */
	async prepare(
		messages: readonly (Message | AgentMessage)[],
		model: Model<Api> | undefined,
		signal?: AbortSignal,
	): Promise<void> {
		if (this.describesFor(model)) await this.#prepareImages(describableImages(messages), model, signal);
	}

	async #prepareImages(images: readonly ImageContent[], model: Model<Api>, signal?: AbortSignal): Promise<void> {
		if (images.length === 0) return;
		this.#lifetime.signal.throwIfAborted();
		const { timeoutMs = IMAGE_DESCRIPTION_TIMEOUT_MS, ...baseDeps } = this.#getDeps();
		const deps: DescribeAttachedImagesDeps = {
			...baseDeps,
			activeModel: model,
			activeModelString: formatModelString(model),
		};
		const localRoot = resolveLocalRoot(deps.localProtocolOptions);
		const waits: Promise<void>[] = [];
		const due: { key: string; image: ImageContent; entry: DescriptionEntry }[] = [];
		const now = Date.now();
		for (const image of images) {
			const identity = imageDescriptionKey(image);
			if (identity === undefined) continue;
			const key = `${localRoot}\0${identity}`;
			let entry = this.#ownedEntries.get(key) ?? this.#entries.get(key);
			if (entry && !this.#imageOwners.has(key)) entry.accepted = true;
			if (entry?.pending) {
				waits.push(entry.pending);
				continue;
			}
			if (entry?.outcome === "described") continue;
			if (entry?.outcome === "failed" && now < (entry.retryAt ?? 0)) continue;
			if (due.some(item => item.key === key)) continue;
			if (!entry) {
				entry = { accepted: !this.#imageOwners.has(key) };
				this.#entries.set(key, entry);
			}
			entry.cancel ??= new AbortController();
			due.push({ key, image, entry });
		}
		if (due.length > 0) {
			// Claimed before any await, so a concurrent use waits on this run instead of starting its own.
			// Not tied to `signal`: an aborted caller leaves the descriptions to finish for the next use.
			const run = this.#describeDue(due, deps, timeoutMs);
			for (const item of due) item.entry.pending = run;
			waits.push(run);
		}
		if (waits.length === 0) return;
		// Wait about one request's timeout (plus room to save what it returned): with many images queued behind
		// the concurrency cap, the rest finish detached, and this request sends those not yet described as they are.
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(deadline.resolve, timeoutMs + IMAGE_DESCRIPTION_SETTLE_GRACE_MS);
		timer.unref?.();
		try {
			const lifetime = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
			await untilAborted(lifetime, Promise.race([Promise.all(waits), deadline.promise]));
		} finally {
			clearTimeout(timer);
		}
	}

	async #describeDue(
		due: readonly { key: string; image: ImageContent; entry: DescriptionEntry }[],
		deps: DescribeAttachedImagesDeps,
		timeoutMs: number,
	): Promise<void> {
		let describer: Promise<ImageDescriber> | undefined;
		const getDescriber = () => (describer ??= createImageDescriber(deps, true));
		try {
			// A note made without a request stays until a request is possible: redoing it would only rewrite the
			// saved image and give the same note.
			let work = due;
			if (due.some(item => item.entry.outcome === "unrequested")) {
				const canRequest = await getDescriber().then(
					found => found.canRequest(),
					() => false,
				);
				if (!canRequest) work = due.filter(item => item.entry.outcome !== "unrequested");
			}
			// Newest first: the image the current prompt asks about must not wait behind a history backlog that
			// the caller's wait cannot cover.
			let next = work.length;
			// A failed request means the vision model is failing now: the rest of this run waits for the retry
			// delay instead of queueing more requests against it.
			let failing = false;
			const worker = async (): Promise<void> => {
				for (let item = work[--next]; item; item = work[--next]) {
					if (this.#lifetime.signal.aborted) return;
					if (item.entry.cancel?.signal.aborted) continue;
					if (failing) {
						item.entry.outcome ??= "failed";
						if (item.entry.outcome === "failed") item.entry.retryAt = Date.now() + FAILED_DESCRIPTION_RETRY_MS;
						continue;
					}
					await this.#describe(item.key, item.entry, item.image, getDescriber, timeoutMs);
					if (item.entry.outcome === "failed") failing = true;
				}
			};
			await Promise.all(Array.from({ length: Math.min(IMAGE_DESCRIPTION_CONCURRENCY, work.length) }, worker));
		} finally {
			for (const item of due) item.entry.pending = undefined;
		}
	}

	async #describe(
		key: string,
		entry: DescriptionEntry,
		image: ImageContent,
		getDescriber: () => Promise<ImageDescriber>,
		timeoutMs: number,
	): Promise<void> {
		try {
			const describer = await getDescriber();
			this.#lifetime.signal.throwIfAborted();
			entry.cancel?.signal.throwIfAborted();
			const discardSignal = entry.cancel
				? AbortSignal.any([this.#lifetime.signal, entry.cancel.signal])
				: this.#lifetime.signal;
			const result = await describer.describe(
				image,
				AbortSignal.any([discardSignal, AbortSignal.timeout(timeoutMs)]),
				discardSignal,
			);
			entry.files?.discard();
			entry.files = result.files;
			entry.text = result.text;
			entry.outcome = result.outcome;
			entry.retryAt = result.outcome === "failed" ? Date.now() + FAILED_DESCRIPTION_RETRY_MS : undefined;
			if (entry.accepted) {
				if (entry.files?.publish().length === 0) {
					entry.text = undefined;
					entry.outcome = undefined;
				}
				entry.files = undefined;
			}
		} catch (err) {
			// Nothing was made (saving the image failed): forget the entry so the next use starts over.
			if (entry.text === undefined && this.#entries.get(key) === entry) this.#entries.delete(key);
			logger.warn("image description for a text-only model failed; image left undescribed", {
				error: toError(err).message,
			});
		}
	}

	/**
	 * Descriptions that settled after their image was sent in another form (the image itself, or a
	 * failure note) in the current epoch, each returned once: the session appends them as a notice
	 * so the model gets them without rewriting the message the image was sent in.
	 */
	takeLateDescriptions(model: Model<Api>): string[] {
		const epoch = this.#getDeps().sentFormEpoch?.(model) ?? 0;
		const prefix = sentFormPrefix(model);
		const late: string[] = [];
		for (const key of this.#sentForms.keys()) {
			if (!key.startsWith(prefix)) continue;
			const sent = this.#sentForms.peek(key);
			if (sent?.epoch !== epoch || !sent.main) continue;
			const entry = this.#entries.peek(key.slice(prefix.length));
			const text = entry?.text;
			// Only a real description is news; another failure note is not.
			if (entry?.outcome !== "described" || text === undefined || text === sent.announced) continue;
			sent.announced = text;
			late.push(text);
		}
		return late;
	}

	/**
	 * `message` with each image that has a description replaced by it; other images stay. With
	 * `frozenFor` (the cached provider requests to that model) each image goes in the form it was first
	 * sent to that model in its {@link ImageDescriptionDeps.sentFormEpoch}; one-off requests take the newest form.
	 */
	withDescriptions<M extends Message | AgentMessage>(message: M, frozenFor?: Model<Api>): M {
		const content = describableContent(message);
		if (!content?.some(block => block.type === "image")) return message;
		const deps = this.#getDeps();
		const localRoot = resolveLocalRoot(deps.localProtocolOptions);
		const epoch = frozenFor ? (deps.sentFormEpoch?.(frozenFor) ?? 0) : 0;
		const sentPrefix = frozenFor ? sentFormPrefix(frozenFor) : "";
		const side = this.#sideRequest.getStore() === true;
		let replaced = false;
<<<<<<< HEAD
		const described = content.map(block => {
			if (block.type !== "image" || !block.data) return block;
			const key = `${localRoot}\0${imageFileName(block)}`;
			let text = this.#entries.get(key)?.text;
			// A sent message keeps its form; a newer description reaches the model through
			// {@link takeLateDescriptions}, appended after it.
			if (frozenFor) {
				const sentKey = sentPrefix + key;
				let sent = this.#sentForms.get(sentKey);
				if (sent?.epoch !== epoch) {
					sent = { epoch, text: text ?? null, announced: text ?? null, main: !side };
					this.#sentForms.set(sentKey, sent);
				} else if (!side) {
					sent.main = true;
				}
				text = sent.text ?? undefined;
			}
			if (text === undefined) return block;
||||||| 571236a1085b
		const described = content.map(block => {
			if (block.type !== "image" || !block.data) return block;
			const text = this.#entries.get(`${localRoot}\0${imageFileName(block)}`)?.text;
			if (text === undefined) return block;
=======
		const described = content.flatMap(block => {
			if (block.type !== "image" || !block.data) return [block];
			const identity = imageDescriptionKey(block);
			if (identity === undefined) return [block];
			const key = `${localRoot}\0${identity}`;
			const entry = this.#ownedEntries.get(key) ?? this.#entries.get(key);
			if (entry?.excluded) {
				replaced = true;
				return [];
			}
			if (entry?.text === undefined) return [block];
>>>>>>> 899836acd5f0
			replaced = true;
			return [{ type: "text", text: entry.text } satisfies TextContent];
		});
		return replaced ? { ...message, content: described } : message;
	}
}
