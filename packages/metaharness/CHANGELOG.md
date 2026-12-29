# Changelog

## [Unreleased]

### Fixed

- The edit benchmark over RPC no longer stops collecting a prompt's events before an automatic retry or a switch to a fallback model.

## [19.4.0] - 2026-11-30

### Fixed

- Fixed GitHub Copilot authentication when running with `--no-gateway`. The active credential is now passed as `COPILOT_GITHUB_TOKEN` instead of `GITHUB_TOKEN`, and tokens set explicitly with `--env` are no longer overridden ([#20624](https://github.com/can1357/oh-my-pi/pull/20624) by [@eggpeat](https://github.com/eggpeat)).
