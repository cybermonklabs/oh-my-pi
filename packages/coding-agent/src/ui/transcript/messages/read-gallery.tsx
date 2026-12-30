/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * What a turn's `read` calls showed the agent, on a native host: the images as a grid of
 * thumbnails (`omp.reads.images`), each named at its foot, shown larger in its hover card
 * (`omp.reads.peek`) and in the lightbox on a click, stepping through the grid; other files (a
 * PDF, a model) as attachment chips that open them, else previews by path. An image file shows
 * from the file, sharp at any zoom, whatever the model got: a downscaled copy, an SVG's
 * rasterization, or nothing at all (a resumed session). A file read twice shows once.
 * The read's own row peeks the same way ({@link readPeek}), so a picture whose gallery folded away
 * with the work around it still previews where it was read.
 * The images a reply itself shows stay whole (`ImageNode`, the reply's `<img>` embeds).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type JSXNode, nativeSupports, untrack } from "@oh-my-pi/pi-tui";
import { getBlob, registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { TspPropNode } from "@oh-my-pi/pi-wire";
import { readMediaPath } from "../../../session/transcript/tool-execution";
import type { ImageHeaderDimensions } from "../../../utils/image-resize";
import { shortenPath } from "../../../utils/render-utils";
import type { ToolResultMedia } from "./assistant-message";
import { FILE_IMAGE_PREVIEW_LIMIT, imagePreview, InlineMedia, openableImage } from "./image";

/** An image a read returned, keyed in the turn; `path` is the file read, if one stands behind it. */
interface Picture {
	readonly key: string;
	readonly path?: string;
	readonly look: Look;
}

/** See the module docs. `media`: what each read call (by id) showed. */
export function ReadGallery(props: {
	readonly nodeKey: string;
	readonly media: () => ReadonlyMap<string, ToolResultMedia>;
}): JSXNode {
	// Each call's file is read once, as it was when its result landed: a later rewrite of the
	// file stays out of this turn, and regrouping the gallery reads nothing again.
	const fileLooks = new Map<string, Look | undefined>();
	const fromFile = (id: string, file: string): Look | undefined => {
		if (!fileLooks.has(id)) fileLooks.set(id, fileLook(file));
		return fileLooks.get(id);
	};
	return (
		<col key={props.nodeKey} role="omp.reads" gap="sm">
			{() => {
				const pictures: Picture[] = [];
				const files: { key: string; path: string }[] = [];
				const seen = new Set<string>();
				const showsFiles = nativeSupports("attachment") || nativeSupports("media");
				for (const [id, { images, mediaPath }] of props.media()) {
					if (mediaPath) {
						if (seen.has(mediaPath)) continue;
						seen.add(mediaPath);
					}
					const look = mediaPath ? fromFile(id, mediaPath) : undefined;
					if (look) {
						pictures.push({ key: `${id}:0`, path: mediaPath, look });
						continue;
					}
					let n = 0;
					for (const image of images) {
						if (!image.data || !image.mimeType) continue;
						pictures.push({ key: `${id}:${n++}`, path: mediaPath, look: lookOf(image, mediaPath) });
					}
					if (n === 0 && mediaPath && showsFiles) files.push({ key: id, path: mediaPath });
				}
				return untrack(() => [
					pictures.length > 0 ? (
						<row key="images" role="omp.reads.images" wrap>
							{pictures.map(Thumbnail)}
						</row>
					) : undefined,
					files.length > 0 ? (
						<row key="files" role="omp.reads.files" gap="sm" wrap>
							{files.map(file => FileShown(file.key, file.path))}
						</row>
					) : undefined,
				]);
			}}
		</col>
	);
}

/** Image file extensions the gallery draws from the file, by their MIME type. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};

<<<<<<< HEAD
/** Files past this many bytes keep their chip rather than load whole into a thumbnail. */
const FILE_IMAGE_LIMIT = 16 * 1024 * 1024;
/** Tern's SVG mount accepts up to 256 KiB; leave larger drawings openable as files. */
const FILE_SVG_LIMIT = 256 * 1024;

||||||| 571236a1085b
/** Files past this many bytes keep their chip rather than load whole into a thumbnail. */
const FILE_IMAGE_LIMIT = 16 * 1024 * 1024;

=======
>>>>>>> 899836acd5f0
/** Image file `file` as a picture; `undefined` for other files, missing or oversized ones. */
function fileLook(file: string): Look | undefined {
	const mimeType = IMAGE_TYPES[path.extname(file).toLowerCase()];
	if (!mimeType) return undefined;
	try {
<<<<<<< HEAD
		const svg = mimeType === "image/svg+xml";
		if (fs.statSync(file).size > (svg ? FILE_SVG_LIMIT : FILE_IMAGE_LIMIT)) return undefined;
		const bytes = fs.readFileSync(file);
		return {
			blob: registerBlob(bytes, mimeType),
			size: svg ? undefined : readImageHeaderDimensions(bytes),
			name: path.basename(file),
		};
||||||| 571236a1085b
		if (fs.statSync(file).size > FILE_IMAGE_LIMIT) return undefined;
		return { type: "image", data: fs.readFileSync(file).toString("base64"), mimeType };
=======
		if (fs.statSync(file).size > FILE_IMAGE_PREVIEW_LIMIT) return undefined;
		return { type: "image", data: fs.readFileSync(file).toString("base64"), mimeType };
>>>>>>> 899836acd5f0
	} catch {
		return undefined;
	}
}

/** An image of the grid: its name on the picture, the whole of it in its hover card. */
function Thumbnail(picture: Picture): JSXNode {
<<<<<<< HEAD
	const { look } = picture;
	const open = openableImage(picture.path);
||||||| 571236a1085b
	const look = lookOf(picture.image, picture.path);
	const open = openableImage(picture.path);
=======
	const look = lookOf(picture.image, picture.path);
	if (!look.blob) {
		return look.file ? <attachment key={picture.key} path={look.file} name={look.name} /> : <text text={look.name} />;
	}
	const open = openableImage(look.file);
>>>>>>> 899836acd5f0
	return (
		<image
			key={picture.key}
			role="omp.reads.image"
			blob={look.blob}
			w={look.size?.width}
			h={look.size?.height}
			alt={look.name}
			href={open.href}
			actions={open.actions}
			hovercard={peek(look)}
		>
			<text key="name" text={look.name} truncate="middle" />
		</image>
	);
}

/** How the gallery draws a picture: its blob, natural size and name. */
interface Look {
	readonly blob?: string;
	readonly file?: string;
	readonly size: ImageHeaderDimensions | undefined;
	readonly name: string;
}

/** The {@link Look} of `image`, read from `file` when one stands behind it. */
function lookOf(image: ImageContent, file: string | undefined): Look {
<<<<<<< HEAD
	const blob = imageBlob(image);
	return {
		blob,
		size: readImageHeaderDimensions(getBlob(blob)!.bytes),
		name: file ? path.basename(file) : "Image",
	};
||||||| 571236a1085b
	return {
		blob: imageBlob(image),
		size: readImageHeaderDimensions(Buffer.from(image.data, "base64")),
		name: file ? path.basename(file) : "Image",
	};
=======
	const preview = imagePreview(image);
	const target = preview.file ?? file;
	return { ...preview, file: target, name: file ? path.basename(file) : "Image" };
>>>>>>> 899836acd5f0
}

/** The peek: the picture as large as it reads, its path (else its name) under it. */
function peek(look: Look): TspPropNode {
	return {
		k: "col",
		p: { role: "omp.reads.peek" },
		c: [
			look.blob
				? { k: "image", p: { blob: look.blob, w: look.size?.width, h: look.size?.height, alt: look.name } }
				: look.file
					? { k: "attachment", p: { path: look.file, name: look.name } }
					: { k: "text", p: { text: look.name } },
			{ k: "text", p: { text: look.file ? shortenPath(look.file) : look.name, truncate: "middle" } },
		],
	};
}

/** Where a read's result keeps the card {@link readPeek} made of it (`null`: none). */
const PEEK = Symbol("readPeek");

/** A `read` call's result: its blocks and details, and its card once {@link readPeek} made it. */
interface ReadOutcome {
	readonly content: readonly unknown[];
	readonly details?: unknown;
	[PEEK]?: TspPropNode | null;
}

/**
 * The gallery's peek of the picture a `read` returned: its pixels, else the image file it read;
 * `undefined` when it returned none. Made once per result, which never changes once it lands.
 */
export function readPeek(result: ReadOutcome): TspPropNode | undefined {
	if (result[PEEK] === undefined) {
		const file = readMediaPath(result.details);
<<<<<<< HEAD
		const fromFile = file ? fileLook(file) : undefined;
		const image = fromFile ? undefined : result.content.find(isPicture);
		const look = fromFile ?? (image ? lookOf(image, file) : undefined);
		result[PEEK] = look ? peek(look, file) : null;
||||||| 571236a1085b
		const image = result.content.find(isPicture) ?? (file ? fileImage(file) : undefined);
		result[PEEK] = image ? peek(lookOf(image, file), file) : null;
=======
		const image = result.content.find(isPicture) ?? (file ? fileImage(file) : undefined);
		result[PEEK] = image ? peek(lookOf(image, file)) : null;
>>>>>>> 899836acd5f0
	}
	return result[PEEK] ?? undefined;
}

/** Whether result block `block` is an image that kept its pixels. */
function isPicture(block: unknown): block is ImageContent {
	return (
		isRecord(block) &&
		block.type === "image" &&
		typeof block.data === "string" &&
		block.data.length > 0 &&
		typeof block.mimeType === "string" &&
		block.mimeType.length > 0
	);
}

/** A file read for its look rather than its pixels (a PDF, a model): a chip that opens it, else its preview. */
function FileShown(key: string, file: string): JSXNode {
	if (!nativeSupports("attachment")) return <InlineMedia nodeKey={key} path={file} />;
	return <attachment key={key} name={path.basename(file)} path={file} size={Bun.file(file).size || undefined} />;
}
