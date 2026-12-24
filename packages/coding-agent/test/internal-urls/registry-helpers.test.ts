import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import {
	hasResolvableTranscript,
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
	sessionFilesFromDisk,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

function reset() {
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
}

beforeEach(reset);
afterEach(reset);

const live = { messages: [] } as unknown as AgentSession;

describe("hasResolvableTranscript", () => {
	it.each([
		["Live", "idle", live, null, true, "sub"],
		["Fresh", "running", null, null, true, "sub"],
		["Aborted", "aborted", null, null, false, "sub"],
		["Stale", "aborted", null, "/nonexistent/definitely/gone.jsonl", false, "sub"],
		["Advisor", "running", live, null, false, "advisor"],
	] as const)("reports transcript availability for %s", async (id, status, session, sessionFile, expected, kind) => {
		AgentRegistry.global().register({ id, displayName: id, kind, status, session, sessionFile });
		expect(await hasResolvableTranscript(id.toLowerCase())).toBe(expected);
	});

	it("reports a retained session as resolvable only while its file exists", async () => {
		await using dir = TempDir.createSync("@registry-helpers-");
		const sessionFile = dir.join("parked.jsonl");
		AgentRegistry.global().register({
			id: "Parked",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		expect(await hasResolvableTranscript("Parked")).toBe(false);
		await Bun.write(sessionFile, "{}\n");
		expect(await hasResolvableTranscript("Parked")).toBe(true);
	});

	it("finds unregistered agents only in registered artifacts dirs", async () => {
		await using dir = TempDir.createSync("@registry-helpers-");
		await Bun.write(dir.join("DiskOnly.jsonl"), "{}\n");
		expect(await hasResolvableTranscript("DiskOnly")).toBe(false);
		registerArtifactsDir(dir.path());
		expect(await hasResolvableTranscript("diskonly")).toBe(true);
	});
});

it.skipIf(process.platform === "win32")("invalidates directory snapshots that list transcript symlinks", async () => {
	using tmp = TempDir.createSync("@registry-helpers-symlink-");
	const dir = tmp.join("artifacts");
	const target = tmp.join("source", "Transcript.jsonl");
	const linked = tmp.join("artifacts", "Linked.jsonl");
	await Bun.write(tmp.join("artifacts", "Regular.jsonl"), "{}\n");
	await Bun.write(target, "{}\n");
	const storage = new FileSessionStorage();
	const regularSnapshot = storage.trackTranscriptDirectories();
	if (!regularSnapshot) throw new Error("Expected a file directory snapshot");
	await sessionFilesFromDisk(dir, { onlyPreferred: true, storage, directorySnapshot: regularSnapshot });
	expect(regularSnapshot.isCurrent()).toBe(true);

	await fs.symlink(target, linked);
	const linkedSnapshot = storage.trackTranscriptDirectories();
	if (!linkedSnapshot) throw new Error("Expected a file directory snapshot");
	const files = await sessionFilesFromDisk(dir, { onlyPreferred: true, storage, directorySnapshot: linkedSnapshot });
	expect(files.get("Linked")).toBe(linked);
	expect(linkedSnapshot.isCurrent()).toBe(false);
});
