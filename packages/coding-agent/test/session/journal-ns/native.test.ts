import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NsDirectory, NsLease, nsIdentity } from "@oh-my-pi/pi-natives";

/** The second process: tries the gate or the lease once and prints `acquired` or `busy`. */
const CHILD = path.join(import.meta.dir, "..", "..", "fixtures", "journal-ns-native-child.ts");

async function tryInChild(mode: "gate" | "lease", target: string, windowsKey = ""): Promise<string> {
	const child = Bun.spawn([process.execPath, CHILD, mode, target, windowsKey], {
		cwd: path.resolve(import.meta.dir, "..", "..", ".."),
		env: { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`child exited ${exitCode}: ${stderr}`);
	return stdout.trim();
}

describe("journal-ns native primitives", () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-native-"));
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("identity strings equal fs.statSync bigint dev and ino", () => {
		const directory = NsDirectory.open(root);
		const stat = fs.statSync(root, { bigint: true });
		expect(directory.volume).toBe(String(stat.dev));
		expect(directory.fileId).toBe(String(stat.ino));
		directory.close();

		const file = path.join(root, "a.jsonl");
		fs.writeFileSync(file, "line\n");
		const fileStat = fs.statSync(file, { bigint: true });
		expect(nsIdentity(file, false)).toEqual({
			volume: String(fileStat.dev),
			fileId: String(fileStat.ino),
			kind: "file",
			nlink: 1,
			size: 5,
		});
		expect(nsIdentity(path.join(root, "absent.jsonl"), false)).toBeNull();
	});

	it("a child process cannot take a gate this process holds", async () => {
		const held = NsDirectory.open(root);
		expect(held.tryLockGate()).toBe(true);
		expect(await tryInChild("gate", root)).toBe("busy");
		held.unlockGate();
		expect(await tryInChild("gate", root)).toBe("acquired");
		held.close();
	});

	it("a child process cannot take a lease this process holds, and probe reports held", async () => {
		const record = path.join(root, "record");
		fs.writeFileSync(record, "");
		const windowsKey = `omp-ns-test-${process.pid}-${Date.now()}`;
		expect(NsLease.probe(record, windowsKey)).toBe("free");
		const lease = NsLease.openExisting(record, windowsKey);
		expect(lease.tryLock()).toBe(true);
		expect(NsLease.probe(record, windowsKey)).toBe("held");
		expect(await tryInChild("lease", record, windowsKey)).toBe("busy");
		lease.unlock();
		expect(NsLease.probe(record, windowsKey)).toBe("free");
		expect(await tryInChild("lease", record, windowsKey)).toBe("acquired");
		lease.close();
		expect(NsLease.probe(path.join(root, "absent"), windowsKey)).toBe("absent");
	});
});
