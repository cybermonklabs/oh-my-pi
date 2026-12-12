import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { defineHeldFileSessionStorage } from "./held-file-storage";

/** The source host's native file backend under its own indexed-storage queue. */
export const HeldFileSessionStorage = defineHeldFileSessionStorage(FileSessionStorage, IndexedSessionStorage);
export type HeldFileSessionStorage = InstanceType<typeof HeldFileSessionStorage>;
