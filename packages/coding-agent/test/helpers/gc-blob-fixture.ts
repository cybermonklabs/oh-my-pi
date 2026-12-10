import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBlobsDir } from "@oh-my-pi/pi-utils";

export function hashFor(label: string): string {
	return new Bun.SHA256().update(label).digest("hex");
}

/** A local blob file of `label`, one day old and past the sweep's write grace. */
export async function agedBlob(root: string, label: string): Promise<string> {
	const blob = path.join(getBlobsDir(root), hashFor(label));
	await Bun.write(blob, label);
	const old = new Date(Date.now() - 86_400_000);
	await fs.utimes(blob, old, old);
	return blob;
}
