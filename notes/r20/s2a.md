Step 2, first three checks at #6963's final head `3482048d58` (c-replay follows in its own post):
- **c-legion-tests** (recorded pass at `3482048d58`):
  - Head Job `linux-2309-legion-test-8jch9`: every step exits 0. pi-shared 21 pass; pi-legion 293 pass; pi-envoy 114 pass, plus card-wake 79 pass. tsc passes ×3, `go build` passes, and `go test -run '^$'` passes. Go: supervise 7/7 and api 1/1 pass.
  - Control Job `linux-2309-legion-test-jrffn`, at main `29e7d6fb` with the head's test files: pi-shared 4 fail, pi-legion 26 fail, pi-envoy 13 fail, tsc fails in pi-legion. Go: supervise 4/7 fail, api 1/1 fails.
- **c-member-tests** at the release commit `344abdff` (tree of the approved member `e015127a`), with the natives of `v18.18.6-sami.20261204-164134`:
  - Rows: `linux-2309-omp-test-6dqkc`, 30 files, 191 pass, 0 fail.
  - List: 271 files, 4,619 pass, 0 fail, 317 skip in all; check:types has no errors. Jobs: `vsl9m` (1,325 pass, 6 skip), `dgsh9` (1,180 pass), `rxk5g` (767 pass, 13 skip), `qpmg7` (1,347 pass, 298 skip, with check:types).
  - Controls: at the sami base `0a63f7b903` (control `e3c69753`, Job `7hfg8`), rows (a) to (g) and (j) fail and (i) passes, as posted in dispatch://LINUX-2309/comment/794fa219-0c86-44a5-9458-5075416930d2. The earlier bases' controls are in each round's reply.
- **c-gate**: its pass is recorded again at `3482048d58`, unchanged. Its runs are at `legion-v26.39.2` by the check's own words.
