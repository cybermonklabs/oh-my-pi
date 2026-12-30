import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AudioContent, ImageContent, UserContentBlock } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { flattenRichText, type RichText, type RichTextAtom, type RichTextPart } from "@oh-my-pi/pi-wire";
import type { ModelMention } from "../session/model-mention-syntax";
import { imageAttachmentSource } from "../utils/image-source";
import type { ProviderWireResolver } from "./format";
import { legacyTextToRichText } from "./legacy";
import { modelAgentRefNumber, type WireReferenceKind } from "./wire-reference";

const IMAGE_ATTACHMENT_TYPE = "image-attachment";
const VIDEO_ATTACHMENT_TYPE = "video-attachment";
const AUDIO_ATTACHMENT_TYPE = "audio-attachment";
const SKILL_PROMPT_TYPE = "skill-prompt";

export type BoundWireKind = Exclude<WireReferenceKind, "SEC">;

/** A session-bound atom resolved from a model-emitted `$$IMG1$$`/`$$VID1$$`/`$$ATT1$$`/`$$MDL1$$` reference. */
export interface ResolvedWireAtom {
	readonly kind: BoundWireKind;
	readonly n: number;
	readonly atom: RichTextAtom;
	readonly image?: ImageContent;
	readonly sourcePath?: string;
}

/** Session-scoped lookup for resolving bare wire references into display atoms and hovercards. */
export interface WireReferenceResolver extends ProviderWireResolver {
	resolve(kind: BoundWireKind, n: number): ResolvedWireAtom | undefined;
}

function readMessageImages(content: string | readonly UserContentBlock[]): ImageContent[] {
	if (typeof content === "string") return [];
	return content.filter(
		(block): block is ImageContent =>
			block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string",
	);
}

function readMessageAudios(content: string | readonly UserContentBlock[]): AudioContent[] {
	if (typeof content === "string") return [];
	return content.filter(
		(block): block is AudioContent =>
			block.type === "audio" && typeof block.data === "string" && typeof block.mimeType === "string",
	);
}

function readMessageText(content: string | readonly UserContentBlock[]): string {
	if (typeof content === "string") return content;
	let out = "";
	for (const block of content) {
		if (block.type === "text") out += (out ? "\n" : "") + block.text;
	}
	return out;
}

function readAuthoredRichText(message: AgentMessage): readonly RichTextPart[] | undefined {
	if (message.role === "user") return message.richText;
	if (message.role !== "custom" || message.customType !== SKILL_PROMPT_TYPE || message.attribution !== "user") {
		return undefined;
	}
	const details = message.details;
	if (!isRecord(details)) return undefined;
	if (Array.isArray(details.richText)) return details.richText as readonly RichTextPart[];
	if (Array.isArray(details.argsRichText)) return details.argsRichText as readonly RichTextPart[];
	return undefined;
}

<<<<<<< HEAD
/** Branch-scoped monotonic allocator for `$$IMG<N>$$`, `$$VID<N>$$`, `$$AUD<N>$$`, and `$$ATT<N>$$` wire IDs. */
||||||| 571236a1085b
/** Branch-scoped monotonic allocator for `$$IMG<N>$$`, `$$VID<N>$$`, and `$$ATT<N>$$` wire IDs. */
=======
/** The highest `$$IMG<N>$$`, `$$VID<N>$$` and `$$ATT<N>$$` wire IDs a branch binds. */
export interface AtomRefCounters {
	image: number;
	video: number;
	attachment: number;
}

/** Raises `counters` to the wire IDs an attachment notice or a skill prompt binds; another custom message has none. */
export function observeCustomMessage(
	counters: AtomRefCounters,
	message: Extract<AgentMessage, { role: "custom" }>,
): void {
	const { customType } = message;
	const attachment =
		customType === IMAGE_ATTACHMENT_TYPE ? "image" : customType === VIDEO_ATTACHMENT_TYPE ? "video" : undefined;
	if (!attachment && customType !== SKILL_PROMPT_TYPE) return;
	const { details } = message;
	if (!isRecord(details)) return;
	if (attachment) {
		const { ref } = details;
		if (typeof ref === "number" && Number.isSafeInteger(ref)) {
			counters[attachment] = Math.max(counters[attachment], ref);
		}
		return;
	}
	if (Array.isArray(details.richText)) observeRichText(counters, details.richText);
	if (Array.isArray(details.argsRichText)) observeRichText(counters, details.argsRichText);
}

