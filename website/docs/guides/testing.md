Write application tests with `maligator:test`. The native driver builds the selected
files as an executable and runs it from the project directory. Projects with
[C libraries](/guides/c-libraries) link their native bindings into the executable.

## Write a test

Create these files in a project with `maligator.build.ts`:

{{example:sum.ts}}

{{example:sum.test.ts}}

```shell
maligator test sum.test.ts
```

The runner lists each passing test. It discovers `*.test.{js,mjs,ts,mts}` and `*.spec.{js,mjs,ts,mts}` when given directories or no explicit files. Every selected test executes on each run. Maligator caches compiled code so an edit can recompile the changed test or application module while reusing unchanged dependencies.

## Filter and repeat tests

```shell
maligator test --run "sum > adds values"
maligator test --shuffle 42 --repeat 3
maligator test --timeout 10000 --bail
```

`--run` matches substrings of the name shown in the report. Use `>` between suites and tests. Selection is stable and serial by default. The callback timeout defaults to 5000 milliseconds. `--shuffle` prints its seed; keep that seed to reproduce the order. `--repeat` reruns the registered suite without recompiling. `--bail` stops after the first failure; ordinary runs complete the selection. A run without a single test, such as one with a misspelled name, fails. So does one in which a test ends the process, and the report names that test.

Use `test.skip`, `test.todo`, and `test.only` for temporary selection. Any `.only` skips non-focused tests and prints a warning. Remove focus before sharing the suite.

## Await asynchronous assertions

```typescript
import { expect, test } from "maligator:test";

test("awaits a value", async () => {
	await expect(Promise.resolve({ answer: 42 })).resolves.toEqual({ answer: 42 });
	await expect(Promise.reject(new Error("unavailable"))).rejects.toThrow("unavailable");
});
```

Return or await promises from test and hook callbacks. Await `.resolves` and `.rejects` matchers so the assertion finishes before the test does. Suite callbacks passed to `describe` must be synchronous. See [matchers](/api/test#Matchers) and [hooks](/api/test#beforeEach) for the exact contracts.

## Watch or isolate a suite

```shell
maligator test --watch --status
maligator test --isolate --concurrency 2
```

Watch mode reuses compiler records. On POSIX, sending SIGHUP to the printed PID reruns unchanged inputs. Add `--watch-failed` to select previously failing files for those unchanged reruns.

Each rerun starts with fresh JavaScript globals, module state, and native process state.
Changing a native input rebuilds its bindings before the next run.

Selected files normally share one application isolate, including module singletons and globals. `--isolate` gives each file separate application state; `--concurrency` runs that many files at a time, and `--jobs` bounds the cores that compile them. The supervisor stops the application process group at the end of each run.

See [CLI test flags](/api/cli#test) for every option.

For tests of the compiler repository itself, follow [Develop Maligator](/guides/contributing).
