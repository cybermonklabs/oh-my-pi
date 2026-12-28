import { scheduler } from "node:timers/promises";

const payload = Uint8Array.of(123, 125);
const compressed = Bun.zstdCompressSync(payload);

function body() {
	return new Blob([payload], { type: "application/json" }).stream();
}

export const finiteStarts = {
	"Bun.build": () => Bun.build({ entrypoints: [import.meta.path], external: ["*"] }),
	"Bun.connect": async () => {
		const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		try {
			const client = await Bun.connect({ hostname: "127.0.0.1", port: server.port, socket: { data() {} } });
			client.terminate();
		} finally {
			server.stop(true);
		}
	},
	"Bun.readableStreamToArray": () => Bun.readableStreamToArray(body()),
	"Bun.readableStreamToArrayBuffer": () => Bun.readableStreamToArrayBuffer(body()),
	"Bun.readableStreamToBlob": () => Bun.readableStreamToBlob(body()),
	"Bun.readableStreamToBytes": () => Bun.readableStreamToBytes(body()),
	"Bun.readableStreamToFormData": () => {
		const form = new Blob(['--test\r\nContent-Disposition: form-data; name="name"\r\n\r\nvalue\r\n--test--\r\n']);
		return Bun.readableStreamToFormData(form.stream(), "test");
	},
	"Bun.readableStreamToJSON": () => Bun.readableStreamToJSON(body()),
	"Bun.readableStreamToText": () => Bun.readableStreamToText(body()),
	"Bun.resolve": () => Bun.resolve("./pending-work-finite-starts.ts", import.meta.dir),
	"Bun.udpSocket": async () => (await Bun.udpSocket({ hostname: "127.0.0.1" })).close(),
	"Bun.zstdCompress": () => Bun.zstdCompress(payload),
	"Bun.zstdDecompress": () => Bun.zstdDecompress(compressed),
	"scheduler.yield": () => scheduler.yield(),
};
