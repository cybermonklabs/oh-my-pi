import { expect, it } from "bun:test";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import {
	getContextHistoryIndex,
	getStreamingPartialJson,
	isCursorExecResolved,
	kCursorExecResolved,
	setContextHistoryIndex,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { resolveSessionRequestImages } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileBlobTier } from "./helpers/file-blob-tier";
import { makeAssistantMessage } from "./session-manager/helpers";

it("keeps an already-executed tool call marked when materializing its message's image", async () => {
	using dir = TempDir.createSync("@request-image-metadata-");
	const bytes = Buffer.from("verified request image");
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	const file = dir.join("remote-image");
	await Bun.write(file, bytes);
	const store = new BlobStore(dir.join("cache"), fileBlobTier(new Map([[hash, file]])));
	await store.put(bytes, { extension: "png" });
	const image: ImageContent = { type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` };
	const call = {
		type: "toolCall" as const,
		id: "already-executed",
		name: "read",
		arguments: { path: "image.png" },
		[kCursorExecResolved]: true as const,
	};
	const partialJson = '{"path":"image.png"}';
	setStreamingPartialJson(call, partialJson);
	const source: AssistantMessage = { ...makeAssistantMessage(), content: [image, call] };
	setContextHistoryIndex(source, 7);
	Object.freeze(image);
	Object.freeze(call.arguments);
	Object.freeze(call);
	Object.freeze(source.content);
	Object.freeze(source);

	const [resolved] = await resolveSessionRequestImages([source], store);
	if (resolved?.role !== "assistant") throw new Error("Expected the resolved assistant message");
	const resolvedImage = resolved.content.find((block): block is ImageContent => block.type === "image");
	const resolvedCall = resolved.content.find(block => block.type === "toolCall");
	expect(resolvedImage?.data).toBe(bytes.toString("base64"));
	expect(isCursorExecResolved(resolvedCall)).toBe(true);
	expect(getStreamingPartialJson(resolvedCall)).toBe(partialJson);
	expect(getContextHistoryIndex(resolved)).toBe(7);
	expect(resolvedCall).not.toBe(call);
	if (resolvedCall?.type !== "toolCall") throw new Error("Expected the resolved tool call");
	resolvedCall.arguments.path = "different.png";
	expect(call.arguments.path).toBe("image.png");
	expect(image.data).toBe(`blob:sha256:${hash}`);
});
