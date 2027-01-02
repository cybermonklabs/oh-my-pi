import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { BlobStore, isBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry, SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile, resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastSessionTransfer, packSession, unpackSession } from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { getBlobsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

const IMAGE_DATA = Buffer.alloc(4096, 7).toString("base64");

const headerOf = (entries: FileEntry[]) => entries[0] as SessionHeader;

function userImage(entries: FileEntry[]): ImageContent | undefined {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string")
			continue;
		const image = entry.message.content.find((block): block is ImageContent => block.type === "image");
		if (image) return image;
	}
}

describe("omp session pack/unpack archive", () => {
	const dirs = useTempAgentDir("omp-session-transfer-");
	const cloudCwd = () => path.join(dirs.dir, "cloud", "project");

	/** Packs a laptop session (image turn, subagent transcript, tool artifact) and switches to the cloud agent dir. */
	async function packLaptopSession(): Promise<{ source: string; archive: string; id: string }> {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "what is in this screenshot?" },
				{ type: "image", data: IMAGE_DATA, mimeType: "image/png" },
			],
			timestamp: 1,
		});
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const source = session.getSessionFile()!;
		await session.close();
		const artifacts = source.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0-Explore.jsonl"), '{"type":"session","id":"sub","cwd":"/x"}\n');
		await Bun.write(path.join(artifacts, "1.bash.log"), "build output");
		const archive = path.join(dirs.dir, "out", "session.tar");
		expect((await packSession(source, archive)).missingBlobs).toEqual([]);
		fs.mkdirSync(cloudCwd(), { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		return { source, archive, id: session.getSessionId() };
	}

	/** Rewrites one archive member and returns the edited archive's path. */
	async function editArchive(archive: string, edit: (members: Map<string, Uint8Array>) => void): Promise<string> {
		const members = await readArchiveEntries({ path: archive, format: "tar" });
		edit(members);
		const edited = path.join(dirs.dir, "edited.tar");
		await writeArchive(edited, "tar", members);
		return edited;
	}

	it("lands in the target cwd with identical entries, rewritten cwd, artifacts, and hydratable images", async () => {
		const { source, archive } = await packLaptopSession();
		const result = await unpackSession(archive, { cwd: cloudCwd() });

		expect(result.mode).toBe("created");
		expect(path.dirname(result.sessionFile)).toBe(SessionManager.getDefaultSessionDir(cloudCwd()));
		const before = await loadEntriesFromFile(source);
		const after = await loadEntriesFromFile(result.sessionFile);
		expect(headerOf(after).id).toBe(headerOf(before).id);
		expect(headerOf(after).cwd).toBe(path.resolve(cloudCwd()));
		expect(after.slice(1, -1)).toEqual(before.slice(1));
		expect(after.at(-1)).toMatchObject({ type: "custom_message", display: true });
		expect(lastSessionTransfer(after)).toEqual({
			kind: "arrived",
			fromCwd: path.resolve(dirs.cwd),
			cwd: path.resolve(cloudCwd()),
		});

		const artifacts = result.sessionFile.slice(0, -".jsonl".length);
		expect(await Bun.file(path.join(artifacts, "1.bash.log")).text()).toBe("build output");
		expect(await Bun.file(path.join(artifacts, "0-Explore.jsonl")).text()).toContain('"id":"sub"');

		// The journal keeps a blob ref; the bytes come from this machine's blob store.
		expect(isBlobRef(userImage(after)?.data ?? "")).toBe(true);
		await resolveBlobRefsInEntries(after, new BlobStore(getBlobsDir()));
		expect(userImage(after)?.data).toBe(IMAGE_DATA);
	});

	it("rejects a tampered blob before writing anything", async () => {
		const { archive, id } = await packLaptopSession();
		let blobName = "";
		const tampered = await editArchive(archive, members => {
			blobName = [...members.keys()].find(name => name.startsWith("blobs/"))!;
			const bytes = new Uint8Array(members.get(blobName)!);
			bytes[0] ^= 0xff;
			members.set(blobName, bytes);
		});

		await expect(unpackSession(tampered, { cwd: cloudCwd() })).rejects.toThrow(/sha256/);
		expect(await findSessionFiles(id)).toEqual([]);
		expect(await new BlobStore(getBlobsDir()).has(blobName.slice("blobs/".length))).toBe(false);
	});

	it("rejects an archive from a newer format version", async () => {
		const { archive, id } = await packLaptopSession();
		const future = await editArchive(archive, members => {
			const manifest = JSON.parse(new TextDecoder().decode(members.get("manifest.json")));
			members.set("manifest.json", new TextEncoder().encode(JSON.stringify({ ...manifest, version: 2 })));
		});

		await expect(unpackSession(future, { cwd: cloudCwd() })).rejects.toThrow(/version 2/);
		expect(await findSessionFiles(id)).toEqual([]);
	});

	/** A blob of `label` in this machine's blob store; its hash. */
	async function localBlob(label: string): Promise<string> {
		return (await new BlobStore(getBlobsDir()).put(Buffer.from(label))).hash;
	}

	/**
	 * Packs a session written straight to its file, whose user turn is `text` with each `@name@` in it replaced, in the
	 * JSON text, by `spelled[name]`; the hashes of the archive's blob members, and the ones pack reported missing.
	 */
	async function packedBlobs(
		id: string,
		text: string,
		spelled: Record<string, string> = {},
	): Promise<{ packed: string[]; missing: string[] }> {
		const file = path.join(dirs.dir, "direct", `2026-12-05T00-00-00-000Z_${id}.jsonl`);
		const lines = [
			JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: dirs.cwd }),
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-12-05T00:00:01.000Z",
				message: { role: "user", content: text, timestamp: 1 },
			}),
		];
		const journal = `${lines.join("\n")}\n`.replace(/@(\w+)@/g, (whole, name: string) => spelled[name] ?? whole);
		await Bun.write(file, journal);
		const archive = path.join(dirs.dir, "out", `${id}.tar`);
		const { missingBlobs } = await packSession(file, archive);
		const members = await readArchiveEntries({ path: archive, format: "tar" });
		const packed = [...members.keys()].filter(name => name.startsWith("blobs/")).map(name => name.slice(6));
		return { packed: packed.sort(), missing: missingBlobs };
	}

	// The first reference's last hex digit is the `b` that starts the second one, and a load reads a reference after
	// JSON decoding (`\u0062lob:sha256:…`): the archive carries each blob the session names.
	it("packs the blobs of a chained pair of references and of a reference a JSON escape spells", async () => {
		let seed = 0;
		while (!new Bun.SHA256().update(`head ${seed}`).digest("hex").endsWith("b")) seed++;
		const [head, next, escaped] = [
			await localBlob(`head ${seed}`),
			await localBlob("next"),
			await localBlob("escaped"),
		];
		const text = `see blob:sha256:${head.slice(0, 63)}blob:sha256:${next} and @escaped@`;
		// The premise: a rule that consumes each reference it finds reads the head, whose last digit is the `b` of the
		// second reference, and so misses the second.
		const consumed = [...text.matchAll(/blob:sha256:([0-9a-f]{64})/g)].map(match => match[1]);
		expect(consumed).toEqual([head]);

		const result = await packedBlobs("chained", text, { escaped: `\\u0062lob:sha256:${escaped}` });

		expect(result).toEqual({ packed: [head, next, escaped].sort(), missing: [] });
	});

	// Control: two references apart, which every rule finds, and a literal backslash before `u0062` (`\\u0062` in the
	// JSON), which names no blob.
	it("packs the blobs of two plain references, and none a literal backslash only seems to name", async () => {
		const [first, second] = [await localBlob("plain-a"), await localBlob("plain-b")];
		const literal = await localBlob("literal");
		const text = `see blob:sha256:${first} and blob:sha256:${second}, not @literal@`;

		const result = await packedBlobs("plain", text, { literal: `\\\\u0062lob:sha256:${literal}` });

		expect(result).toEqual({ packed: [first, second].sort(), missing: [] });
	});
});
