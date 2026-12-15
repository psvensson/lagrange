# The raft-rs 0.7 WASM binding the `raft-rs-wasm` backend loads

This directory is the **production `raft-rs-wasm` consensus backend's binding**:
the Rust fork, its pinned toolchain, its build recipe, the built artifact the
backend loads, and the raft-rs 0.7 sources the host contract is cited against.

It lives under `vendor/raft-rs-wasm/` (outside `src/` so generated wasm-pack
output is not walked as handwritten JavaScript source, while shipped via
`package.json` `files`) because the backend it serves is the production
consensus backend loaded by `src/raft/raft-rs-binding-owner.js`.

Its immediate history is the fork initially created during the quest
`raft-backend-evaluation` (tag `raft-backend-evaluation/round-3-rejected-tree`
for the three-fix intermediate build), then extended with the fourth fork fix
(tagged recoverable binding refusals `{kind: "raft-rs-refusal", message}`),
the fifth (a leader that applies its own removal steps down), the sixth
(in-place `MemStorage` compaction via `compact_log`), the seventh (default
`max_inflight_msgs = 8` matching the 8 MiB per-peer consensus buffer, with
optional positive `maxInflightMsgs` override), the eighth (`persist_ready`
clamping `MemStorage` `hard_state.commit` to `compacted_snapshot_index` before
`advance_append`), the ninth (`propose_batch(handle, entries)` single-`MsgPropose`
multi-entry proposal primitive), the tenth (fused per-group Ready primitives
`poll_ready` and `tick_and_poll_ready` returning `null` on quiet polls and
fast-advancing storage-empty, apply-empty Readies in a single WASM crossing),
and the eleventh (explicit `ReadOnlyOption::Safe`, `read_index(handle, rctx)`
with empty/leader/current-term-commit/transfer guards, and `readStates`
exposure on both `JsReadyOut` and fast-advanced `JsPollReadyFastOut`).
`pkg/raft_wasm_bg.wasm` and `pkg/raft_wasm.js` here are the checked-in eleventh
build attempt recorded in `artifact-digest.json`, and a test re-computes their
digests and verifies agreement with `reproducibility.checkedInArtifactIsAttempt`.

The fork starts from raft-logic's `native/raft-wasm` crate (raft-logic 0.3.14,
repository head 918d481) and adds the raft-rs configuration and persistence
primitives that binding does not have. The owner's raft-logic repository is not
modified and nothing here is upstreamed.

## Exact toolchain the checked-in artifact was built with

| Tool | Version |
| --- | --- |
| rustc | `rustc 1.98.0 (88d9e12ae 2026-08-18)` |
| cargo | `cargo 1.98.0 (797e8a9bc 2026-08-05)` |
| wasm-pack | `wasm-pack 0.13.1` |
| wasm-bindgen (crate) | `0.2.104` |
| target | `wasm32-unknown-unknown` |

`rust-toolchain.toml` pins the channel and the target, so a rebuild on this
machine uses the same compiler without being told to.

## The crate under integration, and its checksums

Taken from `Cargo.lock` in this directory. These are the crates.io checksums
of the exact sources the artifact was compiled from.

| Crate | Version | Checksum (sha256, as crates.io records it) |
| --- | --- | --- |
| raft | 0.7.0 | `f12688b23a649902762d4c11d854d73c49c9b93138f2de16403ef9f571ad5bae` |
| raft-proto | 0.7.0 | `fb6884896294f553e8d5cfbdb55080b9f5f2f43394afff59c9f077e0f4b46d6b` |
| protobuf | 2.28.0 | `106dd99e98437432fed6519dedecfade6a06a73bb7b2a1e019fdd2bee5778d94` |
| wasm-bindgen | 0.2.104 | `c1da10c01ae9f1ae40cbfac0bac3b1e724b320abfcf52229f80b547c0d250e2d` |
| serde-wasm-bindgen | 0.6.5 | `8302e169f0eddcc139c70f139d19d6467353af16f9fce27e8c30158036a1e16b` |
| base64 | 0.22.1 | `72b3254f16251a8381aa12e40e3c4d2f0199f8c6508fbecb9d91f575e0fbb8c6` |
| getrandom | 0.2.16 | `335ff9f135e4384c8150d6f27c6daed433577f86b4750418338c01a1a2528592` |
| slog | 2.8.2 | `9b3b8565691b22d2bdfc066426ed48f837fc0c5f2c8cad8d9718f7f99d6995c1` |

## The build command

```sh
wasm-pack build --release --target nodejs
```

Run from this directory. Output lands in `pkg/`; `pkg/raft_wasm.js` and
`pkg/raft_wasm_bg.wasm` are committed, `target/` is not. wasm-pack writes a
`pkg/.gitignore` containing `*`, which is removed after each build so the
artifact can be checked in.

Fetching the dependencies needs network access once (`cargo fetch`). The
checked-in artifact was NOT rebuilt when the binding moved here: moving files
cannot change their bytes, and the digests prove it.

## The raft-rs 0.7 sources under `raft-0.7.0/`

