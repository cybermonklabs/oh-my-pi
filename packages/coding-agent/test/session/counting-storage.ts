import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

/** File storage that counts the bytes each read gives back, by resolved path. */
export class CountingStorage extends FileSessionStorage {
	readonly bytes = new Map<string, number>();

	#count(file: string, bytes: number): void {
		const key = path.resolve(file);
		this.bytes.set(key, (this.bytes.get(key) ?? 0) + bytes);
	}

	bytesOf(file: string): number {
		return this.bytes.get(path.resolve(file)) ?? 0;
	}

	override async readText(file: string, view?: "stored"): Promise<string> {
		const text = await super.readText(file, view);
		this.#count(file, Buffer.byteLength(text));
		return text;
	}

	override readTextSync(file: string): string {
		const text = super.readTextSync(file);
		this.#count(file, Buffer.byteLength(text));
		return text;
	}

	override readTextRangeSync(file: string, start: number, end: number): string {
		const text = super.readTextRangeSync(file, start, end);
		this.#count(file, Buffer.byteLength(text));
		return text;
	}

	override async readTextFrom(
		file: string,
		offset: number,
		maxBytes?: number,
	): Promise<{ text: string; size: number }> {
		const read = await super.readTextFrom(file, offset, maxBytes);
		this.#count(file, Buffer.byteLength(read.text));
		return read;
	}

	override async readTextSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom?: boolean,
	): Promise<[string, string]> {
		const slices = await super.readTextSlices(file, prefixBytes, suffixBytes, keepBom);
		this.#count(file, Buffer.byteLength(slices[0]) + Buffer.byteLength(slices[1]));
		return slices;
	}

	override async readStoredSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
	): ReturnType<FileSessionStorage["readStoredSlices"]> {
		const slices = await super.readStoredSlices(file, prefixBytes, suffixBytes);
		this.#count(file, Buffer.byteLength(slices[0]) + Buffer.byteLength(slices[1]));
		return slices;
	}

	override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
		const read = await super.readBytesRange(file, start, bytes);
		this.#count(file, read.byteLength);
		return read;
	}

	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		const chunks = super.readChunks(file, fromByte, view as "stored", maxBytes);
		const count = (bytes: number) => this.#count(file, bytes);
		return {
			async *[Symbol.asyncIterator]() {
				for await (const chunk of chunks) {
					count(chunk.byteLength);
					yield chunk;
				}
			},
		};
	}
}
