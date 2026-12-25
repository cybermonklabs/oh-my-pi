import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { ts } from "ts-morph";
import { ModelRegistry } from "../../../src/config/model-registry";
import { resolveRoleChain } from "../../../src/config/model-resolver";
import { MODEL_ROLE_IDS } from "../../../src/config/model-roles";
import { Settings } from "../../../src/config/settings";
import type { ProviderConfig } from "../../../src/extensibility/extensions/types";
import { AuthStorage, SqliteAuthCredentialStore } from "../../../src/session/auth-storage";
import { replayModelMismatch } from "./compaction";
import { REPLAY_MODEL_BASE_URL, REPLAY_MODEL_STANDIN_AUTH } from "./network-guard";

// Kept apart from network-guard.ts because it loads the product's ModelRegistry, which the child's preload must not.

/** The recorded model as the child sees it: its own capabilities, at the model stand-in's address. */
export function replayPresentedModel(model: Model): Model {
	return { ...model, baseUrl: REPLAY_MODEL_BASE_URL };
}

/**
 * Writes to `destination` the recorded settings file `source` (JSON or YAML, keys dotted or nested) as the nested YAML
 * layer the child gets by `--config`, and returns `destination`.
 */
export async function replayCliSettings(source: string, destination: string): Promise<string> {
	const text = await Bun.file(source).text();
	const parsed = (source.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text)) as Record<string, unknown>;
	const nested: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(parsed)) {
		const keys = key.split(".");
		let current = nested;
		for (const segment of keys.slice(0, -1)) {
			const previous = current[segment];
			if (previous === undefined) current[segment] = {};
			else if (!previous || typeof previous !== "object" || Array.isArray(previous))
				throw new Error("replay-setting-path-conflict");
			current = current[segment] as Record<string, unknown>;
		}
		current[keys.at(-1)!] = value;
	}
	await Bun.write(destination, Bun.YAML.stringify(nested));
	return destination;
}

/** The rule a routed models.yml broke, or `replay-models-selector-mismatch` for a selector it resolves otherwise. */
export type ReplayModelsRefusal =
	| "replay-models-provider-base-url"
	| "replay-models-model-base-url"
	| "replay-models-provider-api-key"
	| "replay-models-provider-auth"
	| "replay-models-headers"
	| "replay-models-discovery"
	| "replay-models-transport"
	| "replay-models-remote-compaction-endpoint"
	| "replay-models-undispatched"
	| "replay-models-selector-mismatch";

/** A refusal of the routed models.yml: `at` is the dotted path it refused, or the selector with its differing `fields`. */
export class ReplayModelsRoutingError extends Error {
	constructor(
		readonly code: ReplayModelsRefusal,
		readonly at: string,
		readonly fields: readonly string[] = [],
	) {
		super(fields.length > 0 ? `${code}: ${at} ${fields.join(" ")}` : `${code}: ${at}`);
		this.name = "ReplayModelsRoutingError";
	}
}

/** The `remoteCompaction` keys that hold an absolute URL, which compaction requests go to instead of the base URL. */
const REMOTE_COMPACTION_ENDPOINTS = ["endpoint", "v2Endpoint", "streamingEndpoint"] as const;

function refuseHeadersAndEndpoints(owner: unknown, at: string): void {
	if (!isRecord(owner)) return;
	if (owner.headers !== undefined) throw new ReplayModelsRoutingError("replay-models-headers", `${at}.headers`);
	if (!isRecord(owner.remoteCompaction)) return;
	for (const key of REMOTE_COMPACTION_ENDPOINTS)
		if (owner.remoteCompaction[key] !== undefined)
			throw new ReplayModelsRoutingError(
				"replay-models-remote-compaction-endpoint",
				`${at}.remoteCompaction.${key}`,
			);
}

/** The values of a model's provider, api and transport by which pi-ai sends its simple stream past `streamDispatch`. */
export interface ReplayUndispatched {
	provider: ReadonlySet<string>;
	api: ReadonlySet<string>;
	transport: ReadonlySet<string>;
	/** Whether a custom API, one a plugin registers its own `streamSimple` for (`getCustomApi`), is sent past it too. */
	customApi: boolean;
}

