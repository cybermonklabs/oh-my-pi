// `inspectResult` taken off the manager, which hides where it is called, and called by name; `claimResult` taken stays quiet.
export function plantedTaken(manager: AsyncJobManagerApi, key: "inspectResult", remote: Remote): unknown[] {
	const bound = manager.inspectResult.bind(manager);
	const called = manager.inspectResult.call(manager, { id: "a", registration: undefined }, {});
	const reference = manager.inspectResult;
	const reflected = Reflect.get(manager, "inspectResult");
	const byKey = manager[key];
	const named = remote.callSync("inspectResult", { id: "a" }, { instanceId: undefined });
	const claim = manager.claimResult.bind(manager);
	return [bound, called, reference, reflected, byKey, named, claim];
}
