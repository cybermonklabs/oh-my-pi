The `sami` release that carries the approved member is cut.

- **Tag:** `v18.18.6-sami.20261204-164134` (https://github.com/cybermonklabs/oh-my-pi/releases/tag/v18.18.6-sami.20261204-164134).
- **Commit:** `344abdffaab9a3b0785701af38be6b0bc9f4fb6b`, "release: sami". Its parents are:
  - `0a63f7b903` (`sami`'s tip before the cut, the carrier, which holds every member of `v18.18.6-sami.20261204-094212`);
  - `e015127a78` (`legion/LINUX-2309-v6`, the approved member head).

  The tree is `e015127a`'s, because the member already descends from `0a63f7b903`.
- **linux-x64 archive:** `omp-v18.18.6-sami.20261204-164134-linux-x64.tar.gz`, 174,678,320 bytes, sha256 `ccba0b8cd590158e1a2dd44de7450e19ff3e740384b0a44215d6250ac5a28bfa`.
  - GitHub's asset digest gives this sha256, and so does `sha256sum` of the downloaded archive.
  - `gh attestation verify` accepts the archive as built from `344abdff` by `sami-build.yml` at `refs/heads/release-candidate`, on a push, in run 47378461605.
- **Workflow runs** (`sami-build.yml`, the procedure in its header):
  - The candidate run, from the push to `release-candidate`, was green: https://github.com/cybermonklabs/oh-my-pi/actions/runs/47378461605. It ran the carry check, `MODULE.bazel.lock` (current, no regenerated lock), the version, `release_binary` for linux-x64 and darwin-arm64, and the attestation.
  - The publish run, from the fast-forward of `sami`, was green: https://github.com/cybermonklabs/oh-my-pi/actions/runs/47379856076.
- **Before the cut:** `sami`'s tip was still `0a63f7b903`, with newest release `v18.18.6-sami.20261204-094212`, so no member file had moved. `release-candidate` and `sami` both moved by fast-forward from `0a63f7b903`; nothing was force-pushed.

Next: cybermonklabs/legion#6963 moves `.omp-pin`, `ARG OMP_SHA256` and the Oh My Pi row of `.github/ci-tools.yaml` to this release.