/** Raises `counters` to the wire IDs `rich` binds. */
export function observeRichText(counters: AtomRefCounters, rich: RichText): void {
	for (const part of flattenRichText(rich)) {
		if (typeof part === "string") continue;
		if (part.type === "image") {
			const ref = part.ref ?? part.n;
			if (ref > counters.image) counters.image = ref;
		} else if (part.type === "video") {
			const ref = part.ref ?? part.n;
			if (ref > counters.video) counters.video = ref;
		} else if (part.type === "paste") {
			if (part.wrapped) {
				const ref = part.ref ?? part.n;
				if (ref > counters.attachment) counters.attachment = ref;
			}
			observeRichText(counters, part.content);
		}
	}
}

/** Branch-scoped monotonic allocator for `$$IMG<N>$$`, `$$VID<N>$$`, and `$$ATT<N>$$` wire IDs. */
>>>>>>> 0937feb22ad2
export class SessionAtomRefs {
<<<<<<< HEAD
	#nextImage = 0;
	#nextVideo = 0;
	#nextAudio = 0;
	#nextAttachment = 0;
||||||| 571236a1085b
	#nextImage = 0;
	#nextVideo = 0;
	#nextAttachment = 0;
=======
	#next: AtomRefCounters = { image: 0, video: 0, attachment: 0 };
>>>>>>> 0937feb22ad2

<<<<<<< HEAD
	/** Seed counters from persisted branch history so reloaded/rewound sessions never reuse wire IDs. */
	syncFromBranch(entries: readonly SessionEntry[]): void {
		this.#nextImage = 0;
		this.#nextVideo = 0;
		this.#nextAudio = 0;
		this.#nextAttachment = 0;
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			this.#observeMessage(entry.message);
		}
	}

	/** Observe a queued or appended message so live counters stay ahead of pending messages. */
	#observeMessage(message: AgentMessage): void {
		if (message.role === "custom") {
			if (
				(message.customType === IMAGE_ATTACHMENT_TYPE ||
					message.customType === VIDEO_ATTACHMENT_TYPE ||
					message.customType === AUDIO_ATTACHMENT_TYPE) &&
				isRecord(message.details)
			) {
				const ref = typeof message.details.ref === "number" ? message.details.ref : undefined;
				if (ref && Number.isSafeInteger(ref) && ref > 0) {
					if (message.customType === VIDEO_ATTACHMENT_TYPE) {
						if (ref > this.#nextVideo) this.#nextVideo = ref;
					} else if (message.customType === AUDIO_ATTACHMENT_TYPE) {
						if (ref > this.#nextAudio) this.#nextAudio = ref;
					} else if (ref > this.#nextImage) {
						this.#nextImage = ref;
					}
				}
				return;
			}
			if (message.customType === SKILL_PROMPT_TYPE && isRecord(message.details)) {
				if (Array.isArray(message.details.richText)) this.#observeRichText(message.details.richText);
				if (Array.isArray(message.details.argsRichText)) this.#observeRichText(message.details.argsRichText);
				return;
			}
		}
		if (message.role === "user" && message.richText) {
			this.#observeRichText(message.richText);
		}
	}

	#observeRichText(rich: RichText): void {
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string") continue;
			if (part.type === "image") {
				const ref = part.ref ?? part.n;
				if (ref > this.#nextImage) this.#nextImage = ref;
			} else if (part.type === "video") {
				const ref = part.ref ?? part.n;
				if (ref > this.#nextVideo) this.#nextVideo = ref;
			} else if (part.type === "audio") {
				const ref = part.ref ?? part.n;
				if (ref > this.#nextAudio) this.#nextAudio = ref;
			} else if (part.type === "paste") {
				if (part.wrapped) {
					const ref = part.ref ?? part.n;
					if (ref > this.#nextAttachment) this.#nextAttachment = ref;
				}
				this.#observeRichText(part.content);
			}
		}
||||||| 571236a1085b
	/** Seed counters from persisted branch history so reloaded/rewound sessions never reuse wire IDs. */
	syncFromBranch(entries: readonly SessionEntry[]): void {
		this.#nextImage = 0;
		this.#nextVideo = 0;
		this.#nextAttachment = 0;
		for (const entry of entries) {
			if (entry.type !== "message") continue;
			this.#observeMessage(entry.message);
		}
	}

	/** Observe a queued or appended message so live counters stay ahead of pending messages. */
	#observeMessage(message: AgentMessage): void {
		if (message.role === "custom") {
			if (
				(message.customType === IMAGE_ATTACHMENT_TYPE || message.customType === VIDEO_ATTACHMENT_TYPE) &&
				isRecord(message.details)
			) {
				const ref = typeof message.details.ref === "number" ? message.details.ref : undefined;
				if (ref && Number.isSafeInteger(ref) && ref > 0) {
					if (message.customType === VIDEO_ATTACHMENT_TYPE) {
						if (ref > this.#nextVideo) this.#nextVideo = ref;
					} else if (ref > this.#nextImage) {
						this.#nextImage = ref;
					}
				}
				return;
			}
			if (message.customType === SKILL_PROMPT_TYPE && isRecord(message.details)) {
				if (Array.isArray(message.details.richText)) this.#observeRichText(message.details.richText);
				if (Array.isArray(message.details.argsRichText)) this.#observeRichText(message.details.argsRichText);
				return;
			}
		}
		if (message.role === "user" && message.richText) {
			this.#observeRichText(message.richText);
		}
	}

	#observeRichText(rich: RichText): void {
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string") continue;
			if (part.type === "image") {
				const ref = part.ref ?? part.n;
				if (ref > this.#nextImage) this.#nextImage = ref;
			} else if (part.type === "video") {
				const ref = part.ref ?? part.n;
				if (ref > this.#nextVideo) this.#nextVideo = ref;
			} else if (part.type === "paste") {
				if (part.wrapped) {
					const ref = part.ref ?? part.n;
					if (ref > this.#nextAttachment) this.#nextAttachment = ref;
				}
				this.#observeRichText(part.content);
			}
		}
=======
	/** Seed counters from the branch's persisted history, so a reloaded or rewound session never reuses a wire ID. */
	seed(counters: AtomRefCounters): void {
		this.#next = { ...counters };
>>>>>>> 0937feb22ad2
	}

	/**
	 * Stamp stable branch-wide `ref` numbers onto `image`, `video`, and wrapped `paste` atoms in one submission.
	 * Duplicate inline references to the same local attachment index `n` within one message share one wire ID.
	 */
	bindSubmission(
		rich: readonly RichTextPart[] | undefined,
		images?: readonly ImageContent[],
		audios?: readonly AudioContent[],
	): {
		richText: readonly RichTextPart[] | undefined;
		imageRefs: number[];
		audioRefs: number[];
	} {
		const imageByLocal = new Map<number, number>();
		const videoByLocal = new Map<number, number>();
		const audioByLocal = new Map<number, number>();
		const allocateMedia = (kind: "image" | "video" | "audio", localN: number, existing?: number): number => {
			const table = kind === "video" ? videoByLocal : kind === "audio" ? audioByLocal : imageByLocal;
			const current = table.get(localN);
			if (current !== undefined) return current;
<<<<<<< HEAD
			const ref =
				existing ??
				(kind === "video" ? ++this.#nextVideo : kind === "audio" ? ++this.#nextAudio : ++this.#nextImage);
||||||| 571236a1085b
			const ref = existing ?? (kind === "video" ? ++this.#nextVideo : ++this.#nextImage);
=======
			const ref = existing ?? (kind === "video" ? ++this.#next.video : ++this.#next.image);
>>>>>>> 0937feb22ad2
			if (kind === "video") {
<<<<<<< HEAD
				if (ref > this.#nextVideo) this.#nextVideo = ref;
			} else if (kind === "audio") {
				if (ref > this.#nextAudio) this.#nextAudio = ref;
			} else if (ref > this.#nextImage) {
				this.#nextImage = ref;
||||||| 571236a1085b
				if (ref > this.#nextVideo) this.#nextVideo = ref;
			} else if (ref > this.#nextImage) {
				this.#nextImage = ref;
=======
				if (ref > this.#next.video) this.#next.video = ref;
			} else if (ref > this.#next.image) {
				this.#next.image = ref;
>>>>>>> 0937feb22ad2
			}
			table.set(localN, ref);
			return ref;
		};

		const bindParts = (parts: readonly RichTextPart[]): readonly RichTextPart[] =>
			parts.map(part => {
				if (typeof part === "string") return part;
				if (part.type === "image" || part.type === "video" || part.type === "audio") {
					const ref = allocateMedia(part.type, part.n, part.ref);
					return part.ref === ref ? part : { ...part, ref };
				}
				if (part.type === "paste") {
					const content = bindParts(flattenRichText(part.content));
					if (!part.wrapped) return content === part.content ? part : { ...part, content };
					const ref = part.ref ?? ++this.#next.attachment;
					if (ref > this.#next.attachment) this.#next.attachment = ref;
					return part.ref === ref && content === part.content ? part : { ...part, ref, content };
				}
				return part;
			});

		const bound = rich ? bindParts(rich) : undefined;
		const imageRefs: number[] = [];
		if (images?.length) {
			for (let i = 0; i < images.length; i++) {
				const localN = i + 1;
				const isVideo = imageAttachmentSource(images[i]!)?.kind === "video";
				const existing = isVideo ? videoByLocal.get(localN) : imageByLocal.get(localN);
				imageRefs.push(existing ?? allocateMedia(isVideo ? "video" : "image", localN));
			}
		}
		const audioRefs: number[] = [];
		if (audios?.length) {
			for (let i = 0; i < audios.length; i++) {
				const localN = i + 1;
				const existing = audioByLocal.get(localN);
				audioRefs.push(existing ?? allocateMedia("audio", localN));
			}
		}
		return { richText: bound, imageRefs, audioRefs };
	}
}

interface PendingAttachmentNotice {
	readonly kind: "image" | "video" | "audio";
	readonly index: number;
	readonly ref?: number;
	readonly path: string;
	readonly durationSeconds?: number;
}

/** Build a read-only resolver for `$$IMG1$$`, `$$VID1$$`, `$$ATT1$$`, and `$$MDL1$$` across a session's messages. */
export function buildWireReferenceResolver(
	messages: readonly AgentMessage[],
	modelMentions: readonly ModelMention[] = [],
): WireReferenceResolver {
	const entries = new Map<string, ResolvedWireAtom>();
	const key = (kind: BoundWireKind, n: number) => `${kind}:${n}`;
	const record = (entry: ResolvedWireAtom) => entries.set(key(entry.kind, entry.n), entry);

	for (const mention of modelMentions) {
		const n = modelAgentRefNumber(mention.agent);
		if (n === undefined) continue;
		record({
			kind: "MDL",
			n,
			atom: { type: "model", agent: mention.agent, name: mention.name, selector: mention.selector },
		});
	}

	let pendingNotices: PendingAttachmentNotice[] = [];

	const indexRichText = (
		rich: RichText,
		images: readonly ImageContent[],
		notices: readonly PendingAttachmentNotice[],
	): void => {
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string") continue;
			if (part.type === "image" || part.type === "video") {
				const kind: BoundWireKind = part.type === "video" ? "VID" : "IMG";
				const ref = part.ref ?? part.n;
				const notice = notices.find(item => item.index === part.n && item.kind === part.type);
				const image = images[part.n - 1];
				const sourcePath = part.link ?? notice?.path ?? (image ? imageAttachmentSource(image)?.path : undefined);
				const atom: RichTextAtom = {
					...part,
					ref,
					...(sourcePath && !part.link ? { link: sourcePath } : {}),
				};
				record({ kind, n: ref, atom, image, sourcePath });
			} else if (part.type === "audio") {
				const ref = part.ref ?? part.n;
				const notice = notices.find(item => item.index === part.n && item.kind === "audio");
				const sourcePath = part.link ?? notice?.path;
				const duration = part.duration ?? notice?.durationSeconds;
				const atom: RichTextAtom = {
					...part,
					ref,
					...(duration !== undefined ? { duration } : {}),
					...(sourcePath && !part.link ? { link: sourcePath } : {}),
				};
				record({ kind: "AUD", n: ref, atom, sourcePath });
			} else if (part.type === "paste") {
				if (part.wrapped) {
					const ref = part.ref ?? part.n;
					record({ kind: "ATT", n: ref, atom: { ...part, ref } });
				}
				indexRichText(part.content, images, notices);
			} else if (part.type === "model") {
				const n = modelAgentRefNumber(part.agent);
				if (n !== undefined && !entries.has(key("MDL", n))) {
					record({ kind: "MDL", n, atom: part });
				}
			}
		}
	};

	for (const message of messages) {
		if (
			message.role === "custom" &&
			(message.customType === IMAGE_ATTACHMENT_TYPE ||
				message.customType === VIDEO_ATTACHMENT_TYPE ||
				message.customType === AUDIO_ATTACHMENT_TYPE) &&
			isRecord(message.details) &&
			typeof message.details.index === "number" &&
			typeof message.details.path === "string"
		) {
			pendingNotices.push({
				kind:
					message.customType === VIDEO_ATTACHMENT_TYPE
						? "video"
						: message.customType === AUDIO_ATTACHMENT_TYPE
							? "audio"
							: "image",
				index: message.details.index,
				ref: typeof message.details.ref === "number" ? message.details.ref : undefined,
				path: message.details.path,
				durationSeconds:
					typeof message.details.durationSeconds === "number" ? message.details.durationSeconds : undefined,
			});
			continue;
		}

		const isUser = message.role === "user";
		const isUserSkill =
			message.role === "custom" && message.customType === SKILL_PROMPT_TYPE && message.attribution === "user";
		if (!isUser && !isUserSkill) {
			if (message.role === "assistant") pendingNotices = [];
			continue;
		}

		const notices = pendingNotices;
		pendingNotices = [];
		const images = readMessageImages(message.content);
		const audios = readMessageAudios(message.content);
		const rich = readAuthoredRichText(message);
		if (rich) {
			indexRichText(rich, images, notices);
		} else {
			const text = readMessageText(message.content);
			if (text) indexRichText(legacyTextToRichText(text, { imageCount: images.length }), images, notices);
		}
		// Cover non-composer prompts whose attached images/videos were not embedded inline as atoms.
		for (let i = 0; i < images.length; i++) {
			const localN = i + 1;
			const image = images[i]!;
			const notice = notices.find(item => item.index === localN);
			const source = imageAttachmentSource(image);
			const isVideo = notice?.kind === "video" || source?.kind === "video";
			const kind: BoundWireKind = isVideo ? "VID" : "IMG";
			const ref = notice?.ref ?? localN;
			if (entries.has(key(kind, ref))) continue;
			const sourcePath = notice?.path ?? source?.path;
			record({
				kind,
				n: ref,
				atom: {
					type: isVideo ? "video" : "image",
					n: localN,
					ref,
					...(sourcePath ? { link: sourcePath } : {}),
				},
				image,
				sourcePath,
			});
		}
		for (let i = 0; i < audios.length; i++) {
			const localN = i + 1;
			const audio = audios[i]!;
			const notice = notices.find(item => item.index === localN && item.kind === "audio");
			const ref = notice?.ref ?? localN;
			if (entries.has(key("AUD", ref))) continue;
			const sourcePath = notice?.path ?? audio.sourcePath;
			const duration = audio.durationSeconds ?? notice?.durationSeconds;
			record({
				kind: "AUD",
				n: ref,
				atom: {
					type: "audio",
					n: localN,
					ref,
					...(duration !== undefined ? { duration } : {}),
					...(sourcePath ? { link: sourcePath } : {}),
				},
				sourcePath,
			});
		}
	}

	return {
		resolve(kind, n) {
			return entries.get(key(kind, n));
		},
		resolveAtom(kind, n) {
			return entries.get(key(kind, n))?.atom;
		},
	};
}
