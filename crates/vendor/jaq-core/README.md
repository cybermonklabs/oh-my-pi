# jaq-core (vendored)

Vendored copy of [jaq-core 3.1.1](https://crates.io/crates/jaq-core/3.1.1), licensed under MIT. The workspace's `[patch.crates-io]` routes `pi-builtins`, `jaq-std`, `jaq-json`, and `jaq-fmts` through this copy so they share the same interpreter types.

## Local changes

- `src/data.rs`: `DataT` exposes an opt-in cancellation predicate, an opt-in hook that sees each value array collection (`[f]`) keeps, and an opt-in hook that does the addition of `+` and `+=`; existing consumers pay for none of them.
- `src/filter.rs`: `Id::run`, `Id::paths`, and `Id::update` poll before each yielded value. This interrupts nested streams feeding array collection, reductions, recursion, and path updates even when the outer filter has not produced its first output. Cancellation ends iteration without reporting a jq error; the host shell reports its own abort or timeout status. With `DataT::CHECK_COLLECT`, `[f]` passes each value to `DataT::collect` before it keeps it, so a host can end an array that holds too much with an error. With `DataT::CHECK_ADD`, `l + r` and `l += r` add through `DataT::add`, so a host sees each sum (an array, a string or an object that `reduce` grows; jaq-json's `Add` itself is not vendored) and can end it with an error.
- `Cargo.toml` and `BUILD.bazel`: workspace build wiring. The original crate's examples and standalone tests are omitted; its interpreter source is unchanged beyond the cancellation, collection and addition hooks.

Remove this fork when upstream exposes equivalent per-invocation cancellation, collection and addition hooks.