/**
 * The values with which pi-ai's `streamSimpleRequest` (its `stream.ts`) sends a request itself, not through
 * `streamUnguarded` and so past `streamDispatch`, where the replay's child records each model request's model. Read
 * from that function's source in the shape its branches have today: each top-level `if`, and its `else if` chain,
 * whose body returns without calling `streamUnguarded` or `streamSimpleRequest` again is guarded by
 * `model.<provider|api|transport> === "<value>"`, or by the custom API `getCustomApi(model.api)` found. A bypass in
 * another shape, such as a nested branch, a `switch` or a conditional return, is not read.
 * @throws `replay-models-undispatched-unread` when a branch of that shape has another guard.
 */
export function replayUndispatched(): ReplayUndispatched {
	const file = path.join(path.dirname(Bun.resolveSync("@oh-my-pi/pi-ai", import.meta.dir)), "stream.ts");
	const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
	const found = {
		provider: new Set<string>(),
		api: new Set<string>(),
		transport: new Set<string>(),
		customApi: false,
	};
	const request = source.statements.find(
		(statement): statement is ts.FunctionDeclaration =>
			ts.isFunctionDeclaration(statement) && statement.name?.text === "streamSimpleRequest",
	);
	if (!request?.body) throw new Error("replay-models-undispatched-unread: streamSimpleRequest");
	const customApiNames = new Set(
		request.body.statements.flatMap(statement =>
			ts.isVariableStatement(statement)
				? statement.declarationList.declarations
						.filter(declaration => declaration.initializer?.getText(source) === "getCustomApi(model.api)")
						.map(declaration => declaration.name.getText(source))
				: [],
		),
	);
	const visit = (branch: ts.IfStatement): void => {
		const body = branch.thenStatement.getText(source);
		const sendsItself =
			/\breturn\b/.test(body) && !/\bstreamUnguarded\(/.test(body) && !/\bstreamSimpleRequest\(/.test(body);
		if (sendsItself) {
			const guard = branch.expression;
			if (
				ts.isBinaryExpression(guard) &&
				guard.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
				ts.isStringLiteral(guard.right)
			) {
				const key = /^model\.(provider|api|transport)$/.exec(guard.left.getText(source))?.[1] as
					| "provider"
					| "api"
					| "transport"
					| undefined;
				if (!key) throw new Error(`replay-models-undispatched-unread: ${guard.getText(source)}`);
				found[key].add(guard.right.text);
			} else if (ts.isIdentifier(guard) && customApiNames.has(guard.text)) found.customApi = true;
			else throw new Error(`replay-models-undispatched-unread: ${guard.getText(source)}`);
		}
		if (branch.elseStatement && ts.isIfStatement(branch.elseStatement)) visit(branch.elseStatement);
	};
	for (const statement of request.body.statements) if (ts.isIfStatement(statement)) visit(statement);
	return found;
}

/**
 * The apis the plugins register a stream of their own for (`streamSimple`), from their pending provider registrations
 * (`registrations`): the child's registry registers each as a custom API once its extension runner binds, while the
 * build's process loads the plugins without one.
 */
export function replayPluginCustomApis(registrations: readonly { config: ProviderConfig }[]): ReadonlySet<string> {
	return new Set(registrations.flatMap(({ config }) => (config.streamSimple && config.api ? [config.api] : [])));
}

/**
 * Refuses a models.yml (`config`, its parsed YAML) that names an address other than the model stand-in's or a
 * credential other than the stand-in's own: each provider must name the stand-in's `baseUrl` and `apiKey`, and each
 * model's own `baseUrl` must be the stand-in's. Refused wherever they occur: `headers` (a credential can ride in one),
 * the `remoteCompaction` endpoints, and on a provider an `auth` other than `apiKey` (`oauth` takes stored credentials),
 * `discovery` (it lists models from its own address) and `transport` (it dispatches through an auth gateway). What a
 * file passes through to a request it does not refuse, such as `compat.extraBody` and `requestMetadata`, reaches only
 * the stand-in, the one address the file can name. Refused too: a provider or an api pi-ai sends past `streamDispatch`
 * (`replayUndispatched`), among them the plugins' custom APIs (`customApis`, from `replayPluginCustomApis`), whose
 * requests the child cannot attribute to a model, so they fail at the build and not at every completion of the run.
 */
export function assertReplayModelsRouted(config: unknown, customApis: ReadonlySet<string>): void {
	const bypass = replayUndispatched();
	const providers = isRecord(config) && isRecord(config.providers) ? config.providers : {};
	for (const [name, provider] of Object.entries(providers)) {
		const at = `providers.${name}`;
		const field = (key: string): unknown => (isRecord(provider) ? provider[key] : undefined);
		const refuseApi = (api: unknown, apiAt: string): void => {
			if (typeof api === "string" && (bypass.api.has(api) || (bypass.customApi && customApis.has(api))))
				throw new ReplayModelsRoutingError("replay-models-undispatched", apiAt);
		};
		if (bypass.provider.has(name)) throw new ReplayModelsRoutingError("replay-models-undispatched", at);
		refuseApi(field("api"), `${at}.api`);
		if (field("baseUrl") !== REPLAY_MODEL_BASE_URL)
			throw new ReplayModelsRoutingError("replay-models-provider-base-url", `${at}.baseUrl`);
		if (field("apiKey") !== REPLAY_MODEL_STANDIN_AUTH)
			throw new ReplayModelsRoutingError("replay-models-provider-api-key", `${at}.apiKey`);
		if (field("auth") !== undefined && field("auth") !== "apiKey")
			throw new ReplayModelsRoutingError("replay-models-provider-auth", `${at}.auth`);
		if (field("discovery") !== undefined)
			throw new ReplayModelsRoutingError("replay-models-discovery", `${at}.discovery`);
		if (field("transport") !== undefined)
			throw new ReplayModelsRoutingError("replay-models-transport", `${at}.transport`);
		refuseHeadersAndEndpoints(provider, at);
		const models = field("models");
		for (const [index, model] of (Array.isArray(models) ? models : []).entries()) {
			const modelAt = `${at}.models.${index}`;
			if (isRecord(model) && model.baseUrl !== undefined && model.baseUrl !== REPLAY_MODEL_BASE_URL)
				throw new ReplayModelsRoutingError("replay-models-model-base-url", `${modelAt}.baseUrl`);
			refuseHeadersAndEndpoints(model, modelAt);
			if (isRecord(model)) refuseApi(model.api, `${modelAt}.api`);
		}
		const overrides = field("modelOverrides");
		for (const [id, override] of Object.entries(isRecord(overrides) ? overrides : {})) {
			refuseHeadersAndEndpoints(override, `${at}.modelOverrides.${id}`);
			if (isRecord(override)) refuseApi(override.api, `${at}.modelOverrides.${id}.api`);
		}
	}
}

/**
 * The head's registry over the routed models.yml `bytes`, copied into the empty directory `dir` with its cache, under
 * the settings `configFiles` give as the child's `--config` layers, handed to `use`.
 */
async function withReplayRegistry<T>(
	input: { bytes: Uint8Array; dir: string; configFiles: readonly string[] },
	use: (registry: ModelRegistry, settings: Settings) => T,
): Promise<T> {
	const file = path.join(input.dir, "models.yml");
	await Bun.write(file, input.bytes);
	const settings = await Settings.loadIsolated({
		cwd: input.dir,
		agentDir: input.dir,
		inMemory: true,
		configFiles: [...input.configFiles],
	});
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	try {
		return use(new ModelRegistry(auth, file, { settings }), settings);
	} finally {
		auth.close();
	}
}

/** The providers the routed models.yml `bytes` declares. */
function declaredProviders(bytes: Uint8Array): string[] {
	const parsed: unknown = Bun.YAML.parse(new TextDecoder().decode(bytes));
	return Object.keys(isRecord(parsed) && isRecord(parsed.providers) ? parsed.providers : {});
}

/**
 * Refuses the routed models.yml `bytes` unless the head's own registry, loading them as the child does under the
 * settings layers the child gets (`replayCliSettings` of `settingsFile` and of `roleSettingsFile`), resolves each
 * selector of `models` (`provider/id`) to its descriptor at the model stand-in's address (`replayModelMismatch`).
 * Refused too, as `replay-models-undispatched`: a model of a declared provider that the registry resolves to an api
 * pi-ai sends past `streamDispatch` (`replayUndispatched`), such as a bundled model a provider-only entry routes,
 * which keeps its catalog api though no field of the file names one.
 * `dir` is an empty directory of the run's for the registry's copy of the file, its cache and the settings layers.
 *
 * Two later layers of the child are left out, and neither changes what a selector resolves to. A comparison stop's
 * compaction plan layer is the role settings file again (`replayCompactionPlan` gives the plan that file), whose values
 * the role layer already set. The per-stop overlay (`replayStopModels`) only disables providers and leaves the stop's
 * own enabled, so the stop's model resolves in its child as here.
 */
export async function checkReplayModels(input: {
	bytes: Uint8Array;
	dir: string;
	settingsFile: string;
	roleSettingsFile: string;
	models: ReadonlyMap<string, Model>;
}): Promise<void> {
	const configFiles = [
		await replayCliSettings(input.settingsFile, path.join(input.dir, "settings.yml")),
		await replayCliSettings(input.roleSettingsFile, path.join(input.dir, "role-settings.yml")),
	];
	const declared = declaredProviders(input.bytes);
	const bypass = replayUndispatched();
	await withReplayRegistry({ bytes: input.bytes, dir: input.dir, configFiles }, registry => {
		for (const model of registry.getAll("all"))
			if (declared.includes(model.provider) && bypass.api.has(model.api))
				throw new ReplayModelsRoutingError("replay-models-undispatched", `${model.provider}/${model.id}`, ["api"]);
		for (const [selector, descriptor] of input.models) {
			const slash = selector.indexOf("/");
			const fields = replayModelMismatch(
				registry.find(selector.slice(0, slash), selector.slice(slash + 1)),
				replayPresentedModel(descriptor),
			);
			if (fields.length > 0) throw new ReplayModelsRoutingError("replay-models-selector-mismatch", selector, fields);
		}
	});
}

/** A model a role is assigned, by the provider, id and wire API the child sends it with. */
export interface ReplayRoleModel {
	provider: string;
	id: string;
	api: string;
}

/** The model each model role is assigned, by role; a role that resolves to no model is absent. */
export type ReplayRoleModels = Record<string, ReplayRoleModel>;

/**
 * The providers one stop's overlay disables, and the model each model role of the child's settings is assigned at
 * that stop: the first its chain resolves to (`resolveRoleChain`, as the skill-description compressor takes the smol
 * role's). A role's later fallbacks act only after a request to its assigned model fails; the stand-in fails one only
 * on a route it does not serve, which fails the run as well. The overlay disables `disabled`, which holds what it
 * disables anyway (other stops' recorded providers among it), and every provider the routed models.yml `bytes`
 * declares but the stop's own (`provider`) and those the roles are assigned. The roles resolve as in the child: the
 * head's registry over those bytes under the child's earlier settings layers (`configFiles`) and `disabled`, so a role
 * assigned a disabled provider's model resolves to another model or none. Only the declared providers' models are in
 * the pool: the child holds no other provider's credential. A keyless provider needs none, though; the manifest's own
 * overlay disables the keyless and local discovery providers, and under a manifest without one (a smoke run may have
 * none) a role the child resolves to such a provider's model is not here. `dir` is an empty directory of the run's for
 * the registry's copy of the file, its cache and the layer of `disabled`.
 */
export async function replayStopModels(input: {
	bytes: Uint8Array;
	dir: string;
	configFiles: readonly string[];
	provider: string;
	disabled: readonly string[];
}): Promise<{ disabledProviders: string[]; roles: ReplayRoleModels }> {
	const declared = declaredProviders(input.bytes);
	const disabledLayer = path.join(input.dir, "disabled.yml");
	await Bun.write(disabledLayer, Bun.YAML.stringify({ disabledProviders: [...input.disabled] }));
	return withReplayRegistry(
		{ bytes: input.bytes, dir: input.dir, configFiles: [...input.configFiles, disabledLayer] },
		(registry, settings) => {
			const pool = registry.getAvailable().filter(model => declared.includes(model.provider));
			const kept = new Set([input.provider]);
			const roles: ReplayRoleModels = {};
			for (const role of MODEL_ROLE_IDS) {
				const model = resolveRoleChain(role, settings, pool)[0]?.model;
				if (!model) continue;
				kept.add(model.provider);
				roles[role] = { provider: model.provider, id: model.id, api: model.api };
			}
			return {
				disabledProviders: [...new Set([...input.disabled, ...declared.filter(provider => !kept.has(provider))])],
				roles,
			};
		},
	);
}
