Start with the diagnostic and the command that produced it. Keep the entry, configuration, Maligator version, and working directory when reporting a failure.

## No entry or configuration file

Run `maligator init` to create a config, or pass an existing entry explicitly: `maligator run src/index.ts`. For `config file not found`, verify the path relative to the current directory. Maligator does not search ancestors. See [configuration resolution](/guides/build-configuration).

## The installation is damaged

This error names a file of Maligator's own packages that is missing or changed. Install `@maligator/cli` again. If `@maligator/cli-<platform>` is not installed at all, your package manager skipped optional dependencies: install again with them.

## A build for another target needs a package

`@maligator/runtime-<platform>` has to be in the project, at the version of your CLI. In CI, or when it isn't clear which package manager your project uses, the build doesn't add it and prints what to run instead. Do that once and commit the change. Maligator doesn't read packages under Yarn's Plug'n'Play, so set `nodeLinker: node-modules` in `.yarnrc.yml`.

## Unknown import or missing global

If the editor cannot resolve `maligator:workers`, load [the package types](/guides/typescript). If the compiler rejects a `node:` import or you cannot call a Web API, check [Compatibility](/compatibility).

## Compile error locations

Syntax errors, invalid JSON modules, and unresolved imports show `file:line:column` when the compiler has a source location. The code frame shows the source line with a caret marking where to look. Here the caret points to a semicolon where the parser expected an initializer.

```text
/projects/example/src/index.ts:1:16: syntax error: Unexpected token: ';'
  const answer = ;
                 ^
```

## Runtime stack traces

For an uncaught error, start with the first stack frame in your code. The frame gives the function and its original source path, line, and column. Read the following frames to see the callers. A module's own frame can appear as `<anonymous>`. Use `maligator run --verbose` when you also need build diagnostics.

## Edits are slow to trigger a rebuild

`dev` watches filesystem events where available and polls file identities as a fallback. On a filesystem that misses events, such as some mounted volumes, a rebuild starts after the next scan detects the change. Run `maligator dev --verbose` to see the watched root. Check that the file is an entry, a dependency, an asset, the build config, or one of its imports.

## Eval or RegExp is disabled

`eval is disabled in this build` means a dynamic compilation call ran under the default `engine.eval: false`. Set `engine.eval: true` to embed the runtime compiler, or `"compile-check"` to reject statically visible calls during the build instead. A `TypeError` mentioning `engine.regexp is false` means executed code needed the matcher. Enable RegExp or use string-only operations. See [engine choices](/guides/build-configuration).

## A module is missing at run time

For a disk path, `the program does not contain it` means the file exists but the build did not include it. Import it with a literal specifier, or set `engine.eval: true` to [load modules from disk](/guides/build-configuration#load-modules-at-run-time). For a `node:` module, follow `Import it by its literal name` to link it into the program.

`ERR_METHOD_NOT_IMPLEMENTED` means the program resolved a Node.js function or class but Maligator supplies only a throwing stub. A check such as `typeof serialize === "function"` can succeed. Check the member on [Compatibility](/compatibility#node).

## Import syntax is rejected

For `The import keyword can only be used with the module goal`, check the nearest `package.json`. Set `"type": "module"` for `.js` and `.ts` files, or use `.mjs` and `.mts`. This also enables top-level `await`. See [ES module setup](/guides/typescript#use-es-modules).

A static JSON import needs its type attribute, as in `import settings from "./settings.json" with { type: "json" }`.

## Worker entry or admission fails

Use a static string literal and `import.meta.url` in [createWorkerUrl](/api/workers#createWorkerUrl). Await `ready` to separate startup failure from task failure. `NotSupportedError` indicates a host without threads; [capabilities](/api/workers#capabilities) reports host facilities.

`QueueFullError` means a task or message was not admitted. Reduce concurrent submission or use a bounded `map` window. `DataCloneError` points to a value or transfer-list problem. Failed admission preserves transferable ownership; an accepted submission moves it immediately. Handle synchronous throws as well as promise rejections.

A shutdown that never finishes can be a task that does not settle after cancellation. Check [cooperative cancellation](/guides/workers/cancellation) before increasing timeouts.

## Asset inclusion fails

A declaration the compiler rejects names its file and line: pass a string literal specifier and literal options, and call `embedFile` or `embedDirectory` directly. A build that fails to embed names the declared path: check it relative to the declaring module, confirm each `include` pattern matches a regular file, and remove symlinks or special files. At runtime, ensure the materialization parent is writable. See [Embed files](/guides/assets).

## HTTP startup fails

Use a valid handler and an available port. `serve` throws when it cannot bind, naming the address and the reason, such as an address already in use. Bind `127.0.0.1` for local testing and read `server.url` for the address it reached. See [Serve HTTP](/guides/http).

## HTTP bodies and buffering

`serve` returns HTTP 413 when an incoming request body exceeds `maxRequestBodySize`, 128 MiB by default. Raise it, or set it to `Infinity`, for larger uploads. `text()`, `json()` and the other body methods keep the whole body in memory; read `request.body` as a stream to handle a large upload chunk by chunk. A response backed by a `ReadableStream` is written as it produces chunks, so a stream that never closes keeps its response open.

## Inspect cache usage

```shell
maligator cache status
maligator cache prune --dry-run
```

Normal source and configuration identity changes invalidate affected work automatically, and the cache trims itself in the background once it passes its budget (see [cache](/api/cli#cache)). Use the dry run before pruning by hand. `cache clear --all` deliberately removes rebuildable cache entries; it is not a routine fix for a compilation error. Include a small reproducer when [filing an issue](https://github.com/dirkdev98/maligator/issues).