`raft-0.7.0/` holds the raft-rs files the host contract in
`src/raft/raft-rs-host-contract.js` cites, vendored so a citation resolves
from the repository alone rather than from whatever a machine happens to have
in its cargo registry. They are third-party sources under the Apache-2.0
licence kept beside them in `raft-0.7.0/LICENSE`, unmodified.

The provenance chain is recorded in `artifact-digest.json` under
`citationSources` and is checked by a test:

1. `raftCrateChecksum` is the sha256 crates.io records for the published
   `raft 0.7.0` `.crate` tarball, and it is also what `Cargo.lock` records for
   the dependency this artifact was compiled from.
2. Each vendored file was extracted from that tarball, and its own sha256 is
   recorded under `citationSources.files`.

Vendored: `src/lib.rs` (the crate's documented Ready-loop contract and its
safety note), `src/raw_node.rs` (what `advance_append` and `advance_apply`
do), `src/raft_log.rs` (the refusal a restart makes when applied runs past
commit) and `examples/five_mem_node/main.rs` (the reference loop). Where the
documented steps and the example disagree, the safety note governs; the host
contract cites both sides.

## Artifact integrity and build reproducibility are separate

A digest test proves the `.wasm` the backend loads is the `.wasm` recorded in
`artifact-digest.json`. That is required, and the loader refuses a mismatch.

Whether the recipe reproduces byte for byte is a separate, measured question,
recorded in `artifact-digest.json` under `reproducibility`. It is reported as
found and is not required to be identical.

