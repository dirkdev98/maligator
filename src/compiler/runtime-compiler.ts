import { compileDynamicSource } from "./dynamic-source.ts";
import { LoadedFiles } from "./frontend/entries-loader.ts";
import { installRuntimeCompiler } from "./runtime-compiler-bindings.ts";

/**
 * The entry of the runtime compiler component, which eval-enabled executables run
 * once per isolate.
 */
installRuntimeCompiler(compileDynamicSource, new LoadedFiles());
