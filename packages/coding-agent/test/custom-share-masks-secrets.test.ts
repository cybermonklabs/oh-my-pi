import { beforeAll, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "./helpers/settings-test-state";

const HELD = "synthetic-environment-value-5521";
const PASTED = "synthetic-pasted-value-8834";
const SHOWN = `deploy with ${HELD} and ${PASTED}`;

beforeAll(() => initTheme());

/** The document embedded in an export. */
function embedded(html: string): SessionData {
	const encoded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
	if (!encoded) throw new Error("the export holds no session data");
	return JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
}

// If this regresses, a person's own share script uploads secrets that `/share` keeps out.
it("hands a custom share script a file without the held secrets, in the session and in its subagents", async () => {
	await using cleanup = new AsyncDisposableStack();
	const dir = cleanup.use(TempDir.createSync("@omp-custom-share-"));
	cleanup.defer(() => {
		vi.restoreAllMocks();
	});
	useAgentDir(cleanup, dir.join("agent"));
	const received = dir.join("received.html");
	await Bun.write(
		dir.join("agent", "share.ts"),
		`export default async html => { await Bun.write(${JSON.stringify(received)}, Bun.file(html)); return { message: "sent" }; };\n`,
	);
	vi.spyOn(storeMask, "processSessionStoreMasker").mockReturnValue(
		new storeMask.SessionStoreMasker({ env: () => ({ SERVICE_API_KEY: HELD }), agentDir: "/nonexistent/agent" }),
	);
	const manager = SessionManager.create(dir.path(), dir.join("sessions"));
	cleanup.defer(() => manager.close());
	manager.setStoreMasking({ enabled: () => true, agentDir: "/nonexistent/agent" });
	manager.appendMessage({ role: "user", content: SHOWN, timestamp: 1 });
	await manager.ensureOnDisk();
	const header = { type: "session", version: 3, id: "worker", timestamp: "2026-12-30T00:00:00.000Z", cwd: dir.path() };
	const message = {
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: header.timestamp,
		message: { role: "user", content: SHOWN, timestamp: 1 },
	};
	await Bun.write(
		path.join(manager.getSessionFile()!.replace(/\.jsonl$/, ""), "Worker.jsonl"),
		`${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
	);
	const status: string[] = [];
	const ctx = {
		commandSession: () => ({
			sessionManager: manager,
			settings: Settings.isolated(),
			obfuscator: new SecretObfuscator([{ type: "plain", content: PASTED }]),
		}),
		showEditorAreaDialog: () => ({ close: () => {} }),
		showStatus: (text: string) => status.push(text),
		showError: (text: string) => status.push(`error: ${text}`),
	} as unknown as InteractiveModeContext;

	await new CommandController(ctx).handleShareCommand();

	expect(status).toEqual(["sent"]);
	const data = embedded(await Bun.file(received).text());
	const texts = {
		session: JSON.stringify(data.entries),
		subagent: JSON.stringify(data.subSessions?.Worker?.entries),
		trace: JSON.stringify(data.trace),
	};
	const holds = (text: string) => ({ held: text.includes(HELD), pasted: text.includes(PASTED) });
	expect({
		session: holds(texts.session),
		subagent: holds(texts.subagent),
		trace: holds(texts.trace),
		marked: [texts.session, texts.subagent].map(text => text.includes("[REDACTED:env:SERVICE_API_KEY]")),
	}).toEqual({
		session: { held: false, pasted: false },
		subagent: { held: false, pasted: false },
		trace: { held: false, pasted: false },
		marked: [true, true],
	});
	expect(JSON.stringify(manager.getEntries())).toContain(SHOWN);
});
