# Secret Obfuscation

Redacts sensitive values (API keys, tokens, passwords) in conversation messages sent to LLM providers. With `on`, configured secrets and built-in credential-shaped token patterns are replaced in supported message and replay text fields. Static system prompts, static tool definitions, and binary payloads are not redacted by this subsystem. Reversible placeholders are restored in model-authored tool arguments before execution and when local session context is rebuilt for display or resume.

## Modes

`secrets.enabled` is `auto` by default. Change it in `/settings` (Providers → Privacy → Hide Secrets) or in `config.yml`:

```yaml
secrets:
   enabled: "on" # "auto" (default) | "on" | "off"
```

| Value            | Behavior                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `auto` (default) | Pasted text that looks like a secret asks first: Enter makes it a lock placeholder for this session, a typed name saves it as `@s:<name>`, Esc pastes it as text. `@s:` saved secrets reach the model as placeholders. |
| `on`             | Everything `auto` does, plus the startup scan described in [How it works](#how-it-works).                                                 |
| `off`            | No paste detection, no `@s:` secrets, no redaction: pasted text reaches the model verbatim.                                              |

Legacy boolean values still load: `true` maps to `on`, `false` to `off`.

## How it works

1. With `on`, secrets are collected on session startup from:
   - **Environment variables** whose names match common secret patterns (`KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASS`, `AUTH`, `CREDENTIAL`, `PRIVATE`, `OAUTH`) with values at least 8 characters long. `GIT_CONFIG_KEY_<n>` and `SSH_ASKPASS` are left out: they hold git configuration key names and the path of a program, not secrets.
   - **`secrets.yml` files** (see below)
   - Built-in reversible regexes for common credential shapes that appear only in session content or tool results: GitHub, GitLab, OpenAI, and Anthropic tokens, AWS access keys, Google API keys, Slack tokens, npm tokens, Stripe secret and restricted keys and webhook secrets, Hugging Face tokens, SendGrid keys, JWTs, Bearer header tokens, and PEM private key blocks
   - Passwords embedded in connection-URL environment values — any variable holding a `scheme://user:password@host`-style value (for example `DATABASE_URL`) has its password registered regardless of the variable name when it is at least 8 characters long. Both raw and percent-decoded forms are collected when they meet that limit.

2. Provider-visible text has matching values replaced with deterministic placeholders such as `$$3P8W5JH1TK2Q$$`, `$$3P8W5JH1TK2Q:L$$`, or `$$GITHUBTOKEN_3P8W5JH1TK2Q:L$$`.

3. Live model-authored tool arguments are deep-walked and placeholders are restored before the tool executes. Session context restores placeholders for local display/resume and re-obfuscates it before provider replay. Replace-mode substitutions are one-way and are not restored.

Two modes control what happens to each secret:

| Mode                  | Behavior                                                                                      | Reversible |
| --------------------- | --------------------------------------------------------------------------------------------- | ---------- |
| `obfuscate` (default) | Replaced with a deterministic `$$HASH(:hint)$$` or `$$FRIENDLY_HASH(:hint)$$` placeholder     | Yes        |
| `replace`             | Replaced with the configured `replacement`, or a deterministic same-length value when omitted | No         |

Obfuscate-mode plain values and regex matches shorter than 8 characters are ignored to avoid redacting ordinary short words. Replace mode can handle short values; a replace-mode regex with no custom replacement is rejected only when every possible 1–2 character match would be impossible to redact to a distinct stable value.

This obfuscation changes only the text sent to the model provider. The session store keeps the text the agent wrote. To mask secret values in the session store as well, see [Secrets in stored sessions](#secrets-in-stored-sessions).

## secrets.yml

Define custom secret entries in YAML. Two locations are checked:

| Level   | Path                                                                   | Purpose                                            |
| ------- | ---------------------------------------------------------------------- | -------------------------------------------------- |
| Global  | `<active-agent-dir>/secrets.yml` (normally `~/.omp/agent/secrets.yml`) | Secrets across projects using that agent directory |
| Project | `<cwd>/.omp/secrets.yml`                                               | Project-specific secrets                           |

Project entries override global entries with matching `content`. The global location follows the session's agent directory, including named profiles and explicit SDK agent-directory overrides.

### Schema

Each entry in the array has these fields:

| Field          | Type                         | Required | Description                                                   |
| -------------- | ---------------------------- | -------- | ------------------------------------------------------------- |
| `type`         | `"plain"` or `"regex"`       | Yes      | Match strategy                                                |
| `content`      | string                       | Yes      | The secret value (plain) or regex pattern (regex)             |
| `mode`         | `"obfuscate"` or `"replace"` | No       | Default: `"obfuscate"`                                        |
| `replacement`  | string                       | No       | Custom replacement (replace mode only)                        |
| `flags`        | string                       | No       | Regex flags (regex type only)                                 |
| `friendlyName` | string                       | No       | Sanitized model-visible label for obfuscate-mode placeholders |

### Examples

#### Plain secrets

```yaml
# Obfuscate a specific API key (default mode)
- type: plain
  content: sk-proj-abc123def456

# Replace a database password with a fixed string
- type: plain
  content: hunter2
  mode: replace
  replacement: "********"
```

#### Friendly names

`friendlyName` adds semantic context to reversible obfuscation placeholders without exposing the secret value:

```yaml
- type: plain
  content: github_pat_abc123def456
  friendlyName: GitHub Token
```

This produces placeholders shaped like `$$GITHUBTOKEN_3P8W5JH1TK2Q:L$$`. The friendly name is sanitized to uppercase letters and digits, capped at 32 characters, and omitted if it sanitizes to an empty value. Invalid optional `friendlyName` metadata does not disable the secret entry; the secret still obfuscates with an unlabeled placeholder. A label is also dropped for a particular placeholder if it would expose a configured literal secret or match a configured secret regex.

Native Responses replay plaintext is obfuscated too, including message text, tool arguments/results, and file/web-search text. Dynamic definitions in `mcp_list_tools`, `tool_search_output`, and `additional_tools` also redact tool/namespace descriptions, shell skill descriptions, MCP annotations, and schema descriptive annotations and examples. Schema constraints (including `enum`/`const`), execution defaults, unknown schema extensions, identifiers, authentication/routing settings, and grammars remain unchanged and outside text redaction. Static `context.tools`, system prompts, and image/file bytes are unchanged.

Native collision values are collected through the same field traversal before redaction, so a value found only in a dynamic definition or search item can invalidate an earlier friendly prefix in history or pending advisor updates. Advisors re-scrub replay and its next-compaction source after maintenance commits, including snapshots containing newly discovered values. Encrypted replay and unknown protocol variants remain opaque; encrypted history cannot be retrospectively inspected or rewritten.

The 12-character hash base is an HMAC of the exact secret under a private per-install key (stored at `~/.omp/agent/secret-placeholder.key`, or `$XDG_STATE_HOME/omp/secret-placeholder.key` on XDG-enabled installs, never sent to a model). This prevents a transcript reader from dictionary-hashing a placeholder back to its secret. Secrets that differ only by case receive independent bases, so seeing one placeholder does not let a provider synthesize another by changing the case hint. If the key cannot be persisted on the lazy built-in-token path, the session warns and uses a process-ephemeral key; obfuscation remains reversible within that process but placeholders are not stable across restarts. A case-hint suffix labels the casing of the redacted value:

| Hint | Meaning                                        |
| ---- | ---------------------------------------------- |
| `:U` | all cased ASCII letters are uppercase          |
| `:L` | all cased ASCII letters are lowercase          |
| `:C` | first cased ASCII letter uppercase, rest lower |
| `:M` | mixed ASCII casing                             |

`friendlyName` on regex entries labels the configured regex entry, not the matched value. Keep regex labels broad enough to be true for every match.

#### Regex secrets

```yaml
# Obfuscate any AWS-style key
- type: regex
  content: "AKIA[0-9A-Z]{16}"

# Case-insensitive match with explicit flags
- type: regex
  content: "api[_-]?key\\s*=\\s*\\w+"
  flags: "i"

# Regex literal syntax (pattern and flags in one string)
- type: regex
  content: "/bearer\\s+[a-zA-Z0-9._~+\\/=-]+/i"
```

Regex entries always scan globally (the `g` flag is enforced automatically). The regex literal syntax `/pattern/flags` is supported as an alternative to separate `content` + `flags` fields. Escaped slashes within the pattern (`\\/`) are handled correctly.

Entries run as `LinearRegExp` (`packages/utils/src/regex/linear-regexp.ts`): JavaScript syntax and matches, with a matcher designed to avoid catastrophic backtracking. It supports Unicode modes (`u` and `v`) and scoped modifiers such as `(?i:…)`. Unicode properties of strings such as `\p{RGI_Emoji}` use native matching only for the individual class, not the full expression. Patterns outside the engine’s supported shapes or size limits can still use the native engine.

#### Replace mode with regex

```yaml
# One-way replace connection strings (not reversible)
- type: regex
  content: "postgres://[^\\s]+"
  mode: replace
  replacement: "postgres://***"
```

## Invalid entries and files

- A missing `secrets.yml` is treated as no entries.
- A `secrets.yml` of any size is read. One that grows while it is read is skipped with a warning. A path that is not a regular file, such as a directory or a FIFO, is skipped without being opened, with a warning.
- A parse failure or non-array document is ignored with a warning.
- Invalid entries are skipped individually with a warning. `type` must be `plain` or `regex`; `content` must be a non-empty string; `mode`, `replacement`, `flags`, and regex syntax are validated as shown above.
- Invalid optional `friendlyName` metadata is dropped without dropping an otherwise valid entry.

## Interaction with automatic detection

Environment variables are collected first, file-defined entries follow, and the built-in credential regex runs last so configured entries see matching content before the generic detector. Duplicate environment values are collapsed within the environment scan. Environment and file entries are not deduplicated against each other, so a plain value present in both is registered twice; both placeholders restore to the same secret, so deobfuscation is unaffected.

## Secrets in stored sessions

The session store keeps every session entry as the agent wrote it, with `file` and `sql` storage alike. A secret that a command prints is in the stored session, and `secrets.enabled` does not change that. Set `secrets.maskSessionStore` to mask the secret values the agent holds before they reach the session store:

```yaml
secrets:
   maskSessionStore: true
```

The setting is off by default and does not depend on `secrets.enabled`. Each session reads it from its own settings at each write, so a change takes effect at the next write. The sessions of one process can differ: for example, two sessions of an ACP host in different projects each follow the settings of their own project. A writer that belongs to no session follows the settings that the process itself runs with, from every layer, the project config included. A caller that forks a session before creating its owner can pass that owner's setting and agent directory as `SessionManager.forkFrom`'s `storeMasking` option; otherwise the fork follows the process settings.

When the setting is on, the agent replaces each value it holds with a marker that names where the value came from. A marker never holds the value.

1. `[REDACTED:env:<NAME>]`: the value of an environment variable that the name rule above takes, and the password of a connection URL in any variable.
2. `[REDACTED:file:<NAME>]`: the content of the file that an environment variable ending in `_FILE` names, other than `PI_SESSION_FILE`, and the password of a connection URL on a line of that file. `<NAME>` is the `_FILE` variable.
3. `[REDACTED:secrets.yml:<label>]`: a `secrets.yml` entry, project or global. That is a replace-mode plain value of any length, an obfuscate-mode plain value of 8 characters or more, and every match of a regex entry. `<label>` is the sanitized `friendlyName`, else `project#<n>` or `global#<n>` for the entry's position in its file.

The agent also masks a cut of a held token or key with that value's marker: any run of 24 characters or more that is part of it, such as the start of a token that a tool's output limit cut off. A token or key is a held value that is one line without white space, is not a JSON object or array, and is not an absolute path that names something that exists or lies in a directory other than `/` that exists. It is held from an environment variable other than a `_FILE` variable, a plain `secrets.yml` value, the content of a `_FILE` file, or a secret read out of a `_FILE` file: the auth broker's bearer and the password of a connection URL. Of a held environment value or plain `secrets.yml` value that is not one token, such as a private key of several lines or a JSON document, the agent holds each line that is a token of 24 characters or more and holds no `://` as a token of its own, with the value's marker; of a JSON document, it takes those lines of each string the document holds. It masks such a line whole, and a cut of it too, unless the line is an account name and the nearest key of its string names no secret, or is an Amazon Resource Name under any key: those are masked only whole. An account name is a host name, or an e-mail address: a local part of 1 to 64 letters, digits and `.`, `_`, `%`, `+` or `-`, then `@` and a host name. A host name is labels of letters, digits and inner hyphens joined by dots, of which the last is 2 to 24 lower-case letters. A connection string such as `app:<password>@db.example.com` or `scott/<password>@db.example.com` is not an account name, because a local part holds no `:` or `/`, so a cut of its password is masked. A string that no key holds, such as a string in an array at the top of the document, counts as under a key that names a secret. A key names a secret when its words, joined by `_`, match the name rule for environment variables, with a plural word also taken as its singular and a number taken apart from the word before it (such as `private_key`, `client_secret`, `apiKey`, `client-key-data`, `tokens` or `key1`), or when it holds the word `passphrase`, `passwd` or `pwd`. So a cut of a body line of a private key, or of a token of a JSON document that is not shaped as an account name, under any key, is masked, while its `-----BEGIN … KEY-----` line, a line of words, a key name of a JSON document and a URL are not, and the `client_email` of a service account key is masked only whole, so a cut of it does not mask the e-mail of another account. A shorter run is not masked, and a value shorter than 24 characters is masked only whole. The content of a `_FILE` file of several lines, and any other held value, is masked only whole, so a URL or a line of it stays as written elsewhere in the stored text.

When two sources hold the same value, an environment variable or a `_FILE` file names it before a `secrets.yml` entry, and the project `secrets.yml` names it before the global one. Among environment variables and `_FILE` files, the one the agent read first names it; at the first write, the agent reads the environment before the files. When a name or a `friendlyName` contains a held value or 24 characters of a held token or key, or a regex entry matches it, the marker uses the index form instead (`#<n>`, `project#<n>`, `global#<n>`). The agent never cuts a marker: a held value that overlaps one replaces it whole. Masking a stored text again gives the same text.

The agent masks any number of held values, of any size; it reads a `_FILE` file only up to 1 MiB, and a `secrets.yml` of any size. Only the held tokens and keys have a bound: about 33 million characters in all, past which the agent cannot build its mask (see below). Where two held values, or a held value and a match of a regex entry, overlap or touch, one marker replaces all the text they cover: the marker of the one that starts first. So no part of either value stays in the stored text.

The agent masks every session entry and the session header, the title slot and the title the store keeps beside it, the editor draft, and the replica that a collab guest writes. It masks the titles indexed for file storage and the recaps journaled for every persistent storage backend in `history.db`. It also masks the `/btw` history records and their title files, in `btw-history/` under the artifacts directory of the session. It masks the output files `<id>.md` and `<id>.json` of a subagent, in the artifacts directory of the parent session; `agent://<id>` serves these files. It masks the transcripts that Hindsight memory retains on its own (`hindsight.retainMode` `full-session`, `last-turn` and `append`), and their outbox copies, before they are sent; the `retain` and `learn` tool writes and the recall queries go to Hindsight as they are.

In an entry, the agent keeps a value as written only where the session format needs it byte for byte: ids and links, the working directories, provider, model, tool and agent identities, values of closed sets, timestamps, hashes, signatures and ciphertext, and image and audio data. It keeps each of these only in its own place in the format, such as the `id` of a tool call or the `encrypted_content` of an OpenAI reasoning item. In an Anthropic compaction record, it also keeps the `opaque` object of each tool change as written, with everything inside it, because the signature of the record covers that object. It keeps each of these only in the shape that the format gives it there: text only as a string, a list of text only as an array, and an object, such as a message, a block or a provider replay record, only as a plain object. It masks the same field in any other shape as it masks any other text: for example a list where the format has text, one object where the format has a list of blocks, a `URL` object or a `bigint`. It masks everything else, whatever its key or its shape: a value under a name such as `id` or `encrypted_content`, or in an image-shaped object, is masked when it is inside tool call arguments, tool result details or custom data. One exception: there, the `data` of an image or of audio in a `content` list of blocks, an `images` list or an `audios` list, of an image under `preview` or of audio under `audio`, when it is a blob reference (`blob:sha256:` and a 64-hex content hash), is kept as written, because that is where the agent stores the reference and a load reads it back. An older entry whose body the [cold store](./session.md#older-entry-bodies-the-cold-store) keeps holds every image and all audio as such a reference, so when the agent writes that entry it also keeps a blob reference in the other places where it stores one and a load reads it back: an `image_url` or `audio_url`, the `result` of a generated image (`image_generation_call`), and the `data` of an image in a list inside a `content` or `images` list. The entry in memory holds the data itself there, so the session file gets the same line whether the entry's body is in memory or in the cold store.

The agent masks each value in the form that the session store writes for it. For a value that is not text, a number, a boolean, `null`, a plain object or an array, such as a `URL` or `Date` object, a `bigint` or an object with a `toJSON` method, the agent takes the JSON data that the store's own serializer writes for that value, and masks that data. The stored copy holds that data, so the agent masks a `URL` object in the details of a tool result as the text that the store writes for it, and the stored copy holds nothing that the store would leave out. A value that the store cannot write, such as a `BigInt` object or an object that contains itself, makes the write fail, as it does with the setting off. Object keys, numbers, booleans and `null` are never masked.

Some parts of an entry must stay exactly as the provider wrote them, so the agent leaves such a part out of the stored copy when masking would change it: a provider replay record (`providerPayload`, such as Cursor history or Gemini native content, and an OpenAI or Anthropic compaction record), the server-tool blocks of a message (tools that the provider ran, with their results) when masking changes one of them, and a snapcompact slot (the history that snapcompact compaction keeps as images). The agent also drops an OpenAI reasoning signature when its summary or its reasoning text holds a value.

The masking changes only the stored copy and a share (below). The live session keeps the real values, so tools, the model provider and the screen get what they got before. The result that a subagent returns keeps the values too. A resumed session, a revived subagent, `agent://<id>` and every reader of the stored transcript get the markers. While a subagent runs and has no output file yet, `agent://<id>` shows its progress from the live subagent session, so it shows the values.

A share (`/share`, `omp share`) is masked with the same values, in every field, whatever `share.redactSecrets` and `secrets.enabled` say. It keeps less than the stored session, because it leaves the machine and nobody resumes it: only what its viewer finds and tells entries by (the ids and timestamps of the session and its entries, their types and roles, the ids that link a label or a tool result, the name of an extension's entry kind) and the base64 of images and audio. So the working directories, links to other sessions, provider, model, tool and agent names, addresses, media types and signatures are masked in a share, where the stored session keeps them. The redaction of `share.redactSecrets` keeps the same few fields. `omp share` follows the settings of the session's own project, and also masks entries stored before the setting was on. A [custom share script](./session-operations-export-share-fork-resume.md#tui-phase-1-custom-share-handler-if-present) gets a file masked the same way, subagent transcripts included. `/export` is not masked: the HTML file is made from the live session and can hold the values.

The `/btw` records that this process wrote keep the values until the history is opened again: after a change of the focused agent or of the session, after a restart, or, in RPC mode, at each command that reads the history from disk again (`btw`, and `get_btw_history` while no question runs). From then on the records show the markers, and a follow-up in that topic sends the markers to the model as history, as a resumed session does.

### How the values are read

- **Environment variables**: the same name rule as the obfuscator, with values of at least 8 characters.
- **`_FILE` variables**: each environment variable whose name ends in `_FILE`, except `PI_SESSION_FILE`: under `file` storage it names the session transcript, not a credential. The agent follows symbolic links and reads only a regular file of at most 1 MiB. It skips a path that is not a regular file without opening it, so a FIFO cannot stop a write or take the data of a program that writes to it. It skips a file over 1 MiB, or one that grows while it reads it, with a warning. It trims the content and keeps it when it has at least 8 characters. It matches the content of a file as one value.
- **`secrets.yml`**: the file in the session's own agent directory, the one the session was created with (normally `~/.omp/agent/secrets.yml`), and the project file (`<cwd>/.omp/secrets.yml`) of each working directory that the session has had in this process, through the same reader and parser as the obfuscator. So a value that the session stored masked stays masked when the session is written again in another project: after `/move`, after `/wt` into a new worktree, which lacks a file that Git ignores, and in a fork or a branch made there. What an earlier project names is then masked in the later one too, also where it is an ordinary word there. The file of a project that the session was never in is not used. Under `--untrusted-project` the agent reads no project file, whose rules could overwrite any text of the stored session: only the environment, the `_FILE` files and the global `secrets.yml` mask it. The next process masks by the project it opens the session in: it loads the marker, never the value. As for a `_FILE`, the agent reads only a regular file, but of any size: it skips a path that is not a regular file without opening it, and a file that grows while it reads it; only the second is logged as a warning.

The agent reads the sources at its first session write, and the project file of a working directory at the first write there. Then, at most once a minute, it reads the environment again and checks each `_FILE` file and each `secrets.yml` for a change. It adds new values and never removes a value, so the old value of a rotated token stays masked. A source that fails (a bad `secrets.yml`, a file it cannot read) is skipped and logged, and the agent reads a file that it could not read again at the next check. The log gives the kind and the name of each source the agent holds (`Session store masking sources`), never a value.

If the agent cannot build its mask, at the first write or after a check that found a new value, that write fails, so no value is written raw. The log names the cause, and the next write tries again. Only that write fails: when it is the `history.db` record of a title or a recap, or the output files of a subagent, the agent skips it, and the rename, the recap and the subagent's result go on.

### Replay of a masked turn

A provider checks some blocks byte for byte when it replays a session. When masking changes a signed thinking, text or tool-call block, the stored copy has no signature. Only a turn that held a secret loses a signature or one of the parts left out above. On resume, an Anthropic model gets such a thinking block as text, and a Gemini model on Vertex can refuse to resume such a turn.

### What masking does not catch

Masking finds a value where it appears exactly as the agent holds it. It also finds the JSON-escaped form of a value. JSON text, such as a printed JSON document, writes a quote, a backslash or a control character such as a newline as an escape (`\"`, `\\`, `\n`). It does not catch:

- a value that an agent transforms in any other way: encoded (for example in base64), cut into parts, or with characters added
- a value shorter than 8 characters, except a replace-mode plain `secrets.yml` value and a match of a `secrets.yml` regex entry
- a value in no source, for example a variable set only in a child shell
- a value that appears or rotates between two checks: it is stored raw until the next check, at most a minute later, and the lines appended before then stay raw until a full rewrite of the session
- a credential in a git configuration value set through the environment (`GIT_CONFIG_VALUE_<n>`)
- the content of a `_FILE` file that is not a regular file, that the agent cannot read, that is larger than 1 MiB, or whose trimmed content is shorter than 8 characters
- a `secrets.yml` that is not a regular file or that grows while the agent reads it, and a `secrets.yml` entry the parser refuses (see [Invalid entries and files](#invalid-entries-and-files))
- part of the content of a `_FILE` file of several lines, or of a path, printed alone, because such a value is masked only whole; part of a line of a held value of several lines, or of a string of a held JSON document, when that line is not a token of 24 characters or more or holds `://`, or is an account name (an e-mail address or a host name, in the shape given above) and the nearest key of its string names no secret, or is an Amazon Resource Name, which are masked only whole; part of a string of a held value that opens like a JSON object or array but is not valid JSON, such as a value with a trailing comma, other than a line of the value that is a token of 24 characters or more; and a run of fewer than 24 characters of a token or key
- a cut of a secret that is shaped as an account name and whose nearest key names no secret, because such a string is masked only whole: for example a token used as the whole local part of an e-mail address, such as an inbound mail address of 32 hexadecimal digits, or a pass phrase of lower-case words joined by dots, such as `correct.horse.battery.staple`, under a key such as `mnemonic` or the `value` of a name and value list
- object keys and numbers, so a value used as the id of a work pool item stays in the keys of the output schema that the agent builds from those ids
- the working directory (but a share masks it), and the ids and the image and audio data that the session format keeps in their own places
- entries, and the `history.db` titles and recaps, written before the setting was on
- the artifacts directory of a session, which a fork or a move takes to the new session as it is. A fork (`/fork`, a branch into a new session, `SessionManager.forkFrom`) and a move (`moveTo`, or the continuation of a session in a new file when it cannot keep writing its own) write every entry again through the mask of the session, but a fork or a continuation copies the artifacts directory as it is (`copySessionArtifacts`, unless the caller disables copying), and `moveTo` moves it as it is. So its subagent transcripts and output files, editor draft and `/btw` history keep the text they were written with, masked only when the setting was on at that write, and its tool artifact files were never masked
- the copies of stored text that render, `session unpack`, archive restore, `gc strip`, the title backfill into `history.db` and the `history.db` repair make (an entry written while the setting was on is masked already)
- every other local file outside the session store, which the agent writes as it is. For example:
   - artifact files with the full output of a command or a tool
   - blobs
   - prompt history, in the same `history.db` as the masked titles and recaps
   - logs
   - `local://` pastes
   - the handoff document that `compaction.handoffSaveToDisk` saves
   - the memory stores, whose own filter removes only some credential-shaped tokens
   - the edit log `edit-blackbox.jsonl`, which the agent writes only when `edit.blackbox.enabled` is on
   - annotation drafts: the agent finds a draft again by a hash of the source that it reviews, so a masked draft would not match the hash and its notes would be lost
- text sent to the model provider, which is the work of `secrets.enabled`

A collab guest masks its replica with its own sources only.

Masking reduces the exposure of a secret. It does not remove it. To remove it, hold no long-lived secret at all, for example short-lived credentials from workload identity federation.

## Older entry bodies on disk

A persisted session keeps the bodies of its older entries in a temporary file under `os.tmpdir()/omp-cold-<uid>/` instead of in memory (see [the cold store](./session.md#older-entry-bodies-the-cold-store)). That file holds each entry as the session holds it in memory: no secret in it is obfuscated or masked, whatever is masked in the session file. The directory is one the account owns alone (mode 0700) and each file is mode 0600. The file is unlinked as soon as it is open, so nothing of it stays on disk once the process ends. Where the platform has no account id (Windows) no such file is made, and the bodies stay in memory, compressed: there is no owner to check the directory against, and a file there takes its directory's access list. For the same reason a full rewrite of a session in SQL storage makes no spool file there and keeps a compressed copy of its body in memory while it is queued; elsewhere its spool, under `os.tmpdir()/omp-spool-<uid>/`, holds the bytes written to the session store, masked as they are there, and is unlinked as soon as it is open.

## Key files

- `packages/coding-agent/src/secrets/index.ts` -- loading, merging, the obfuscator build
- `packages/coding-agent/src/secrets/env-secrets.ts` -- environment variable collection
- `packages/coding-agent/src/secrets/secrets-file.ts` -- the `secrets.yml` parser and the one reader of a secret file (`_FILE` and `secrets.yml`), in a sync and an async form
- `packages/coding-agent/src/secrets/obfuscator.ts` -- `SecretObfuscator` class, placeholder generation, message obfuscation
- `packages/coding-agent/src/secrets/literal-index.ts` -- `LiteralIndex`, which finds which of many literals a text holds with no pattern that grows with a literal; the stored-session matcher searches with it
- `packages/coding-agent/src/secrets/regex.ts` -- regex literal parsing and compilation
- `packages/coding-agent/src/secrets/message-transform.ts` -- provider-context and local-context transforms
- `packages/coding-agent/src/secrets/patterns.ts` -- built-in credential patterns
- `packages/coding-agent/src/secrets/session-store-mask.ts` -- the values and markers of stored-session masking, and the masked `history.db` write
- `packages/coding-agent/src/secrets/session-store-matcher.ts` -- the matcher that finds held values in a text and replaces them with markers
- `packages/coding-agent/src/session/session-entry-mask.ts` -- which fields of a session entry are masked
- `packages/coding-agent/src/secrets/settings.ts` -- `secrets.enabled` and `secrets.maskSessionStore` setting definitions

## See also

- [`auth-broker-gateway.md`](./auth-broker-gateway.md) -- remote credential vault and forward-proxy that keep provider OAuth refresh tokens and access tokens off developer hosts entirely (complementary to in-process obfuscation).
