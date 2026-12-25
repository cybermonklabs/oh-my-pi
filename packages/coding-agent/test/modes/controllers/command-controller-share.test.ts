import { beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getCustomSharePath } from "@oh-my-pi/pi-coding-agent/export/custom-share";
import type { SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import * as shareExport from "@oh-my-pi/pi-coding-agent/export/share";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../../helpers/settings-test-state";
import { deterministic, FullReadStorage, generateEveryKindSession, user } from "../../session/resume-tail-fixture";

const IV_LENGTH = 12;

/** Mirror of share-loader.js: AES-GCM open + gunzip + parse. */
async function open(key: CryptoKey, sealed: Uint8Array<ArrayBuffer>): Promise<SessionData> {
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: sealed.subarray(0, IV_LENGTH) },
		key,
		sealed.subarray(IV_LENGTH),
	);
	return JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(plain))));
}

/** A share server on a free port that keeps the last upload, and settings that send `/share` to it as one blob. */
function shareServer() {
	const received: { upload?: Uint8Array<ArrayBuffer> } = {};
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			received.upload = new Uint8Array(await req.arrayBuffer());
			return Response.json({ id: "tui-share-upload" });
		},
	});
	const settings = Settings.isolated({
		"share.serverUrl": `http://localhost:${server.port}`,
		"share.store": "blob",
	});
	return { server, settings, received };
}

/** A `CommandController` of a TUI on `sessionManager`'s session, and what its `/share` shows and exports. */
function shareController(sessionManager: SessionManager, settings: Settings) {
	const statuses: string[] = [];
	const showError = vi.fn();
	const showWarning = vi.fn();
	const session = { sessionManager, exportToHtml: AgentSession.prototype.exportToHtml };
	const exportToHtml = vi.spyOn(session, "exportToHtml");
	const ui = {
		setFocus: vi.fn((_focused: { handleInput(data: string): void }) => {}),
		requestRender: vi.fn(),
		requestComponentRender: vi.fn(),
	};
	const editorContainer = { clear: vi.fn(), addChild: vi.fn() };
	const editor = {};
	const ctx = {
		session,
		settings,
		ui,
		editorContainer,
		editor,
		showStatus: (message: string) => statuses.push(message),
		showError,
		showWarning,
	} as unknown as InteractiveModeContext;
	const controller = new CommandController(ctx);
	vi.spyOn(controller, "openInBrowser").mockImplementation(() => {});
	/** Presses Esc on what holds the focus: while `/share` runs, its "Sharing session..." loader. */
	const pressEscape = () => ui.setFocus.mock.calls.at(-1)![0].handleInput("\x1b");
	/** How many times `/share` put the editor back in place of its loader. */
	const editorRestores = () => editorContainer.addChild.mock.calls.filter(([child]) => child === editor).length;
	return { controller, statuses, showError, showWarning, exportToHtml, pressEscape, editorRestores };
}

/**
 * The TUI's `/share` of a session opened from its newest compaction, with `whileRead` run while the
 * entries before the cut are read; `pressEscape` presses Esc on the "Sharing session..." loader.
 */
async function shareWhileReading(
	dir: string,
	settings: Settings,
	whileRead: (partial: SessionManager, pressEscape: () => void) => unknown,
) {
	const undo = deterministic();
	const fixture = await generateEveryKindSession(dir);
	undo();
	const partial = await SessionManager.open(fixture.file, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		const read = Promise.withResolvers<void>();
		const readStarted = Promise.withResolvers<void>();
		const loadHistory = partial.loadHistory.bind(partial);
		vi.spyOn(partial, "loadHistory").mockImplementation(async reason => {
			readStarted.resolve();
			await read.promise;
			return loadHistory(reason);
		});
		const tui = shareController(partial, settings);

		const running = tui.controller.handleShareCommand();
		await readStarted.promise;
		await whileRead(partial, tui.pressEscape);
		read.resolve();
		await running;
		return tui;
	} finally {
		await partial.close();
	}
}

/** {@link shareWhileReading}, whose session manager switches to another session while the entries are read. */
async function shareAcrossSwitch(dir: string, settings: Settings) {
	const other = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	other.appendMessage(user("a prompt of another session"));
	await other.ensureOnDisk();
	const otherFile = other.getSessionFile()!;
	await other.close();
	return shareWhileReading(dir, settings, partial => partial.setSessionFile(otherFile));
}

