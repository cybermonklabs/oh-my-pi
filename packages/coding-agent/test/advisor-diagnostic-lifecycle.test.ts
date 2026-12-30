import { expect, spyOn, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as sessionAdvisors from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// Capture the SDK's actual factory at the same seam as advisor-tool-availability.
// Track registrations through AgentSession itself, including its real removers.
async function withAdvisorFactory(
	action: (factory: sessionAdvisors.AdvisorToolFactory, registrations: Set<() => void>) => void,
): Promise<void> {
	using dir = TempDir.createSync("@omp-advisor-diagnostic-lifecycle-");
	const authStorage = createInMemoryAuthStorage();
	const registrations = new Set<() => void>();
	const register = AgentSession.prototype.registerSessionChangeCallback;
	const registrationsSpy = spyOn(AgentSession.prototype, "registerSessionChangeCallback").mockImplementation(function (
		this: AgentSession,
		callback: () => void,
	) {
		const remove = register.call(this, callback);
		registrations.add(callback);
		return () => {
			remove();
			registrations.delete(callback);
		};
	});
	const RealSessionAdvisors = sessionAdvisors.SessionAdvisors;
	let factory: sessionAdvisors.AdvisorToolFactory | undefined;
	const advisorsSpy = spyOn(sessionAdvisors, "SessionAdvisors").mockImplementation(function (
		host: sessionAdvisors.SessionAdvisorsHost,
		options: sessionAdvisors.SessionAdvisorsOptions,
	) {
		factory = options.tools;
		return new RealSessionAdvisors(host, options);
	} as never);
	let session: AgentSession | undefined;
	try {
		({ session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		}));
		if (!factory) throw new Error("SDK did not provide the advisor tool factory");
		action(factory, registrations);
	} finally {
		await session?.dispose();
		advisorsSpy.mockRestore();
		registrationsSpy.mockRestore();
		authStorage.close();
	}
}

test.each(["edit", "write"])(
	"releasing an SDK advisor %s slate unregisters its diagnostics from the primary",
	async tool => {
		await withAdvisorFactory((factory, registrations) => {
			const baseline = registrations.size;
			const slate = factory.create(new Set([tool]));
			try {
				expect(slate.tools.map(entry => entry.name)).toEqual([tool]);
				expect(registrations.size).toBe(baseline + 1);
				// A live conversation reset must keep the callback, unlike retirement.
				slate.resetState?.();
				expect(registrations.size).toBe(baseline + 1);
				slate.release?.();
				expect(registrations.size).toBe(baseline);
				slate.release?.();
				expect(registrations.size).toBe(baseline);
			} finally {
				slate.release?.();
			}
		});
	},
	60_000,
);

test("the SDK advisor names probe retains no primary session-change registration", async () => {
	await withAdvisorFactory((factory, registrations) => {
		const baseline = registrations.size;
		expect(factory.names()).toEqual(expect.arrayContaining(["edit", "write"]));
		expect(registrations.size).toBe(baseline);
		expect(factory.names()).toEqual(expect.arrayContaining(["edit", "write"]));
		expect(registrations.size).toBe(baseline);
	});
}, 60_000);
