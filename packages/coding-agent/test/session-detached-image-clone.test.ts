import { expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	getContextHistoryIndex,
	getStreamingPartialJson,
	isCursorExecResolved,
	kCursorExecResolved,
	setContextHistoryIndex,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import {
	resolveSessionReadOnlyImages,
	resolveSessionRequestImages,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DEEP_LEVELS, nestedChain, nestingOf } from "../../ai/test/helpers/deep-nesting";
import { fileBlobTier } from "./helpers/file-blob-tier";

async function imageFixture(dir: TempDir) {
	const bytes = Buffer.from("verified detached image");
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	const remote = dir.join("remote-image");
	await Bun.write(remote, bytes);
	const store = new BlobStore(dir.join("cache"), fileBlobTier(new Map([[hash, remote]])));
	await store.put(bytes, { extension: "png" });
	const image: ImageContent = { type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` };
	return { bytes, store, image };
}

function imageResult<T>(image: ImageContent, details: T) {
	return {
		role: "toolResult" as const,
		toolCallId: "call-1",
		toolName: "read",
		content: [image],
		details,
		isError: false,
		timestamp: 2,
	};
}

for (const mode of ["request", "read-only"] as const) {
	const resolve = mode === "request" ? resolveSessionRequestImages : resolveSessionReadOnlyImages;

	it(`preserves native aliases while materializing detached ${mode} images without changing history`, async () => {
		using dir = TempDir.createSync("@detached-native-aliases-");
		const { bytes, store, image } = await imageFixture(dir);
		const ref = image.data;
		const shared = { lines: 12 };
		const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
		const details = {
			shared,
			files: new Map([[shared, shared]]),
			set: new Set([shared]),
			at: new Date(1_000),
			blob: new Blob(["a.ts"], { type: "text/plain" }),
			buffer,
			first: new Uint8Array(buffer, 0, 2),
			second: new Uint8Array(buffer, 1, 2),
		};
		const source = imageResult(image, details);
		Object.freeze(image);
		Object.freeze(source.content);
		Object.freeze(source);
		const retained = [source];
		const replayed = await resolve(retained, store);
		const copy = replayed[0];
		if (!copy) throw new Error("Expected the detached image message");

		expect(replayed).not.toBe(retained);
		expect(copy).not.toBe(source);
		expect(copy.content[0]?.data).toBe(bytes.toString("base64"));
		expect(copy.details.files).toBeInstanceOf(Map);
		expect(copy.details.files.get(copy.details.shared)).toBe(copy.details.shared);
		expect(copy.details.set).toBeInstanceOf(Set);
		expect(copy.details.set.has(copy.details.shared)).toBe(true);
		expect(copy.details.shared).not.toBe(shared);
		expect(copy.details.at).toBeInstanceOf(Date);
		expect(copy.details.at.getTime()).toBe(1_000);
		expect(copy.details.blob).toBeInstanceOf(Blob);
		expect(await copy.details.blob.text()).toBe("a.ts");
		expect(copy.details.first).toBeInstanceOf(Uint8Array);
		expect(copy.details.first.buffer).toBe(copy.details.buffer);
		expect(copy.details.second.buffer).toBe(copy.details.buffer);
		expect(copy.details.buffer).not.toBe(buffer);
		copy.details.shared.lines = 0;
		copy.details.files.set({ lines: 3 }, { lines: 3 });
		copy.details.at.setTime(2_000);
		copy.details.first[1] = 9;
		expect(copy.details.second[0]).toBe(9);
		expect(shared.lines).toBe(12);
		expect(details.files.size).toBe(1);
		expect(details.files.get(shared)).toBe(shared);
		expect(details.at.getTime()).toBe(1_000);
		expect([...details.first]).toEqual([1, 2]);
		expect(image.data).toBe(ref);
		expect(retained[0]).toBe(source);
	});

	it(`preserves prototype-swapped Map, Date and Blob brands during detached ${mode} materialization`, async () => {
		using dir = TempDir.createSync("@detached-native-brands-");
		const { bytes, store, image } = await imageFixture(dir);
		const ref = image.data;
		const details = {
			files: new Map([["a.ts", 12]]),
			at: new Date(1_000),
			blob: new Blob(["a.ts"], { type: "text/plain" }),
		};
		for (const value of Object.values(details)) Object.setPrototypeOf(value, Object.prototype);
		const source = imageResult(image, details);
		const [copy] = await resolve([source], store);
		if (!copy) throw new Error("Expected the detached image message");

		expect(copy.content[0]?.data).toBe(bytes.toString("base64"));
		expect(copy.details.files).toBeInstanceOf(Map);
		expect(copy.details.files.get("a.ts")).toBe(12);
		expect(copy.details.at).toBeInstanceOf(Date);
		expect(copy.details.at.getTime()).toBe(1_000);
		expect(copy.details.blob).toBeInstanceOf(Blob);
		expect(await copy.details.blob.text()).toBe("a.ts");
		copy.details.files.set("a.ts", 0);
		copy.details.at.setTime(2_000);
		expect(Map.prototype.get.call(details.files, "a.ts")).toBe(12);
		expect(Date.prototype.getTime.call(details.at)).toBe(1_000);
		expect(await Blob.prototype.text.call(details.blob)).toBe("a.ts");
		expect(image.data).toBe(ref);
	});

	it(`retains raw symbol state and executed-call metadata during detached ${mode} materialization`, async () => {
		using dir = TempDir.createSync("@detached-symbol-state-");
		const { bytes, store, image } = await imageFixture(dir);
		const ref = image.data;
		const tag = Symbol("parse-state");
		const callback = Symbol("parse-callback");
		const hidden = Symbol("hidden-state");
		const state = { parsed: 3, parse: () => 3 };
		const call = {
			type: "toolCall" as const,
			id: "already-executed",
			name: "read",
			arguments: { path: "image.png", [tag]: state },
			[kCursorExecResolved]: true as const,
			[tag]: state,
			[callback]: state.parse,
		};
		Object.defineProperty(call, hidden, { value: "internal", enumerable: false });
		const partialJson = '{"path":"image.png"}';
		setStreamingPartialJson(call, partialJson);
		const source = { role: "user" as const, content: [image], timestamp: 1, call, [tag]: state };
		setContextHistoryIndex(source, 7);
		Object.freeze(image);
		Object.freeze(call.arguments);
		Object.freeze(call);
		Object.freeze(source.content);
		Object.freeze(source);
		const [copy] = await resolve([source], store);
		if (!copy) throw new Error("Expected the detached image message");

		expect(copy.content[0]?.data).toBe(bytes.toString("base64"));
		expect(copy.call).not.toBe(call);
		expect(copy.call.arguments).not.toBe(call.arguments);
		expect(getContextHistoryIndex(copy)).toBe(7);
		expect(getStreamingPartialJson(copy.call)).toBe(partialJson);
		expect(isCursorExecResolved(copy.call)).toBe(true);
		expect(copy[tag]).toBe(state);
		expect(copy.call[tag]).toBe(state);
		expect(copy.call.arguments[tag]).toBe(state);
		expect(copy.call[callback]).toBe(state.parse);
		expect(copy.call[callback]()).toBe(3);
		expect(Object.hasOwn(copy.call, hidden)).toBe(false);
		copy.call.arguments.path = "different.png";
		expect(call.arguments.path).toBe("image.png");
		expect(isCursorExecResolved(call)).toBe(true);
		expect(getStreamingPartialJson(call)).toBe(partialJson);
		expect(getContextHistoryIndex(source)).toBe(7);
		expect(image.data).toBe(ref);
	});

	it(`leaves blob-free ${mode} input untouched even when its ordinary state cannot be cloned`, async () => {
		using dir = TempDir.createSync("@detached-no-blobs-");
		const store = new BlobStore(dir.join("cache"), fileBlobTier(new Map()));
		const run = () => 3;
		const message = { role: "user" as const, content: "no images", timestamp: 1, run };
		const retained = [message];

		const replayed = await resolve(retained, store);

		expect(replayed).toBe(retained);
		expect(replayed[0]).toBe(message);
		expect(replayed[0]?.run).toBe(run);
		expect(run()).toBe(3);
	});

	it(`materializes a detached ${mode} image beside JSON nested 50,000 levels`, async () => {
		using dir = TempDir.createSync("@detached-deep-json-");
		const { bytes, store, image } = await imageFixture(dir);
		const ref = image.data;
		const tag = Symbol("deep-state");
		const state = { parse: () => 3 };
		const bottom = { leaf: "bottom", [tag]: state };
		const deep = nestedChain(bottom);
		const source = imageResult(image, { deep });
		const [copy] = await resolve([source], store);
		if (!copy) throw new Error("Expected the detached image message");

		expect(copy.content[0]?.data).toBe(bytes.toString("base64"));
		const copied = nestingOf(copy.details.deep);
		expect(copied.levels).toBe(DEEP_LEVELS);
		if (typeof copied.bottom !== "object" || copied.bottom === null) throw new Error("Expected the deep JSON leaf");
		expect(Reflect.get(copied.bottom, "leaf")).toBe("bottom");
		expect(Reflect.get(copied.bottom, tag)).toBe(state);
		Reflect.set(copied.bottom, "leaf", "changed");
		expect(bottom.leaf).toBe("bottom");
		expect(image.data).toBe(ref);
	});

	it(`rejects an uncloneable string-keyed function without changing retained ${mode} image data`, async () => {
		using dir = TempDir.createSync("@detached-uncloneable-");
		const { store, image } = await imageFixture(dir);
		const ref = image.data;
		const source = imageResult(image, { run: () => 3 });
		Object.freeze(image);

		await expect(resolve([source], store)).rejects.toMatchObject({ name: "DataCloneError" });

		expect(image.data).toBe(ref);
		expect(source.details.run()).toBe(3);
	});
}
