import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolView } from "../src/tool-render/ToolView";

describe("ToolView xd:// dispatches", () => {
	it("renders successful execute-mode xdev writes as the inner generate_image tool", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="write"
				defaultOpen
				result={{
					content: [],
					details: {
						xdev: {
							tool: "generate_image",
							mode: "execute",
							args: { subject: "alpine lake" },
							inner: {
								images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
							},
						},
					},
				}}
			/>,
		);

		expect(html).toContain("xd://generate_image");
		expect(html).toContain("alpine lake");
		expect(html).toContain('src="data:image/png;base64,aW1hZ2U="');
	});

	it("renders xd://resolve apply cards from unwrapped inner details", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="write"
				defaultOpen
				result={{
					content: [{ type: "text", text: "Applied 1 replacement in 1 file." }],
					details: {
						xdev: {
							tool: "resolve",
							mode: "execute",
							args: { reason: "looks correct" },
							inner: {
								action: "apply",
								reason: "looks correct",
								sourceToolName: "ast_edit",
								label: "ast_edit: edit foo.ts",
							},
						},
					},
				}}
			/>,
		);

		expect(html).toContain("xd://resolve");
		expect(html).toContain("proposed → resolved");
		expect(html).toContain("tv-badge--ok");
		expect(html).toContain("ast_edit: edit foo.ts");
		// The historical args-only path once left the badge as a warn "?".
		expect(html).not.toContain('tv-badge--warn">?');
	});

	it("renders xd://reject discard cards with reject semantics", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="write"
				defaultOpen
				result={{
					content: [{ type: "text", text: "Discarded pending action." }],
					details: {
						xdev: {
							tool: "reject",
							mode: "execute",
							args: { reason: "not right" },
							inner: { action: "discard", reason: "not right", sourceToolName: "edit" },
						},
					},
				}}
			/>,
		);

		expect(html).toContain("xd://reject");
		expect(html).toContain("proposed → rejected");
		expect(html).toContain("tv-badge--warn");
		// Not the generic JSON dump.
		expect(html).not.toContain("tv-out-title");
	});

	it("defaults a running xd://reject to discard before details arrive", () => {
		const html = renderToStaticMarkup(<ToolView name="reject" defaultOpen running args={{ reason: "" }} />);

		expect(html).toContain("proposed → rejected");
	});

	it("renders xd://propose plan metadata from unwrapped inner details", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="write"
				defaultOpen
				result={{
					content: [{ type: "text", text: "Plan ready for review." }],
					details: {
						xdev: {
							tool: "propose",
							mode: "execute",
							args: { title: "ship it" },
							inner: { planFilePath: "local://ship-it-plan.md", title: "ship it", planExists: true },
						},
					},
				}}
			/>,
		);

		expect(html).toContain("xd://propose");
		expect(html).toContain("plan proposed");
		expect(html).toContain("local://ship-it-plan.md");
	});

	it("keeps historical top-level resolve cards working from args.action", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="resolve"
				defaultOpen
				args={{ action: "apply", reason: "ok" }}
				result={{ content: [], details: { sourceToolName: "ast_edit", label: "edit foo.ts" } }}
			/>,
		);

		expect(html).toContain("proposed → resolved");
		expect(html).toContain("tv-badge--ok");
	});

	it("renders every received wait message without falling back to JSON", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="wait"
				defaultOpen
				args={{}}
				result={{
					content: [{ type: "text", text: "[42] Worker: ready\n\n[43] Reviewer: looks good" }],
					details: {
						op: "wait",
						waited: [
							{ id: "42", from: "Worker", to: "Main", body: "ready", ts: 0 },
							{ id: "43", from: "Reviewer", to: "Main", body: "looks good", ts: 1 },
						],
					},
				}}
			/>,
		);
		expect(html).toContain("← Worker");
		expect(html).toContain("ready");
		expect(html).toContain("← Reviewer");
		expect(html).toContain("looks good");
		expect(html).not.toContain("tv-out-title");
	});

	it("renders settled wait job output", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="wait"
				defaultOpen
				args={{}}
				result={{
					content: [],
					details: {
						op: "wait",
						jobs: [
							{
								id: "a1b2",
								type: "bash",
								status: "completed",
								label: "build",
								durationMs: 25,
								resultText: "Built",
								errorText: "",
							},
						],
					},
				}}
			/>,
		);
		expect(html).toContain("Built");
		expect(html).toContain("1 done");
	});
});

