// bun unseal.ts <upload body> <base64url key> <out.json>: opens a share blob ([12 B IV][AES-256-GCM(gzip(json))]) with
// the key of its link and writes what it holds: the header's session id, each entry's id, and which marker texts of
// the generated sessions it carries.
const [file, keyText, out] = process.argv.slice(2) as [string, string, string];
const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
const key = await crypto.subtle.importKey("raw", Buffer.from(keyText, "base64url"), "AES-GCM", false, ["decrypt"]);
const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, key, bytes.subarray(12)));
const text = new TextDecoder().decode(Bun.gunzipSync(plain));
const data = JSON.parse(text);
const entries: { id?: string; type?: string }[] = data.entries ?? [];
await Bun.write(
	out,
	JSON.stringify({
		headerId: data.header?.id ?? null,
		entries: entries.length,
		ids: entries.map(entry => entry.id ?? null),
		types: entries.reduce<Record<string, number>>((acc, entry) => {
			acc[entry.type ?? "?"] = (acc[entry.type ?? "?"] ?? 0) + 1;
			return acc;
		}, {}),
		jsonBytes: text.length,
		markers: {
			beforeCompaction: text.includes("first request, before the compaction"),
			afterCompaction: text.includes("a request after the compaction"),
		},
	}),
);
