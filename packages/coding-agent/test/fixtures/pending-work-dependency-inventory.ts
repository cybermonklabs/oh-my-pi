export const dependencyInventory = [
	{
		files: {
			"@anush008/tokenizers/index.js": ["child_process"],
			"@huggingface/hub/dist/FileBlob-UNXOJWFM.mjs": ["fs/promises"],
			"@huggingface/hub/dist/chunk-AXSL4LYE.mjs": ["fs/promises"],
			"@huggingface/hub/dist/index.js": ["fs/promises"],
			"@huggingface/hub/dist/sub-paths-HFKHI55E.mjs": ["fs/promises"],
		},
		operation: "Load the tokenizer and fetch missing model files for a local embedding model.",
		boundary:
			"loadMnemopi installs the daemon embedding client. MnemopiEmbedClient holds init and embed through the reply.",
	},
	{
		files: {
			"@huggingface/hub/dist/cli.js": ["fs/promises"],
			"@huggingface/hub/dist/cli.mjs": ["fs/promises"],
			"onnxruntime-node/script/build.js": ["child_process"],
			"onnxruntime-node/script/install.js": ["child_process"],
			"global-agent/dist/types.js": ["net"],
			"global-agent/dist/classes/HttpProxyAgent.js": ["net"],
			"global-agent/dist/classes/HttpsProxyAgent.js": ["net"],
			"tar/dist/commonjs/index.min.js": ["node:fs/promises"],
			"tar/dist/commonjs/mkdir.js": ["node:fs/promises"],
			"tar/dist/esm/index.min.js": ["node:fs/promises"],
			"tar/dist/esm/mkdir.js": ["node:fs/promises"],
		},
		operation: "Hugging Face CLI I/O or ONNX installation and archive extraction.",
		boundary:
			"The Hugging Face CLI is external. ONNX installation runs in the daemon embedding worker's Bun install child, during a held init request.",
	},
	{
		files: {
			"@opentelemetry/resources/dist/detectors/platform/node/machine-id/execAsync.cjs": ["child_process"],
			"@opentelemetry/resources/dist/detectors/platform/node/machine-id/execAsync.mjs": ["child_process"],
		},
		operation: "Read machine identity using a child process.",
		boundary:
			"Telemetry export only enables envDetector. If a detector spawns on Bun, Node's child start goes through the Bun.spawn wrapper.",
	},
	{
		files: {
			"@puppeteer/browsers/lib/browser-data/chrome.js": ["node:child_process"],
			"@puppeteer/browsers/lib/CLI.js": ["node:child_process"],
			"@puppeteer/browsers/lib/launch.js": ["node:child_process"],
			"commander/lib/command.js": ["node:child_process"],
			"puppeteer-core/lib/puppeteer/node/ScreenRecorder.js": ["node:child_process"],
		},
		operation: "Run the browser, its recorder, a platform probe or a package CLI subcommand.",
		boundary:
			"Synchronous probes finish at return. Node child launches go through the Bun.spawn wrapper. The package CLIs have separate entry points.",
	},
	{
		files: {
			"@puppeteer/browsers/lib/fileUtil.js": ["node:child_process", "node:fs/promises"],
			"@puppeteer/browsers/lib/install.js": ["node:child_process", "node:fs/promises"],
			"modern-tar/dist/fs/index.js": ["node:fs/promises"],
		},
		operation: "Download, unpack, and install managed Chromium.",
		boundary:
			"ensureManagedChromium calls browsers.install inside withDownload, which holds work through extraction and install.",
	},
	{
		files: {
			"puppeteer-core/lib/puppeteer/node/ChromeLauncher.js": ["node:fs/promises"],
			"puppeteer-core/lib/puppeteer/node/FirefoxLauncher.js": ["node:fs/promises"],
		},
		operation: "Read or restore browser profile files during start and stop.",
		boundary:
			"The browser startup and close paths hold the Puppeteer launch and profile restoration until they settle.",
	},
	{
		files: { "ws/lib/websocket.js": ["net"] },
		operation: "Open the provider or browser debugging WebSocket and complete its upgrade.",
		boundary:
			"The provider connect timer remains armed through the upgrade. connectPuppeteer holds the browser connection until it settles.",
	},
	{
		files: { "@stencil-hq/vibemon/dist/host-gateway.js": ["node:net"] },
		operation: "Attach a sandbox gateway and relay its socket traffic.",
		boundary:
			"The metaharness trial CLI owns the gateway outside the agent process and awaits gateway readiness before spawning the agent.",
	},
	{
		files: {
			"prettier/index.mjs": ["fs/promises"],
			"prettier/internal/experimental-cli.mjs": ["fs/promises", "timers"],
			"prettier/internal/legacy-cli.mjs": ["fs/promises"],
		},
		operation: "Format benchmark source files or run Prettier CLI formatting.",
		boundary:
			"The standalone benchmark generator and verifier await formatContent before starting or after collecting results from the agent.",
	},
];
