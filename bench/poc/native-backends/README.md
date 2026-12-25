# Native backend measurements

Run these tools from a Maligator checkout with Node and its installed dependencies. A
checkout passed for measurement needs its own dependencies. `--repository` supplies a
Git repository containing the frozen source commit when the tools run from an archive.
Reports default to `.cache/poc/native-backends/`.

## Raw objects

```sh
nice -n 15 node bench/poc/native-backends/objects.ts record /path/to/old --out .cache/old.json
nice -n 15 node bench/poc/native-backends/objects.ts record /path/to/new --out .cache/new.json
node bench/poc/native-backends/objects.ts compare .cache/old.json .cache/new.json
```

The full recording resolves the compiler and Express graphs with the frozen driver's
package lock and adds the far-branch case from the compiler tests. It records the
SHA-256 and size of each verified, unplaced family object, plus its machine instructions
and code bytes. Mach-O uses minimum OS and SDK 15.0. ELF uses each architecture's baseline.

`--quick` selects the far-branch source and one option set per target. `--jobs` sets the
number of compiler processes. `--allow 'workload:module#family'` may be repeated on
`compare` for intentional byte changes. Each entry must match an actual byte change.
`--x64-allocation linear-scan --x64-allocation spill-only` records the x64 sets once per
allocation. A revision whose x64 code has no allocator takes no such option.

`compiler-adapter.ts` owns each checkout's compiler API bindings. The tool uses the
measured checkout's adapter when present and supplies its own for older snapshots.
`discover.ts` reads the graph from the pinned driver. Keep the frozen commit fixed
across revisions to preserve comparability.

## Ceilings of x64 changes

```sh
nice -n 15 node bench/poc/native-backends/ceilings.ts
```

The command emits the frozen sources and reads from their x64 machine code what a change
to the backend could save at most: loads that an instruction could take as its memory
operand, 32-bit branches whose target is within reach of an 8-bit one, traffic with the
frame, and uses of `rbx`. It also emits them with fewer registers kept across calls and
with every value in the frame, since the step from each to the next bounds what another
register or splitting an interval can add. The counts are static. Those inside loops say
more about speed, and none of them weighs how often the code runs.

## Compile cost

```sh
nice -n 15 node bench/poc/native-backends/cost.ts /path/to/old /path/to/new \
  --baseline-pack /path/to/old/pack.json --candidate-pack /path/to/new/pack.json
```

The cost command runs on arm64 macOS and uses the calling thread's retired-instruction
counter. It measures each family from planning through object verification. Each
process emits one target over the frozen compiler graph. Two runs of the baseline
measure the identical-run spread. The paired runs alternate which checkout goes first.
`--host node` runs only the Node host. The native host is built with each checkout's
compiler and pack. When both hosts run, the tool checks raw object parity between them.

## Generated code score

```sh
nice -n 15 node bench/poc/native-backends/count.ts /path/to/checkout \
  /path/to/arm64/pack.json /path/to/x64/pack.json
```

The score uses macOS retired instructions for ARM64 and Callgrind in a Linux amd64
container for x64. Each workload's output must match Node. Counts subtract the empty
workload and divide by the number of iterations or recursive calls. The x64 build uses
`ld.lld` from the cached pinned Zig. On macOS, the tool starts OrbStack when Docker needs
it and OrbStack is stopped.
