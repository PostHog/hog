# Upload hashes

These tests guarantee that a change to hog doesn't break the hashes of what it uploads.
PostHog stores a content hash per chunk ID, and a re-upload with a different hash fails with `content_hash_mismatch`.
So if hog writes one byte differently for the same file, uploads fail for every project that already uploaded that file.

The suite also holds the module `hog schema pull` writes, so an update of hog doesn't change a project's generated code.

Each test compares hog with a checked-in golden. The goldens never come from hog's own output, because then a broken hash could be recorded as the right one.
They were recorded with another CLI that uploads the same files, called the recording CLI here. "Regenerate the goldens" says which one.
The tests need only hog-worker, which `bun run unit` builds from `worker/` first. `cargo test` in `worker/` checks the container goldens.

## What is compared

| Test                          | Golden                                                            | Recorded with                                                                 |
| ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `worker/src/upload_hashes.rs` | The content hash of a symbol set container, for 47 inputs         | `cli/examples/hog_parity_oracle.rs`, which calls the recording CLI's own code |
| `e2e.test.ts`                 | Every request the CLI sends, the uploaded bytes and the exit code | The recording CLI against `fake-server.ts`                                    |

Every scenario runs the real CLI, so the files it writes and the bytes it uploads come from hog-worker.
`upload_hashes.rs` puts each input into a container with the worker's own code, which checks that the worker's zstd still writes the recorded bytes.

The container inputs sit on every boundary where libzstd's streaming output can differ from one-shot compression: exact multiples of the 128 KiB block, the 2 MiB window, and inputs up to 32 MiB.
`inputs.ts` generates them from a seed, so large inputs are never checked in, and `upload_hashes.rs` generates the same bytes.

The end-to-end scenarios cover a first upload, a re-upload of chunks PostHog already has, the multipart POST path, content and release conflicts with and without `--force` and `--skip-on-conflict`, check and start failures, and releases from flags and from git.

JavaScript scenarios also compare every file in the folder after the run, because `inject` rewrites bundles and maps, and `--delete-after` removes references and maps.
They run on real bundler output in `bundles/` (esbuild, rollup, webpack and terser, with and without native debug IDs) and on the edge cases in `js-fixtures.ts`.
`js-process-bun-cjs` compares hog's `process` with a recorded `upload` of the Bun CommonJS bundle in `bun/`: inject stops that bundle from running, so hog leaves it as it is and has to send the same upload.
Symbol-set mode mints random UUIDv7 chunk IDs, so `js-inject-symbol-set` compares where the IDs go, not their values.
The symbol-set upload scenarios then start from the files the recording CLI wrote in that scenario, so their content hashes are compared exactly.

Native scenarios compare `hog error-tracking upload` with the recording CLI's `symbol-sets upload`, which takes ELF files, Mach-O files and dSYM bundles from one folder.
`native/build.sh` builds the binaries from the small C files in `native/src/` with Xcode's clang and ld.lld. Their DWARF records `/tmp/hog-parity-native` as the build folder, so renaming that folder means new binaries and new goldens.
The fixtures cover a fat dSYM, loose Mach-O DWARF files, files without debug info or a build ID, and two files that share a build ID.
The `--include-source` scenarios put `native/src/` back in that folder first with the `setup` hook, and one scenario leaves it empty to cover sources that can't be read.
That folder is outside each scenario's project, so hog runs those scenarios with `--source-root /tmp/hog-parity-native`, which the recording CLI needs no flag for.
The `--source-root` scenario replaces `badge.c` with a link into a sibling folder whose name starts with the source root's, so its canonical path is outside the root and it is left out.

The `release`, `extract` and `download` scenarios compare requests and the files each CLI writes. The `schema-pull` scenarios do the same for each language, and for a types-only TypeScript module (`--sdk none`) written to the default path, a folder, and the path and SDK saved in `posthog.json`. The fake server stores symbol sets for download, built by the test-only writer in `symbol-set-writer.ts`, which both CLIs only read.

`real/` holds real Xcode, Rust and React Native output from getsentry/symbolic's test fixtures, with their MIT license. The `real-` scenarios run uploads, `--include-source`, `inject` and `clone` on them.

Hermes scenarios run the React Native steps in order with `before`: inject the Metro bundle, clone into the composed map, then upload.
The files in `hermes-fixtures.ts` are hand-written, with the Metro and Hermes keys, odd numbers and escapes that the serializer has to reproduce.

## What is normalized

`normalize.ts` rewrites only values that are random by design:

- upload run and attempt IDs (UUIDv7)
- the key order of `content_hashes` and release `metadata`, which the recording CLI writes in hash-map order
- the order of `symbol_sets` in request bodies, which follows the recording CLI's unsorted folder walk
- the order of object-storage uploads within one batch, which run in parallel
- random UUIDv7 chunk IDs in files, for scenarios marked `randomIds`
- `posthog.json`, for scenarios marked `schemaConfig`: hog keeps other keys and adds `$schema`, the recording CLI writes keys in hash-map order, and each CLI stamps its own `updated_at`. The file is compared by its content with sorted keys
- the `/api/environments/<id>/` prefix, which becomes `/api/projects/<id>/`: hog reads event definitions from the first and the recording CLI from the second

A golden lists only the files a run created, changed or deleted. Files over 2 KB are stored as their SHA-512, so goldens stay small and still catch every changed byte. A scenario that another one starts from sets `fullSnapshot` to keep whole files.

- the multipart boundary
- the user agent: hog sends `hog/<version>`, the recording CLI its own name

Everything else is compared byte for byte, including the field order of every JSON body.

## Regenerate the goldens

The recording CLI is [`posthog-cli`](https://github.com/PostHog/posthog/tree/master/cli), the Rust CLI in the `cli/` folder of PostHog/posthog. It is frozen, so an existing golden has no reason to change.
Run the recorders to add a scenario. `recording-cli.Cargo.lock` is a copy of its `cli/Cargo.lock`.

Build both Rust binaries in a checkout of PostHog/posthog, then run the recorders from the root of this repository:

```bash
POSTHOG=../posthog
(cd "$POSTHOG/cli" && cargo build --release && cargo build --release --example hog_parity_oracle)
TARGET=$(cd "$POSTHOG/cli" && cargo metadata --format-version 1 --no-deps | jq -r .target_directory)
bun test/upload-hashes/record-containers.ts "$TARGET/release/examples/hog_parity_oracle"
bun test/upload-hashes/record-e2e.ts "$TARGET/release/posthog-cli" <scenario name>
```

Keep one bundle per folder in new JavaScript fixtures: the recording CLI's walk order decides which bundle wins a shared map or a duplicate chunk ID.

A changed golden means the same file now uploads with another hash. Fix the change to hog instead of the golden.