What was found for the fifth fork fix (attempts 5 and 6, the recorded command
run from this directory twice with `cargo clean` between): the JavaScript glue
is byte-identical; the two `.wasm` files have the same size and their
WebAssembly text (`wasm-tools print`) differs only in the order of four
wasm-bindgen cast imports (`__wbindgen_cast_*`) and the indices that follow
from it. The `.wasm` also embeds the absolute path of the cargo target
directory (raft-proto's generated `eraftpb.rs`), so a build in another
checkout differs in that string as well. Attempt 5 is the one checked in; it
was built into a scratch `--out-dir`, compared, and then copied into `pkg/`
with `artifact-digest.json` updated, and `cargo clean` removed `target/`.

## What this binding exposes, and what it deliberately does not

Added over upstream, all raw raft-rs operations:

- `propose_batch` (multi-entry `MsgPropose` submission with empty, `Uint8Array`,
  and `StateRole::Leader` guards)
- `read_index` (quorum-backed `ReadOnlyOption::Safe` read barrier with empty,
  `StateRole::Leader`, `commit_to_current_term()`, and `lead_transferee` guards)
- `propose_conf_change_v2`, `apply_conf_change`, `decode_conf_change_entry`,
  `conf_state`, `set_conf_state`
- `persist_commit_index` (the LightReady commit index upstream could return
  but not store), `compact_log`, `export_persisted_state`, `poll_ready`,
  `tick_and_poll_ready`
- `status` extended from `{lead, raftState}` to the full raft-rs `Status`
  including `term`, `vote`, `commit`, `applied`, `pendingConfIndex`,
  `promotable` and per-peer `progress`
- `create_node` now honours `bootstrap.confState` (upstream decoded and
  discarded it), a `learners` list, and `applied`
- `wasm_memory_bytes` and `handle_count`, measurement primitives

Not added, on purpose: `addNode`, `removeNode`, `addLearner`, `promote` or any
other membership convenience. Adding a learner, waiting for it to catch up,
promoting it and removing the old voter is Lagrange policy, not binding
policy, and a test asserts that no such name exists in the built glue.

## Fixes this fork makes to the upstream binding

Each was found by driving the binding and is measured before and after:

1. **`with_node` no longer holds the handle-table borrow across the call.**
   A raft-rs `fatal!` (for example `to_commit N is out of range`, reachable
   from a peer's heartbeat) panics; on `wasm32-unknown-unknown` the panic
   strategy is abort, so nothing unwinds and the `RefCell` guard is never
   dropped. Upstream then trapped `RefCell already borrowed` on EVERY later
   call on EVERY handle, `create_node` and `free` included - one group's
   fatal killed every group sharing the runtime. The node is now taken out
   of the table for the duration of the call, so a fatal costs exactly the
   group that caused it.
2. **`decode_conf_change_entry` errors on undecodable base64.** Upstream's
   `unwrap_or_default()` turned corrupt bytes into an empty change list,
   which is a valid request to LEAVE a joint configuration.
3. **`pending_conf_index` crosses as a decimal string**, like every other
   sixty-four-bit value.
4. **Recoverable binding errors cross as `{kind: "raft-rs-refusal", message}`.**
   The runtime owner can therefore distinguish a returned raft-rs refusal
   from a WASM trap at the invocation boundary without classifying a generic
   JavaScript exception by type or message.
5. **A leader that applies its own removal steps down in the same
   `apply_conf_change` call.** raft-rs 0.7 keeps a leader that applied a
   configuration in which it is no voter (removed, or demoted to a learner)
   leading, and says so itself (`raft.rs` `post_conf_change`: "This node is
   leader and was removed or demoted ... TODO(tbg): step down (for sanity)
   and ask follower with largest Match to TimeoutNow (to avoid
   interruption)"). A removed leader has no `Progress` for itself, so
   `step_leader` drops every proposal, its heartbeats keep the remaining
   voters inside their check-quorum lease so none of them campaigns, and
   `maybe_commit` and `on_persist_entries` unwrap the `Progress` it lacks.
   A host cannot end that leadership through `RawNode`, and no producer
   check can prevent it: leadership can return to the removed replica after
   another leader proposed its removal and before the entry commits. The
   binding now does what the TODO names: it sends `MsgTimeoutNow` (the
   message raft-rs's own transfer sends) to the remaining voter with the
   highest matched index, the lowest id on a tie, when that voter holds the
   whole log, and calls the crate's public `become_follower(term,
   INVALID_ID)`, the transition raft-rs's own check-quorum makes. The
   messages leave through the host's ordinary drain; when a Ready is
   outstanding they are handed out with its `LightReady`, because
   `advance_append` refuses messages queued by a node that no longer leads.
   No export is added and no other state is touched: a voter, a follower and
   a leader that stays a voter are unaffected.
6. **`compact_log(handle, compact_index)` compacts `MemStorage` in place.**
   Re-seeding via `seed_storage` forced the host to read the uncompacted
   SQLite log and serialize it back across JS/WASM, while `MemStorageCore::compact()`
   alone drains `entries` without advancing `snapshot_metadata` (causing
   `first_index()`/`last_index()` to regress and `MemStorage::snapshot()` to
   panic when `entries` empties). `compact_log` builds a fresh `MemStorage`
   with `snapshot_metadata` at `compact_index`, appends only the in-memory
   suffix, pins `hard_state.commit` to `compact_index`, and swaps it into
   `RawNode`, freeing compacted entry buffers and vector capacity back to the
   WASM allocator without touching SQLite.
7. **`create_node` caps `max_inflight_msgs` to `8` by default** (with an
   optional positive `maxInflightMsgs` override; `0` is refused explicitly).
   `raft::Config::default()` sets `max_inflight_msgs = 256`, which allowed up to
   256 × 1 MiB outbound appends per peer against the 8 MiB per-peer consensus
   buffer cap (`CONSENSUS_MAX_PEER_BUFFERED_BYTES`).
8. **`persist_ready` clamps `MemStorage` `hard_state.commit` to
   `compacted_snapshot_index` before `advance_append`.** Without clamping prior
   to `advance_append`, `MemStorage::snapshot()` read the higher `rd.hs().commit`
   when emitting `MsgSnapshot` to a lagging follower, producing a snapshot index
   ahead of the durable compacted snapshot boundary and livelocking catch-up
   acknowledgement.
9. **`propose_batch(handle, entries)` submits a non-empty batch of
   `EntryNormal` payloads in a single `MsgPropose`.** Calling `propose()` `k`
   times invoked `step_leader` `k` times and emitted `k` separate 1-entry
   `MsgAppend` messages per follower, forcing followers into `k` separate
   `FULL` syncs. `propose_batch` refuses empty arrays (before `raft-rs`
   `fatal!("stepped empty MsgProp")`), validates every element is a
   `Uint8Array`, enforces `StateRole::Leader` before calling `n.rn.step(m)` (so
   a follower never forwards `MsgPropose`), and lets `raft-rs` append all `k`
   entries and invoke `bcast_append()` once (respecting `max_size_per_msg =
   1 MiB`).
10. **`poll_ready(handle)` and `tick_and_poll_ready(handle)` fuse per-group
    Ready polling and storage-empty Ready fast-advance inside WASM.** Quiet polls
    return `null` with zero serde allocation; Readies with no snapshot, no
    entries, no `HardState`, no committed entries, no `removed_leader_messages`,
    and `must_sync == false` extract `softState`, `readStates`, and outbound
    messages, call `advance_append` (asserting `LightReady` has no
    `commit_index` and no `committed_entries`, and preserving any
    `light.messages`), call `advance_apply`, and return `{fastAdvanced: true,
    hasMoreReady, softState, messages, persistedMessages, readStates}` in one
    crossing; all other Readies are retained in `pending_ready` and returned as
    `{fastAdvanced: false, ready}` for the host's full durable persistence and
    apply loop.
11. **`create_node` explicitly sets `ReadOnlyOption::Safe`, `read_index(handle,
    rctx)` exposes quorum-backed `ReadIndex`, and both `JsReadyOut` and
    `JsPollReadyFastOut` carry `readStates`.** `read_index` refuses empty
    contexts, non-leaders, leaders that have not committed in their current
    term, and leaders with an active leadership transfer via tagged refusals,
    returns `{term, committed}`, and allows pure quorum-confirmation `ReadState`
    Readies to stay on the 1-WASM-crossing / 0-SQLite-tx fast path.
