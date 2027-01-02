import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	hasResolvableTranscript,
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { queuePersistedScan } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { sessionJsonl } from "../helpers/ucodingagen8";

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
		await using dir = TempDir.createSync("registry-helpers-");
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

	it("finds unregistered agents only in registered artifacts dirs, by their exact name", async () => {
		await using dir = TempDir.createSync("registry-helpers-");
		await Bun.write(dir.join("DiskOnly.jsonl"), "{}\n");
		expect(await hasResolvableTranscript("DiskOnly")).toBe(false);
		registerArtifactsDir(dir.path());
		expect(await hasResolvableTranscript("DiskOnly")).toBe(true);
	});

	describe("while the roster scan of a stored tree never ends", () => {
		const root = "/sessions/A/first.jsonl";
		const storage = new MemorySessionStorage();
		storage.writeTextSync(root, sessionJsonl("root-a", []));
		storage.writeTextSync("/sessions/A/first/Scout.jsonl", sessionJsonl("scout", []));
		storage.writeTextSync("/sessions/A/first/Lead/Lead.Helper.jsonl", sessionJsonl("helper", []));
		const caller = { sessionFile: root, sessionStorage: storage };

		/** The answer of `call`, or "waited" when it takes longer than a spawn's hint may. A real timer: nothing else ends a wait for a scan that never ends. */
		const answerOf = (call: Promise<boolean>) => Promise.race([call, Bun.sleep(2_000).then(() => "waited" as const)]);

		it("answers from the registry and from one look for the name, without waiting for the scan", async () => {
			const registry = AgentRegistry.global();
			queuePersistedScan(registry, () => new Promise<void>(() => {}));
			registry.register({
				id: "Live",
				displayName: "Live",
				kind: "sub",
				status: "idle",
				session: live,
				sessionFile: "/sessions/A/first/Live.jsonl",
				sessionStorage: storage,
			});
			expect(await answerOf(hasResolvableTranscript("Live", caller))).toBe(true);
			expect(await answerOf(hasResolvableTranscript("Scout", caller))).toBe(true);
			expect(await answerOf(hasResolvableTranscript("Lead.Helper", caller))).toBe(true);
			expect(await answerOf(hasResolvableTranscript("Nobody", caller))).toBe(false);
		});

		it("starts no scan of the tree", async () => {
			const listing = spyOn(storage, "listFilesSync");
			try {
				expect(await answerOf(hasResolvableTranscript("Scout", caller))).toBe(true);
				expect(await answerOf(hasResolvableTranscript("Nobody", caller))).toBe(false);
				expect(listing).not.toHaveBeenCalled();
			} finally {
				listing.mockRestore();
			}
		});
	});
});
