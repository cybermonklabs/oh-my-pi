import * as fs from "node:fs/promises";
import type { SessionBlobTier } from "@oh-my-pi/pi-coding-agent/session/blob-store";

export function fileBlobTier(files: ReadonlyMap<string, string>, buffered = false): SessionBlobTier {
	const tier: SessionBlobTier = {
		store() {},
		async sizes(hashes) {
			const sizes = new Map<string, number>();
			for (const hash of hashes) {
				const file = files.get(hash);
				if (file !== undefined) sizes.set(hash, (await fs.stat(file)).size);
			}
			return sizes;
		},
		async read(hashes, visit) {
			for (const hash of hashes) {
				const file = files.get(hash);
				if (file !== undefined) await visit(hash, await fs.readFile(file));
			}
		},
		async repair() {
			return 0;
		},
		async reference() {},
		async sweep() {
			return { candidates: 0, deleted: 0, bytes: 0 };
		},
	};
	if (!buffered) {
		tier.readToFile = async (hash, destination) => {
			const file = files.get(hash);
			if (file === undefined) throw new Error(`Missing fixture blob: ${hash}`);
			await fs.copyFile(file, destination);
			return (await fs.stat(destination)).size;
		};
	}
	return tier;
}
