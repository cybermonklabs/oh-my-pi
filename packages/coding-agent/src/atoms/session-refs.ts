import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { flattenRichText, type RichText, type RichTextAtom, type RichTextPart } from "@oh-my-pi/pi-wire";
import type { ModelMention } from "../session/model-mention-syntax";
import type { SessionReducer } from "../session/session-reducers";
import { imageAttachmentSource } from "../utils/image-source";
import type { ProviderWireResolver } from "./format";
import { legacyTextToRichText } from "./legacy";
import { modelAgentRefNumber, type WireReferenceKind } from "./wire-reference";

const IMAGE_ATTACHMENT_TYPE = "image-attachment";
const VIDEO_ATTACHMENT_TYPE = "video-attachment";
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

function readMessageImages(content: string | readonly (TextContent | ImageContent)[]): ImageContent[] {
	if (typeof content === "string") return [];
	return content.filter(
		(block): block is ImageContent =>
			block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string",
	);
}

function readMessageText(content: string | readonly (TextContent | ImageContent)[]): string {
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

/** The highest `$$IMG<N>$$`, `$$VID<N>$$` and `$$ATT<N>$$` wire IDs a branch binds. */
export interface AtomRefCounters {
	image: number;
	video: number;
	attachment: number;
}

/** Raises `counters` to the wire IDs `message` binds. */
function observeMessage(counters: AtomRefCounters, message: AgentMessage): void {
	if (message.role === "custom") {
		if (
			(message.customType === IMAGE_ATTACHMENT_TYPE || message.customType === VIDEO_ATTACHMENT_TYPE) &&
			isRecord(message.details)
		) {
			const ref = typeof message.details.ref === "number" ? message.details.ref : undefined;
			if (ref && Number.isSafeInteger(ref) && ref > 0) {
				if (message.customType === VIDEO_ATTACHMENT_TYPE) {
					if (ref > counters.video) counters.video = ref;
				} else if (ref > counters.image) {
					counters.image = ref;
				}
			}
			return;
		}
		if (message.customType === SKILL_PROMPT_TYPE && isRecord(message.details)) {
			if (Array.isArray(message.details.richText)) observeRichText(counters, message.details.richText);
			if (Array.isArray(message.details.argsRichText)) observeRichText(counters, message.details.argsRichText);
			return;
		}
	}
	if (message.role === "user" && message.richText) {
		observeRichText(counters, message.richText);
	}
}

function observeRichText(counters: AtomRefCounters, rich: RichText): void {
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

/**
 * The wire IDs the branch's messages bind, as a fold: {@link SessionAtomRefs.seed} takes its answer, so a reloaded or
 * rewound session, also one read from its newest compaction on, never reuses one.
 */
export const atomRefsReducer: SessionReducer<AtomRefCounters, AtomRefCounters> = {
	id: "core.atom-refs",
	version: 1,
	scope: "path",
	retains: "the highest image, video and attachment wire IDs the branch's messages bind",
	init: () => ({ image: 0, video: 0, attachment: 0 }),
	step(state, entry) {
		if (entry.type === "message") observeMessage(state, entry.message);
	},
	read: state => ({ ...state }),
	validate: (state): state is AtomRefCounters =>
		isRecord(state) &&
		Number.isSafeInteger(state.image) &&
		Number.isSafeInteger(state.video) &&
		Number.isSafeInteger(state.attachment),
};

/** Branch-scoped monotonic allocator for `$$IMG<N>$$`, `$$VID<N>$$`, and `$$ATT<N>$$` wire IDs. */
export class SessionAtomRefs {
	#next: AtomRefCounters = { image: 0, video: 0, attachment: 0 };

	/** Seed counters from the branch's persisted history ({@link atomRefsReducer}). */
	seed(counters: AtomRefCounters): void {
		this.#next = { ...counters };
	}

	/**
	 * Stamp stable branch-wide `ref` numbers onto `image`, `video`, and wrapped `paste` atoms in one submission.
	 * Duplicate inline references to the same local attachment index `n` within one message share one wire ID.
	 */
	bindSubmission(
		rich: readonly RichTextPart[] | undefined,
		images?: readonly ImageContent[],
	): {
		richText: readonly RichTextPart[] | undefined;
		imageRefs: number[];
	} {
		const imageByLocal = new Map<number, number>();
		const videoByLocal = new Map<number, number>();
		const allocateMedia = (kind: "image" | "video", localN: number, existing?: number): number => {
			const table = kind === "video" ? videoByLocal : imageByLocal;
			const current = table.get(localN);
			if (current !== undefined) return current;
			const ref = existing ?? (kind === "video" ? ++this.#next.video : ++this.#next.image);
			if (kind === "video") {
				if (ref > this.#next.video) this.#next.video = ref;
			} else if (ref > this.#next.image) {
				this.#next.image = ref;
			}
			table.set(localN, ref);
			return ref;
		};

		const bindParts = (parts: readonly RichTextPart[]): readonly RichTextPart[] =>
			parts.map(part => {
				if (typeof part === "string") return part;
				if (part.type === "image" || part.type === "video") {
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
		return { richText: bound, imageRefs };
	}
}

interface PendingAttachmentNotice {
	readonly kind: "image" | "video";
	readonly index: number;
	readonly ref?: number;
	readonly path: string;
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
			(message.customType === IMAGE_ATTACHMENT_TYPE || message.customType === VIDEO_ATTACHMENT_TYPE) &&
			isRecord(message.details) &&
			typeof message.details.index === "number" &&
			typeof message.details.path === "string"
		) {
			pendingNotices.push({
				kind: message.customType === VIDEO_ATTACHMENT_TYPE ? "video" : "image",
				index: message.details.index,
				ref: typeof message.details.ref === "number" ? message.details.ref : undefined,
				path: message.details.path,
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
