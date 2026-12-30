import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { inOneDecision } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

// A route walk asks the registry for its available models once per candidate source, about twenty times. Inside one
// decision the list is built once and every caller gets its own copy; the next decision builds it again.
describe("ModelRegistry.getAvailable inside one decision", () => {
	let authStorage: AuthStorage;
	let registry: ModelRegistry;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
	});

	test("builds the list once per decision and kind", () => {
		const builds = vi.spyOn(registry, "getAvailableForProviders");
		const [first, second] = inOneDecision(() => [registry.getAvailable("all"), registry.getAvailable("all")]);
		expect(builds).toHaveBeenCalledTimes(1);
		expect(first.length).toBeGreaterThan(0); // control: the list is not empty
		expect(second).toEqual(first);

		builds.mockClear();
		inOneDecision(() => [registry.getAvailable("chat"), registry.getAvailable("all"), registry.getAvailable("chat")]);
		expect(builds).toHaveBeenCalledTimes(2);
	});

	test("outside a decision every call builds", () => {
		const builds = vi.spyOn(registry, "getAvailableForProviders");
		registry.getAvailable("all");
		registry.getAvailable("all");
		expect(builds).toHaveBeenCalledTimes(2);
	});

	test("every caller gets its own copy of the shared list", () => {
		const second = inOneDecision(() => {
			const first = registry.getAvailable("all");
			expect(first.length).toBeGreaterThan(0);
			first.length = 0;
			return registry.getAvailable("all");
		});
		expect(second.length).toBeGreaterThan(0);
	});

	test("a credential that appears between two decisions is seen by the second", () => {
		const hasDeepinfra = () =>
			inOneDecision(() => registry.getAvailable("all").some(m => m.provider === "deepinfra"));
		expect(hasDeepinfra()).toBe(false);
		authStorage.keys.setRuntime("deepinfra", "deepinfra-test-key");
		expect(hasDeepinfra()).toBe(true);
	});
});
