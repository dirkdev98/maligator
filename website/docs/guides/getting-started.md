Install the CLI, initialize a project, and run its entry point. The npm launcher needs Node.js 22.15 or newer. The installed native CLI and the executables it produces do not need Node.js.

Prebuilt packages cover macOS 15 or newer on Apple silicon and glibc-based Linux on arm64 and x64.

## Install the CLI

```shell
npm install --global @maligator/cli@alpha
maligator --version
mkdir hello-maligator
cd hello-maligator
maligator init
```

`init` looks for `index.ts` and `main.ts` in `src/` and then the project root, followed by the same names with `.mts`. If it finds no entry and no build config, it writes `src/index.ts`, `src/greeting.ts`, and `src/greeting.test.ts`. In a CommonJS package, it writes the starter with `.mts` extensions. It keeps existing entry files and build configs and prints commands to run, watch, and test the project.

`init` adds `"type": "module"` to `package.json` when the field is missing and no `.js` file of the project is CommonJS. It creates a TypeScript config with `@maligator/cli` types or appends the package to an explicit `compilerOptions.types` list. To preserve automatic or inherited type loading in an existing config, [include the build file or add a types reference](/guides/typescript). Use a project-local CLI installation to resolve the declarations in your editor.

For a project-local installation, use `npm install --save-dev @maligator/cli@alpha` and prefix the commands below with `npx`.

## Run an entry point

```shell
maligator run
```

The starter prints `Hello, Maligator`. By default, `run` leaves stdout for the program's output. Edit the greeting module in `src/` to change it.

Run commands from this directory. Entries and config paths resolve from the working directory; Maligator does not look for configuration in parent directories.

## Build a native executable

```shell
maligator build --production
```

The build prints the path of the executable. Launch that path directly. It runs without Node.js or Maligator.

If `run` reports a missing entry, check `entry` in `maligator.build.ts` or pass the path to your entry.

Continue with [Develop an application](/guides/development), or use the [CLI reference](/api/cli) to look up a command.