/** A custom share script in a fresh agent dir; its upload copies the HTML export it is handed to the returned path. */
async function customShareScript(cleanup: AsyncDisposableStack, dir: TempDir): Promise<string> {
	useAgentDir(cleanup, dir.join("agent"));
	const uploaded = dir.join("agent", "uploaded.html");
	await Bun.write(
		dir.join("agent", "share.ts"),
		`export default async (htmlPath: string) => {
	await Bun.write(${JSON.stringify(uploaded)}, Bun.file(htmlPath));
	return "https://share.invalid/custom";
};
`,
	);
	expect(getCustomSharePath()).toBe(dir.join("agent", "share.ts"));
	return uploaded;
}

beforeAll(() => {
	initTheme();
});

describe("CommandController /share", () => {
	it("uploads a session opened from its newest compaction as a full open's", async () => {
		using dir = TempDir.createSync("@omp-tui-share-partial-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const { server, settings, received } = shareServer();
		// What the TUI's default `/share` uploads: the encrypted snapshot, its key in the link it shows.
		const share = async (sessionManager: SessionManager): Promise<SessionData> => {
			received.upload = undefined;
			const { controller, statuses, showError } = shareController(sessionManager, settings);
			await controller.handleShareCommand();
			expect(showError.mock.calls).toEqual([]);
			expect(statuses).toEqual([expect.stringMatching(/^Share URL: \S+#\S+$/)]);
			if (!received.upload) throw new Error("Share server received no upload");
			const key = await crypto.subtle.importKey(
				"raw",
				Buffer.from(statuses[0]!.split("#")[1]!, "base64url"),
				"AES-GCM",
				false,
				["decrypt"],
			);
			return open(key, received.upload);
		};
		try {
			const full = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
				suppressBreadcrumb: true,
			});
			let expected: SessionData;
			try {
				expected = await share(full);
			} finally {
				await full.close();
			}
			expect(expected.entries.some(entry => entry.id === fixture.olderRequest)).toBe(true);

			await Bun.write(fixture.file, bytes);
			const partial = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				expect(partial.isHistoryLoaded()).toBe(false);
				const fences = SessionManager.historyFenceHits.total;
				expect(await share(partial)).toEqual(expected);
				expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			} finally {
				await partial.close();
			}
		} finally {
			server.stop(true);
		}
	}, 120_000);

	it("uploads nothing when the session changes while the older entries are read", async () => {
		using dir = TempDir.createSync("@omp-tui-share-switch-");
		const { server, settings, received } = shareServer();
		try {
			const { statuses, showError, showWarning } = await shareAcrossSwitch(dir.path(), settings);

			expect(received.upload).toBeUndefined();
			expect(statuses).toEqual([]);
			expect(showError).not.toHaveBeenCalled();
			expect(showWarning).toHaveBeenCalledWith(
				"The session changed while its older entries were read; /share did nothing.",
			);
		} finally {
			server.stop(true);
		}
	}, 120_000);

	it("runs no custom share script when the session changes while the older entries are read", async () => {
		using dir = TempDir.createSync("@omp-tui-share-custom-switch-");
		await using cleanup = new AsyncDisposableStack();
		const uploaded = await customShareScript(cleanup, dir);

		const { statuses, showError, showWarning, exportToHtml } = await shareAcrossSwitch(
			dir.path(),
			Settings.isolated(),
		);

		expect(await Bun.file(uploaded).exists()).toBe(false);
		expect(exportToHtml).not.toHaveBeenCalled();
		expect(statuses).toEqual([]);
		expect(showError).not.toHaveBeenCalled();
		expect(showWarning).toHaveBeenCalledWith(
			"The session changed while its older entries were read; /share did nothing.",
		);
	}, 120_000);

	it("uploads nothing when the share is cancelled while the older entries are read", async () => {
		using dir = TempDir.createSync("@omp-tui-share-abort-");
		const { server, settings, received } = shareServer();
		const shareSession = vi.spyOn(shareExport, "shareSession");
		try {
			const { statuses, showError, showWarning, exportToHtml, editorRestores } = await shareWhileReading(
				dir.path(),
				settings,
				(_, pressEscape) => pressEscape(),
			);

			expect(received.upload).toBeUndefined();
			expect(shareSession).not.toHaveBeenCalled();
			expect(exportToHtml).not.toHaveBeenCalled();
			expect(statuses).toEqual(["Share cancelled"]);
			expect(editorRestores()).toBe(1);
			expect(showError).not.toHaveBeenCalled();
			expect(showWarning).not.toHaveBeenCalled();
		} finally {
			shareSession.mockRestore();
			server.stop(true);
		}
	}, 120_000);

	it("runs no custom share script when the share is cancelled while the older entries are read", async () => {
		using dir = TempDir.createSync("@omp-tui-share-custom-abort-");
		await using cleanup = new AsyncDisposableStack();
		const uploaded = await customShareScript(cleanup, dir);

		const { statuses, showError, showWarning, exportToHtml, editorRestores } = await shareWhileReading(
			dir.path(),
			Settings.isolated(),
			(_, pressEscape) => pressEscape(),
		);

		expect(await Bun.file(uploaded).exists()).toBe(false);
		expect(exportToHtml).not.toHaveBeenCalled();
		expect(statuses).toEqual(["Share cancelled"]);
		expect(editorRestores()).toBe(1);
		expect(showError).not.toHaveBeenCalled();
		expect(showWarning).not.toHaveBeenCalled();
	}, 120_000);

	it("runs no custom share script when the share is cancelled while the export is written", async () => {
		using dir = TempDir.createSync("@omp-tui-share-custom-export-abort-");
		await using cleanup = new AsyncDisposableStack();
		const uploaded = await customShareScript(cleanup, dir);
		const sessionManager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanup.defer(() => sessionManager.close());
		sessionManager.appendMessage(user("a prompt to share"));
		await sessionManager.ensureOnDisk();
		expect(sessionManager.isHistoryLoaded()).toBe(true);
		const { controller, statuses, showError, showWarning, exportToHtml, pressEscape, editorRestores } =
			shareController(sessionManager, Settings.isolated());
		// The Esc lands after the export wrote its page, before the export returns.
		const exported: string[] = [];
		exportToHtml.mockImplementation(async function (this: unknown, outputPath?: string) {
			const written = await AgentSession.prototype.exportToHtml.call(this, outputPath);
			exported.push(written);
			pressEscape();
			return written;
		});

		await controller.handleShareCommand();

		expect(await Bun.file(uploaded).exists()).toBe(false);
		expect(exported).toHaveLength(1);
		expect(await Bun.file(exported[0]!).exists()).toBe(false);
		expect(statuses).toEqual(["Share cancelled"]);
		expect(editorRestores()).toBe(1);
		expect(showError).not.toHaveBeenCalled();
		expect(showWarning).not.toHaveBeenCalled();
	}, 120_000);

	it("uploads nothing when the share is cancelled while the snapshot is sealed", async () => {
		using dir = TempDir.createSync("@omp-tui-share-seal-abort-");
		await using cleanup = new AsyncDisposableStack();
		const { server, settings, received } = shareServer();
		cleanup.defer(() => server.stop(true));
		const sessionManager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanup.defer(() => sessionManager.close());
		sessionManager.appendMessage(user("a prompt to share"));
		await sessionManager.ensureOnDisk();
		expect(sessionManager.isHistoryLoaded()).toBe(true);
		const { controller, statuses, showError, showWarning, pressEscape, editorRestores } = shareController(
			sessionManager,
			settings,
		);
		// The Esc lands while the snapshot is sealed: after the seal starts, before it returns.
		const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
		const seal = vi.spyOn(crypto.subtle, "encrypt").mockImplementation((algorithm, key, data) => {
			pressEscape();
			return encrypt(algorithm, key, data);
		});
		cleanup.defer(() => seal.mockRestore());

		await controller.handleShareCommand();

		expect(received.upload).toBeUndefined();
		expect(seal).toHaveBeenCalledTimes(1);
		expect(statuses).toEqual(["Share cancelled"]);
		expect(editorRestores()).toBe(1);
		expect(showError).not.toHaveBeenCalled();
		expect(showWarning).not.toHaveBeenCalled();
	}, 120_000);
});
