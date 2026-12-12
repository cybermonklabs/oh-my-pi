import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { probeErrorMessage } from "./evidence";
import type { ProbeRecord } from "./write-control";

/** Read-only IPC: the stimulus still enters exclusively through the real PTY. */
export function observeComposerInput(ui: ExtensionUIContext, expected: string, record: ProbeRecord): () => void {
	let reading = false;
	const receive = (message: unknown) => {
		if (
			reading ||
			typeof message !== "object" ||
			message === null ||
			!("type" in message) ||
			message.type !== "probe_read_editor"
		) {
			return;
		}
		reading = true;
		void (async () => {
			const deadline = performance.now() + 5_000;
			let actual = ui.getEditorText();
			while (actual !== expected) {
				if (performance.now() >= deadline)
					throw new Error(`PTY text never reached the composer: ${JSON.stringify({ expected, actual })}`);
				await Bun.sleep(10);
				actual = ui.getEditorText();
			}
			record("composer_text_observed", { expected, actual });
			process.send?.({ type: "composer_text_observed", text: actual });
		})().catch(error => {
			const message = probeErrorMessage(error);
			record("fixture_error", { error: message });
			process.send?.({ type: "composer_error", error: message });
		});
	};
	process.on("message", receive);
	return () => process.off("message", receive);
}

interface LegacyTui {
	getFocused(): unknown;
	hasOverlay(): boolean;
}

/** The prior binary's widget factory receives its actual TUI, not a replacement editor. */
export async function observeLegacyComposer(ui: ExtensionUIContext, record: ProbeRecord): Promise<void> {
	// session_start must return before initialization can enable submission.
	await Bun.sleep(0);
	const key = "startup-probe-composer-observer";
	let tui: LegacyTui | undefined;
	let editor: { disableSubmit: boolean } | undefined;
	let observed: Record<string, unknown> = {
		interface: "actual prior-binary TUI via ctx.ui.setWidget; getFocused/hasOverlay and editor.disableSubmit",
		widgetObserved: false,
	};
	try {
		// extension-ui-controller calls this factory with the host TUI on the prior revision.
		ui.setWidget(key, host => {
			const candidate = host as unknown as Partial<LegacyTui>;
			if (typeof candidate.getFocused === "function" && typeof candidate.hasOverlay === "function") {
				tui = candidate as LegacyTui;
			}
			observed = { ...observed, widgetObserved: true, focusApiAvailable: tui !== undefined };
			return { render: () => [], invalidate: () => {} };
		});
		const deadline = performance.now() + 10_000;
		for (;;) {
			// tui.ts getFocused()/hasOverlay() report real focus and overlay state.
			const focused = tui?.getFocused();
			if (!editor && typeof focused === "object" && focused !== null && "disableSubmit" in focused) {
				if (typeof focused.disableSubmit === "boolean") editor = focused as { disableSubmit: boolean };
			}
			observed = {
				...observed,
				focusedEditor: editor !== undefined && focused === editor,
				overlay: tui?.hasOverlay() ?? null,
				disableSubmit: editor?.disableSubmit ?? null,
			};
			if (tui && editor && focused === editor && !tui.hasOverlay() && editor.disableSubmit === false) {
				record("composer_ready", observed);
				process.send?.({ type: "composer_ready", state: observed });
				return;
			}
			if (performance.now() >= deadline)
				throw new Error(`Actual composer never became submission-ready: ${JSON.stringify(observed)}`);
			await Bun.sleep(10);
		}
	} finally {
		ui.setWidget(key, undefined);
	}
}
