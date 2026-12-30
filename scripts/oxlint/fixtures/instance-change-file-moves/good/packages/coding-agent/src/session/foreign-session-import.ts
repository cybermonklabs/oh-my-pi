// The listed keep: the manager a store loaded, whose type the file does not declare, persists an imported copy.
export async function importForeign(store: Store, info: Info, options: Options): Promise<void> {
	const imported = await store.load(info);
	await imported.persistCopy(options);
}
