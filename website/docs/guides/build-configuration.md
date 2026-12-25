Keep build choices in `maligator.build.ts` at the project root. The CLI loads it once per command and rejects unknown or invalid fields.

## Create a configuration

```typescript maligator.build.ts
import { defineBuild } from "@maligator/cli";

export default defineBuild({
	entry: "src/index.ts",
	outputName: "my-app",
});
```

[defineBuild](/api/build#defineBuild) preserves the inferred type. Validation happens when the CLI loads the config. The CLI provides `@maligator/cli` itself, so the import works whether or not the package is installed in the project.

A config that is one literal object, with at most the `defineBuild` import, is read without running anything. Any other config is an ordinary module: it may compute values, read the environment and import other files and packages. The CLI compiles it for this machine with fixed settings, then runs it once per command in the project root. An unchanged config and unchanged imports are not compiled again. What the config prints goes to standard error, so standard output stays with the application. A thrown error is reported with its message and its place in the config.

The value must be plain data: objects, arrays, strings, finite numbers, booleans and `null`. A function, a class instance or another value that has no JSON form is rejected with its path. Under `maligator dev`, editing the config or a file it imports reloads it; a file the config reads while it runs, such as with `readFileSync`, does not.

```shell
maligator run
maligator build src/other.ts --config maligator.build.ts --production
```

Run these commands from the project root. Create `src/other.ts` to try the second command. An explicit entry overrides `config.entry`. `--config` resolves from the working directory. Without a config, an explicit entry uses product defaults.

## Select features and host APIs

Use supported Web APIs and `node:` or `maligator:` modules directly. Maligator chooses the host behavior from the APIs the optimized program retains. Node API use selects Node and Web behavior. Web API use alone selects Web behavior. A program that needs neither runs without either host personality.

By default, an unhandled promise rejection is reported. It exits with status 1 under the Node personality. With the Web personality or no personality, the rejection alone leaves the exit status at 0.

Built-ins and their global bindings are locked by default. A program can add properties to built-in functions, constructors, and namespaces, such as `Reflect.getMetadata` or `Math.clamp`, and change or delete what it added. It can't replace a global binding, change or delete an original property, set the prototype of a built-in, or add to a built-in prototype such as `Array.prototype`. It also can't add a name inherited from an original built-in property or that the language looks up on any object: `then`, `toJSON`, `return`, `throw`, and the well-known symbols. Each of these throws a `TypeError`, including in non-strict code. Property descriptors, `Object.isFrozen`, and `Object.isSealed` show what they show in Node, so copying a built-in or wrapping it in a `Proxy` works as usual. Only `Object.isExtensible` tells the lock: it is `false` for a built-in prototype. The build warns where your own code, outside `node_modules`, directly changes a global binding, an original property, or a built-in prototype. Set `engine.primordials: "mutable"` if a dependency such as Bluebird needs to modify an original property.

RegExp is enabled by default. With `engine.regexp: false`, the RegExp constructor is unavailable and using a regular expression literal, `match`, `matchAll`, or `search` where a regular expression is needed throws a `TypeError` at runtime. String-only operations and custom symbol methods remain available.

Temporal and Intl are enabled by default, and a program links each only when it can reach it. Set `engine.temporal: false` or `engine.intl.enabled: false` to leave the global out. Intl links individual services by use. Locale-sensitive methods such as `toLocaleString` use their built-in fallback when Intl is disabled.

Set `engine.eval: true` to compile source at run time with `eval`, `Function`, and the other function constructors, on every build target. This requires `engine.regexp: true` and embeds the runtime compiler: a macOS arm64 executable is about 40 MB, the first eval takes about 30 ms, and it raises peak memory by about 100 MB. The runtime compiler works in a private realm, so an eval-enabled program runs on the realms runtime. That runtime skips some fast paths for built-ins, so hot code that calls global built-ins can run noticeably slower. `ShadowRealm` stays hidden unless `engine.realms: true` exposes it. `engine.eval: "compile-check"` keeps eval off at run time and fails the build where the source calls the global `eval` or `Function`, or constructs with `new Function`.

Builds link language and host components by use, including the RegExp matcher, Unicode normalization, Temporal, Intl services, TLS, and compression. They also link Ada and the C++ runtime when a retained API needs the URL parser. See the [native build reference](https://github.com/dirkdev98/maligator/blob/main/docs/native-builds.md#rust-archive).

Reflective access such as `Object.keys(globalThis)` or `globalThis[name]` keeps globals that the compiler cannot rule out. The exception is `this[name]` in a non-strict function that is called without a receiver: it finds only globals that the program also uses in another way, so read `globalThis[name]` there. A locale-sensitive method that the compiler could not see being called throws a `TypeError` naming the `Intl` service it needs. Mention that service in the source to keep it. Enabling runtime compilation also retains global APIs such as `URL` and `Buffer`, and the allowed language components, even if the entry only calls `ShadowRealm.evaluate`. A ShadowRealm evaluates source against its own global object.

Code from `new Function`, indirect eval such as `(0, eval)(source)`, and the other function constructors runs as global code, so with locked primordials and without realms the rest of the program keeps its whole-program optimizations. A direct `eval(source)` call can read and assign the bindings in scope at the call and call what they hold, which in a CommonJS module include `module`, `exports` and `require`; the build treats those values as reachable from unseen code and keeps optimizing everything else, such as other modules and functions the call cannot see. As in Node, function code in a CommonJS module is sloppy unless it opts into strict mode, so a direct eval's `var` declarations there become variables of the calling function. A script entry that shares its top-level declarations with global code makes the build optimize the whole program as open to unseen code.

The [configuration reference](/api/build#MaligatorBuildConfig) lists each default and interaction. [Compatibility](/compatibility) lists supported Web and Node APIs.

## Load modules at run time

A build contains the modules it can find from the entry, by a literal `import` or `require`. That includes a `require` made with `createRequire(import.meta.url)`. With `engine.eval: true`, the program also loads modules from the disk while it runs, such as a configuration file or a plugin. `import(x)` and `require(x)` can load JavaScript, erasable TypeScript and JSON. Computed paths also work with `createRequire`, `require.resolve` and worker entries. `module._compile(source, filename)` compiles CommonJS source with resolution relative to the filename.

```typescript
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const file = pathToFileURL(resolve("tool.config.ts"));
const { default: config } = await import(file.href);
```

`import(x)` also accepts a `data:` URL with JavaScript or JSON. A loaded file resolves its own requests from its place on disk, as in Node. Three things depend on the program:

- **Packages the program contains.** When a loaded file finds the installation of a package that the program contains, by name and version, it gets the program's module, so both share its classes and state. In the project that built the program, or a copy of it, the program's installation is the one that the executable finds in the `node_modules` directories around it. In another project, such as one that installs your CLI, it is the outermost installation around the first file that asks that is the same package: its `package.json` has the same content, and so do those of the packages that the program loads through it. A private package or one without a version can differ while its `package.json` doesn't, so the program's module then stays separate from it. Any other installation loads from the disk and keeps its own state, also at the same version. If the disk doesn't have a package, a loaded file gets the one that the entry of the program gets.
- **Node modules.** A loaded file can use the Node modules that the program links. Import the module by its literal name in the program. Use a binding the program retains when it needs a specific API from that module.
- **Native addons.** Requiring an existing `.node` file throws `ERR_DLOPEN_FAILED`, including for a computed path. A path that does not exist still reports a missing module. A static `import` of one fails the build. Call native code through [`maligator:ffi`](/guides/c-libraries).

Without `engine.eval`, a request for a module that the build did not include fails with `ERR_MODULE_NOT_FOUND` or `MODULE_NOT_FOUND`.

## Languages

A program that uses Intl formats in English, for all English-speaking regions. Name other languages in `engine.intl.languages`. This also applies to formatting libraries such as Luxon:

```typescript maligator.build.ts
import { defineBuild } from "@maligator/cli";

export default defineBuild({
	entry: "src/index.ts",
	engine: { intl: { languages: ["nl", "pt-BR"] } },
});
```

A tag without a region, such as `nl`, brings all regions of the language. A tag with a region brings that region and what it falls back to, so `pt-BR` includes `pt` but not `pt-PT`. English is always included. `"all"` links every language that the runtime has, which adds megabytes to an executable.

The executable holds the text of the linked languages for the services it uses and reads no locale data from the machine it runs on. A formatter uses the first requested locale that is linked and otherwise the default locale; `supportedLocalesOf` and `resolvedOptions` report which. The default locale follows the first nonempty value of `LC_ALL`, `LC_MESSAGES` and `LANG` if that language is linked, and is `en-US` otherwise. Case mapping, as in `toLocaleUpperCase("tr")`, works for every language.

`Intl.DateTimeFormat` uses CLDR patterns for the requested fields. Maligator takes names and symbols from ICU4X, so text such as French `TU` for UTC can differ from Node.js. See [date and time differences](/compatibility#intl-date) for the cases covered by the comparison tests.

`Intl.Segmenter` finds words in Thai, Khmer, Lao, Burmese, Chinese and Japanese with a dictionary or model that comes with the language. Without the language, it splits such text by the general Unicode rules.

`Intl.Collator` compares with `usage: "search"` by the rules for sorting. Node.js has other rules for searching in some languages: a German search takes `ä` and `ae` for the same letter.

The build prints a note when the source of the project names a locale that isn't linked, such as `new Intl.NumberFormat("de-DE")` with English only. The check covers literal locales in project code.

## Choose package export conditions

Package exports match the conditions `maligator` and `node`, the importing syntax’s `import` or `require` condition, and `default`. Set `modules.conditions` to replace the leading conditions.

## Replace a module specifier

```typescript maligator.build.ts
import { defineBuild } from "@maligator/cli";

export default defineBuild({
	entry: "src/index.ts",
	modules: { aliases: { "app-store": "./src/store.ts" } },
});
```

Every module of the program that requests `app-store` gets `src/store.ts`. A relative target starts at the project root, like `entry`. A target can also be a package, or a `node:` or `maligator:` module.

Aliases replace exact specifiers before resolution, once. They are not prefix mappings or TypeScript `paths` configuration. They apply to string literals in `import`, `require`, `import.meta.resolve`, worker URLs and [embeds](/guides/assets), including those in installed packages.

Create the replacement module before building. Declare the specifier in an ambient module, or in the `paths` of your `tsconfig.json`, for TypeScript to check it.

## Check a configuration failure

For `config file not found`, verify the working directory and `--config` path. For an unknown field, check the full field path in the diagnostic against [the reference](/api/build). `the runtime has no data for 'xx'` rejects a tag in `engine.intl.languages` that the runtime doesn't know; for a language that it does know, the message lists the available tags.

Assets are declared in source; follow [Embed files](/guides/assets). See [Build for production](/guides/production) for target and artifact options.