describe("ToolView ask renderer", () => {
	const form = `<form>
<fieldset><legend>Storage backend</legend>
<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
<label><input type="radio" name="db" value="pg"> Postgres</label>
</fieldset>
<fieldset><legend>Notes &amp; caveats</legend><textarea name="notes"></textarea></fieldset>
</form>`;

	it("outlines a pending form by its legends and named field count", () => {
		const html = renderToStaticMarkup(<ToolView name="ask" defaultOpen args={{ html: form }} />);

		expect(html).toContain("Storage backend");
		expect(html).toContain("Notes &amp; caveats");
		expect(html).toContain("2 fields");
	});

	it("pairs each question with its answer and flags timed-out submissions", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="ask"
				defaultOpen
				args={{ html: form }}
				result={{
					content: [{ type: "text", text: 'User answers:\n{"db":"pg","notes":""}' }],
					details: {
						answers: [
							{ name: "db", question: "Storage backend", answer: "Postgres" },
							{ name: "notes", question: "Notes & caveats", answer: "" },
						],
						timedOut: true,
					},
				}}
			/>,
		);

		expect(html).toContain("<span>Postgres</span>");
		expect(html).toContain("(no answer)");
		expect(html).toContain("auto-selected after timeout");
	});

	it("falls back to the result text when details carry no answers", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="ask"
				defaultOpen
				args={{ html: "<form></form>" }}
				result={{ content: [{ type: "text", text: "The form needs at least one named control." }], isError: true }}
			/>,
		);

		expect(html).toContain("at least one named control");
	});
});

describe("ToolView diagnostic home paths", () => {
	const reason = "biome: Biome executable not found for /home/alice/project: biome";
	const shortened = "biome: Biome executable not found for ~/project: biome";
	const summary = `diagnostics incomplete: ${reason}`;
	// File contents written with the diagnostics keep their paths: only diagnostic text is shortened.
	const written = 'export const root = "/home/alice/project";';
	const writtenHtml = "export const root = &quot;/home/alice/project&quot;;";

	it("shortens a failure-only diagnostics result and keeps its error styling", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="lsp"
				defaultOpen
				args={{ action: "diagnostics", file: "src/a.ts" }}
				result={{
					content: [{ type: "text", text: `✘ src/a.ts: all language servers failed (${reason})` }],
					details: { action: "diagnostics", serverName: "biome", success: false },
					isError: true,
				}}
			/>,
		);

		expect(html).toContain(`tv-pre--error">✘ src/a.ts: all language servers failed (${shortened})</pre>`);
		expect(html).not.toContain("/home/alice");
	});

	it("shortens a clean server's result beside a failed server", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="lsp"
				defaultOpen
				args={{ action: "diagnostics", file: "src/a.ts" }}
				result={{
					content: [{ type: "text", text: `⚠ src/a.ts: some servers failed (${reason})` }],
					details: { action: "diagnostics", serverName: "tsserver, biome", success: true },
				}}
			/>,
		);

		expect(html).toContain(`⚠ src/a.ts: some servers failed (${shortened})`);
		expect(html).not.toContain("/home/alice");
		expect(html).not.toContain("tv-pre--error");
	});

	it("shortens the write card's diagnostics summary", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="write"
				defaultOpen
				args={{ path: "src/a.ts", content: written }}
				result={{
					content: [{ type: "text", text: "Successfully wrote 1 lines to src/a.ts" }],
					details: { diagnostics: { server: "biome", messages: [], summary, errored: false } },
				}}
			/>,
		);

		expect(html).toContain(`diagnostics incomplete: ${shortened}`);
		expect(html).not.toContain(`not found for /home/alice`);
		expect(html).toContain(writtenHtml);
	});

	it("shortens the edit card's diagnostics summary", () => {
		const html = renderToStaticMarkup(
			<ToolView
				name="edit"
				defaultOpen
				args={{ path: "src/a.ts" }}
				result={{
					content: [{ type: "text", text: "Updated src/a.ts" }],
					details: {
						path: "src/a.ts",
						diff: `+1 ${written}`,
						diagnostics: { summary, messages: [], errored: false },
					},
				}}
			/>,
		);

		expect(html).toContain(`tv-note--warn">diagnostics incomplete: ${shortened}`);
		expect(html).not.toContain(`not found for /home/alice`);
		expect(html).toContain(writtenHtml);
	});
});
