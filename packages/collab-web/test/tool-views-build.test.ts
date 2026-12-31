import { afterAll, beforeAll, expect, it } from "bun:test";
import * as path from "node:path";
import { createContext, runInContext } from "node:vm";
import { HTMLElement, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils/json";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";
import { buildToolViews } from "../scripts/build-tool-views";

const temp = TempDir.createSync("omp-tool-views-build-");
const outFile = path.join(temp.path(), "tool-views.js");
let source: string;

beforeAll(async () => {
	await buildToolViews(outFile);
	source = await Bun.file(outFile).text();
});
afterAll(() => temp[Symbol.dispose]());

it.each([
	["a tool with a view of its own", "bash", { command: "echo hello-tool-views" }, "echo hello-tool-views"],
	["a tool without one, by its arguments", "unnamed_tool", { target: "hello-tool-views" }, "hello-tool-views"],
	["deeply nested arguments", "unnamed_tool", nestedChain(), '{"next":{"next":'],
])("renders a card for %s on a bare page without the export shell", (_case, name, args, shown) => {
	const { document, window } = parseHTML(
		'<!doctype html><html><head><style id="host-theme"></style></head><body></body></html>',
	);
	const elements = new Map<string, typeof HTMLElement>();
	const work: Array<() => void> = [];
	const enqueue = (callback: () => void) => work.push(callback);
	const flush = () => {
		while (work.length) work.shift()!();
	};
	const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
	const context = createContext({
		window,
		document,
		matchMedia,
		URL,
		performance,
		console,
		navigator: window.navigator,
		HTMLElement: class extends HTMLElement {
			constructor() {
				super("omp-tool-view", document);
			}
		},
		customElements: { get: elements.get.bind(elements), define: elements.set.bind(elements) },
		getComputedStyle: (element: HTMLElement) => element.style,
		setImmediate: enqueue,
		queueMicrotask: enqueue,
		setTimeout: () => 0,
		clearTimeout() {},
	});

	// Loading the script injects the styles and registers only the element.
	runInContext(source, context);
	const style = document.head.querySelector("style[data-omp-tool-views]");
	expect(style?.textContent).toContain(".tv-card");
	expect(style?.nextElementSibling?.id).toBe("host-theme");
	expect(document.body.children.length).toBe(0);

	// The lightweight DOM doesn't auto-upgrade custom elements.
	context.toolPayload = stringifyJsonIteratively({
		name,
		args,
		defaultOpen: true,
		result: { content: [{ type: "text", text: "ok" }] },
	});
	runInContext(
		`
		const tool = new (customElements.get("omp-tool-view"))();
		tool.setAttribute("payload", toolPayload);
		document.body.appendChild(tool);
		tool.connectedCallback();
	`,
		context,
	);
	try {
		flush();
		expect(document.querySelector("omp-tool-view")?.textContent).toContain(shown);
	} finally {
		runInContext("tool.remove(); tool.disconnectedCallback();", context);
		flush();
	}
});
