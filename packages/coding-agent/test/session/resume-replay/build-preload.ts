import * as path from "node:path";

const root = path.resolve(import.meta.dir, "../../../src");
const writer = JSON.stringify(path.join(import.meta.dir, "build-writer.ts"));
const transforms = new Map<string, (source: string) => string>([
	[
		path.join(root, "session/cold-entry-policy.ts"),
		source =>
			`${source}\nif (process.env.OMP_TEST_REPLAY_SYNTHETIC === "1") registerCarryRule("test.memory-window-padding", "none");\n`,
	],
	[
		path.join(root, "session/session-manager.ts"),
		source => {
			const anchor =
				"\t#freshEntryFields(): { id: string; parentId: string | null; timestamp: string; runtime: RuntimeIdentity } {";
			if (source.split(anchor).length !== 2) throw new Error("Replay build cannot identify entry identity writer");
			const mutationBridge = '\t[Symbol.for("replay.build.mutations")](): void { this.#bodyRevision++; }\n';
			return `import { replayBuildFields } from ${writer};\n${source.replace(anchor, `${mutationBridge}${anchor}\n\t\tconst replay = replayBuildFields(this);\n\t\tif (replay) return replay;`)}`;
		},
	],
	[
		path.join(root, "session/session-persistence.ts"),
		source => {
			const anchor = "export function persistedEntryText(entry: FileEntry, blobStore: BlobStore): string {";
			if (source.split(anchor).length !== 2) throw new Error("Replay build cannot identify persistence writer");
			return `import { replayBuildRawText } from ${writer};\n${source.replace(anchor, `${anchor}\n\tconst replay = replayBuildRawText(entry);\n\tif (replay !== undefined) return replay;`)}`;
		},
	],
	[
		path.join(root, "hindsight/state.ts"),
		source => {
			const anchor = "export class HindsightSessionState implements HindsightSessionStateApi {";
			if (source.split(anchor).length !== 2) throw new Error("Replay build cannot identify Hindsight writer class");
			const bridge = `
	async [Symbol.for("replay.build.marker")](manager: SessionManager, recorded: HindsightAppendEntryData): Promise<void> {
		const ownership = this.#retainOwnership(manager);
		const read = manager.readReducer(memoryTranscriptReducer, { scope: ownership.scope });
		if (read.unfinishedAppend && fromCodes(read.unfinishedAppend.data.operationCodes) === fromCodes(recorded.lastOperationCodes)) {
			const outcome = await this.#sendAppendClaim(manager, ownership, read.unfinishedAppend, true);
			if (outcome === undefined) throw new Error("Replay marker writer could not complete recorded claim");
		} else {
			this.#writeAppendState(manager, ownership, fromCodes(recorded.documentCodes), {
				openOperationIds: recorded.openOperationCodes.map(fromCodes), replaceNext: recorded.replaceNext,
				lastOperationId: fromCodes(recorded.lastOperationCodes), written: false,
			}, fromCodes(recorded.lastEntryCodes));
		}
	}
`;
			return `import type { HindsightAppendEntryData } from "./append-entry";\n${source.replace(anchor, `${anchor}\n${bridge}`)}`;
		},
	],
]);

/**
 * A module this plugin loads resolves its imports past the host's specifier shim (`installLegacyPiSpecifierShim`),
 * which answers every other plugin module's host-package imports from the host, as a compiled host's rewrite does. The
 * Legion tree does not install `@oh-my-pi/pi-coding-agent`, so the rewritten entry takes the shim's own answers here:
 * its parse finds the import specifiers, its package list and remaps choose them, and every other byte stays.
 */
async function hostPackageImports(source: string, importerPath: string): Promise<string> {
	const shim = await import(path.join(root, "extensibility/plugins/legacy-pi-compat.ts"));
	return shim.__rewriteLegacyPiHostImportsForTests(source, importerPath);
}

Bun.plugin({
	name: "replay-build-real-writers",
	target: "bun",
	setup(build) {
		const plugins = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);
		const legion = plugins.filter(file => /[/\\]pi-legion[/\\]/.test(file)).map(file => path.resolve(file));
		const paths = [...transforms.keys(), ...legion];
		build.onLoad(
			{ filter: new RegExp(`^(?:${paths.map(file => RegExp.escape(file)).join("|")})(?:\\?.*)?$`) },
			async args => {
				const file = args.path.split("?")[0]!;
				const source = await Bun.file(file).text();
				const transform = transforms.get(file);
				if (transform) return { contents: transform(source), loader: "ts" };
				const anchor = "if (capabilityClaim !== undefined)";
				if (source.split(anchor).length !== 2)
					throw new Error("Replay build cannot identify capability scheduling");
				const rewritten = await hostPackageImports(
					source.replace(anchor, "if (capabilityClaim !== undefined && false)"),
					file,
				);
				return {
					contents: `${rewritten}\nsetLegionCapabilityHostForTests(() => new Proxy({}, { get() { throw new Error("Replay build refused capability probe"); } }));\n`,
					loader: "ts",
				};
			},
		);
	},
});
