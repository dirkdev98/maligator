# Profiling

`build --profile` links a runtime that samples while the program runs. Set
`MAL_PROFILE_CAPTURE` when you start the executable:

```sh
app=$(node ./src/index.ts build app.mjs --production --profile)
MAL_PROFILE_CAPTURE=app.profile "$app"
```

This needs a source checkout, since an installed CLI has no runtime pack with the
sampler. Without the variable the program doesn't record.

The program writes the capture when it exits or when SIGINT or SIGTERM stops it. The
file starts with `MALPROF7`, followed by the records and their stack frames.
`app.profile.symbols.jsonl` beside it has a row with the name and file of each function
and a row with the line and column of each position. Match a frame's function and
position IDs to those rows. The repository has no tool that turns a capture into a report.

| Variable                  | Effect                                                               |
| ------------------------- | -------------------------------------------------------------------- |
| `MAL_PROFILE_CAPTURE`     | Path of the capture                                                  |
| `MAL_PROFILE_INTERVAL_US` | Sampling interval in microseconds, 1000 to 1000000, 10000 by default |
| `MAL_PROFILE_IDENTITY`    | 64 lowercase hexadecimal characters, written to both files           |

A signal asks for a sample, and the runtime records the JavaScript stack at its next
safe point. A long native call therefore delays a sample, and the record of a CPU sample
keeps that delay. A stack keeps its innermost 256 frames. Allocations are sampled about once per
512 KiB. The capture also records when garbage collections begin and end. Only the first
isolate records its stacks; the sampling clock counts CPU time of the whole process,
workers included.

To see every allocation, this runtime makes all objects itself. In a normal build,
compiled code makes most small objects without a call, so allocating costs less there than
a capture shows.

For a native profiler such as `sample`, `perf` or Instruments, build with `--profile`
too.

Compare two revisions with [the benchmark workflow](benchmarking.md). One capture shows
where time goes, not whether a change helped.
