import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ShellFsFileType } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as connectionManager from "../../src/ssh/connection-manager";
import { listRemoteDir } from "../../src/ssh/file-transfer";
import { quotePosixArgument } from "../../src/utils/shell-quote";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

const target = { name: "directory-fixture", host: "fixture" };

/** Let a reader still waiting to open `fifo` (a transfer a cancel failed to stop) open it, read EOF and exit. */
async function releaseFifoReader(fifo: string): Promise<void> {
	// With no reader waiting, a non-blocking writer open fails (ENXIO): the passing case.
	const writer = await fs.open(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK).catch(() => undefined);
	await writer?.close();
}

// The fake remote is the local filesystem behind a POSIX shell.
describe.skipIf(process.platform === "win32")("SSH structured directory transport", () => {
	let dir: TempDir;
	let fixture: string;
	let onSpawn: (() => void) | undefined;
	let releaseRemote: (() => Promise<void>) | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("@ssh-directory-");
		fixture = dir.path();
		onSpawn = undefined;
		releaseRemote = undefined;
		fakeSshTransport(
			() => fixture,
			() => onSpawn?.(),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await releaseRemote?.();
		await dir.remove();
	});

	it("preserves newline, whitespace and metacharacter filenames as single typed entries", async () => {
		const files = ["two words.txt", "line\nbreak.txt", "quote' #?% $.txt", ".hidden"];
		await fs.mkdir(path.join(fixture, "sub directory"));
		for (const name of files) {
			await Bun.write(path.join(fixture, name), "text\n");
		}
		await fs.symlink(path.join(fixture, "sub directory"), path.join(fixture, "link"));
		const entries = await listRemoteDir(target, fixture);
		expect(entries).toContainEqual({ name: "sub directory", fileType: ShellFsFileType.Dir });
		expect(entries).toContainEqual({ name: "link", fileType: ShellFsFileType.Symlink });
		for (const name of files) {
			expect(entries).toContainEqual({ name, fileType: ShellFsFileType.File });
		}
		expect(entries).toHaveLength(6);
	});

	it.each([
		["head -c 1048577 /dev/zero", /directory listing.*1 MiB/i],
		["printf 'file\\000unterminated'", /(?:invalid|malformed) directory/i],
		["printf 'SSH transport disconnected' >&2; exit 255", /SSH transport disconnected/],
	] as const)("rejects invalid directory responses from %s", async (command, error) => {
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue(["--fixture", command]);
		await expect(listRemoteDir(target, fixture)).rejects.toThrow(error);
	});

	it("rejects a missing directory instead of returning an empty listing", async () => {
		await expect(listRemoteDir(target, `${fixture}/missing`)).rejects.toThrow(/No such file|can't cd|cannot cd/i);
	});

	it("cancels an in-flight directory transfer without returning a partial listing", async () => {
		// The remote command stays in flight until it is cancelled: it waits to open a FIFO
		// nothing writes. `exec` makes it the one process holding the transport's stdout, as
		// ssh is. Forked by the fake's `sh -c` instead, it could start between the kill's look
		// at the shell's children and the shell's signal, outlive the cancel, and hold the
		// listing open.
		const hold = path.join(fixture, "hold.fifo");
		expect(Bun.spawnSync(["mkfifo", hold]).exitCode).toBe(0);
		releaseRemote = () => releaseFifoReader(hold);
		const controller = new AbortController();
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue([
			"--fixture",
			`exec cat ${quotePosixArgument(hold)}`,
		]);
		onSpawn = () => controller.abort(new Error("directory transfer cancelled"));
		// The caller's reason, not the transfer's own 30 s deadline, must end it.
		await expect(listRemoteDir(target, fixture, { signal: controller.signal })).rejects.toThrow(
			"directory transfer cancelled",
		);
	});
});
