Composed-form trial (p7t 130ec3b0 merged with fd1bd26d), rerere record of 2027-01-01 10:59:16Z.
rr-cache/<id>/{preimage,postimage}: copy into .git/rr-cache/ and run `git -c rerere.enabled=true merge --no-commit --no-ff fd1bd26d`
on the final CHAIN9 head; rerere replays hunks whose conflict text is unchanged.
rerere-resolutions.patch: preimage -> postimage per file (entries.txt maps id -> file).
post-resolution-fixes.patch: 86b89a12 (raw resolution) -> ec94ee1e (typing fix in #mysqlJournalAttempt, the blob-reference
row's revision argument, oxfmt, and the new file test/session/sql-chain9-reply-bound.test.ts).
