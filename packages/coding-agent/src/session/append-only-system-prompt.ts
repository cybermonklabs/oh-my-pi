/**
 * The entries sessions from before the committed head (`committed-head`) hold of the prompts they sent. Nothing writes
 * them any more; the session store and the exports still read them.
 */

/** Entry holding a prompt's blocks: `modelKey` names an append-only model whose leading items they were. */
export const SYSTEM_PROMPT_CUSTOM_TYPE = "system-prompt";
/** Entry naming, by {@link systemPromptDigest}, the prompt the replies after it were sent with. */
export const SYSTEM_PROMPT_DIGEST_CUSTOM_TYPE = "system-prompt-digest";

/** Equal digests mean equal prompt blocks. */
export function systemPromptDigest(blocks: readonly string[]): string {
	let hash = BigInt(blocks.length);
	for (const block of blocks) hash = Bun.hash.wyhash(block, hash);
	return hash.toString(16);
}
