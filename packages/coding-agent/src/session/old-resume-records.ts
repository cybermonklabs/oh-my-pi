/**
 * Fields that a stored compaction can hold and no reader takes: `resume`, a record of what the entries before it gave
 * the readers, with copies of some of them, or `resumeLeftOut`, why it was left out. The copies are those of extension
 * state and system prompts, which a share or a guest gets none of elsewhere, so an entry loses both fields where its
 * stored line is parsed. Its line keeps them until something else writes the file whole.
 */
const OLD_RESUME_FIELDS = ["resume", "resumeLeftOut"] as const;

/** Whether `entry` is a compaction that holds one of the fields. */
export function holdsOldResumeRecord(entry: { readonly type?: unknown }): boolean {
	return entry.type === "compaction" && OLD_RESUME_FIELDS.some(field => Object.hasOwn(entry, field));
}

/** Take the fields off `entry`, an entry just parsed from its stored line. */
export function dropOldResumeRecord(entry: { readonly type?: unknown }): void {
	if (!holdsOldResumeRecord(entry)) return;
	for (const field of OLD_RESUME_FIELDS) Reflect.deleteProperty(entry, field);
}
