import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import { stripVTControlCharacters } from "node:util";
import { createCustomMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import { LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE } from "@oh-my-pi/pi-tui/chat/messages";
import { messageBlock, PresentedBlock, setTranscriptPresenters } from "@oh-my-pi/pi-tui/chat/transcript-presentation";
import { LateDiagnosticsMessageComponent } from "@oh-my-pi/pi-tui/chat/late-diagnostics-message";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { diagnosticsSection } from "@oh-my-pi/pi-tui/tools/native-view";

const darkTheme = await getThemeByName("dark");

function plain(component: LateDiagnosticsMessageComponent): string {
	return stripVTControlCharacters(component.render(120).join("\n"));
}

describe("LateDiagnosticsMessageComponent", () => {
	beforeEach(() => {
		if (!darkTheme) throw new Error("Failed to load dark theme");
		setThemeInstance(darkTheme);
	});

	it("renders late diagnostics through the shared tree renderer", () => {
		const component = new LateDiagnosticsMessageComponent([
			{
				path: "/abs/packages/coding-agent/src/foo.ts",
				summary: "1 error(s)",
				errored: true,
				messages: [
					"packages/coding-agent/src/foo.ts:7804:14 [error] [typescript] Type 'string' is not assignable to type 'number'. (2322)",
				],
			},
		]);

		const text = plain(component);
		expect(text).toContain("Late diagnostics");
		expect(text).toContain("1 error(s)");
		// File grouped as its own tree node...
		expect(text).toContain("packages/coding-agent/src/foo.ts");
		// ...and the diagnostic on a separate row with parsed location + message.
		expect(text).toContain(":7804:14");
		expect(text).toContain("Type 'string' is not assignable to type 'number'.");
		// The shared renderer folds severity/source into icons, so the raw inline
		// `[error]`/`[typescript]` markers of the old flat format must be gone.
		expect(text).not.toContain("[error]");
		expect(text).not.toContain("[typescript]");
	});

	it("caps collapsed output and reveals the rest when expanded", () => {
		const messages = Array.from(
			{ length: 8 },
			(_, i) => `src/foo.ts:${i + 1}:1 [error] [typescript] err ${i + 1} (2322)`,
		);
		const component = new LateDiagnosticsMessageComponent([
			{ path: "/abs/src/foo.ts", summary: "8 error(s)", errored: true, messages },
		]);

		const collapsed = plain(component);
		expect(collapsed).toContain("err 1");
		expect(collapsed).not.toContain("err 8");
		expect(collapsed).toContain("more");

		component.setExpanded(true);
		const expanded = plain(component);
		expect(expanded).toContain("err 8");
		expect(expanded).not.toContain("more");
	});

	it("groups multiple files under a single header", () => {
		const component = new LateDiagnosticsMessageComponent([
			{
				path: "/abs/a.ts",
				summary: "1 error(s)",
				errored: true,
				messages: ["a.ts:1:1 [error] [typescript] bad a (2322)"],
			},
			{
				path: "/abs/b.ts",
				summary: "1 warning(s)",
				errored: false,
				messages: ["b.ts:2:2 [warning] [typescript] bad b (2322)"],
			},
		]);

		const text = plain(component);
		expect(text.match(/Late diagnostics/g)?.length).toBe(1);
		expect(text).toContain("a.ts");
		expect(text).toContain("b.ts");
		expect(text).toContain("bad a");
		expect(text).toContain("bad b");
	});

	it("renders nothing when no diagnostics are present", () => {
		const component = new LateDiagnosticsMessageComponent([
			{ path: "/abs/empty.ts", summary: "", errored: false, messages: [] },
		]);
		expect(plain(component).trim()).toBe("");
	});

	it("hides and restores diagnostics without discarding the rendered block", () => {
		const component = new LateDiagnosticsMessageComponent([
			{
				path: "/abs/src/foo.ts",
				summary: "1 error(s)",
				errored: true,
				messages: ["src/foo.ts:1:1 [error] [typescript] bad (2322)"],
			},
		]);

		expect(plain(component)).toContain("Late diagnostics");
		component.setToolActivityVisible(false);
		expect(plain(component)).toBe("");
		component.setToolActivityVisible(true);
		expect(plain(component)).toContain("Late diagnostics");
	});

	it("shows a failed server's reason even when late diagnostics contain no findings", () => {
		const component = new LateDiagnosticsMessageComponent([
			{
				path: "/project/target.ts",
				summary: "diagnostics incomplete: biome: native was killed",
				messages: [],
				errored: false,
				incomplete: [{ server: "biome", reason: "native was killed" }],
			},
		]);
		expect(plain(component)).toContain("biome");
		expect(plain(component)).toContain("native was killed");
	});

	it("shows a home path in an incomplete reason as ~ in every diagnostics display", () => {
		const home = spyOn(os, "homedir").mockReturnValue("/home/alice");
		setTranscriptPresenters([() => "compact"]);
		try {
			const reason = "Biome executable not found for /home/alice/project: biome";
			const file = {
				path: "/home/alice/project/a.ts",
				summary: `diagnostics incomplete: biome: ${reason}`,
				messages: [],
				errored: false,
				incomplete: [{ server: "biome", reason }],
			};
			const files = [file];
			const late = new LateDiagnosticsMessageComponent(files);
			const message = createCustomMessage(LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE, "", true, { files }, "2026-01-01");
			const compact = new PresentedBlock(new LateDiagnosticsMessageComponent(files), messageBlock(message));
			try {
				const surfaces = {
					tree: plain(late),
					lateCard: JSON.stringify(late.describe()),
					compactHeader: stripVTControlCharacters(compact.render(160).join("\n")),
					mutationCard: JSON.stringify(diagnosticsSection(file)),
				};
				for (const [surface, text] of Object.entries(surfaces)) {
					expect({
						surface,
						shortened: text.includes("for ~/project: biome"),
						leaked: text.includes("/home/alice"),
					}).toEqual({ surface, shortened: true, leaked: false });
				}
			} finally {
				compact.dispose();
			}
		} finally {
			setTranscriptPresenters([]);
			home.mockRestore();
		}
	});

	it.each(["unreported", "incomplete"] as const)(
		"labels compact late diagnostics as incomplete for %s servers without findings",
		status => {
			setTranscriptPresenters([() => "compact"]);
			try {
				for (const summary of ["", "test-lsp did not finish"]) {
					const files = [
						{
							path: "/project/target.ts",
							summary,
							messages: [],
							errored: false,
							...(status === "unreported"
								? { unreported: ["test-lsp"] }
								: { incomplete: [{ server: "test-lsp", reason: "cancelled" }] }),
						},
					];
					const message = createCustomMessage(LSP_LATE_DIAGNOSTIC_MESSAGE_TYPE, "", true, { files }, "2026-01-01");
					const component = new PresentedBlock(new LateDiagnosticsMessageComponent(files), messageBlock(message));
					try {
						const text = stripVTControlCharacters(component.render(160).join("\n"));
						expect(text).toContain("diagnostics incomplete");
						expect(text).not.toContain("0 diagnostics");
						if (summary) expect(text).toContain(`diagnostics incomplete · ${summary}`);
					} finally {
						component.dispose();
					}
				}
			} finally {
				setTranscriptPresenters([]);
			}
		},
	);
});
