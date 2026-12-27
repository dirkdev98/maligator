import { installRuntimeCompiler } from "../runtime-compiler-bindings.ts";
import { compileCandidateDynamicSource } from "./entries-dynamic.ts";
import { LoadedFiles } from "./entries-loader.ts";

/** The entry of the runtime compiler component with this frontend, for tests until the switch. */
installRuntimeCompiler(compileCandidateDynamicSource, new LoadedFiles());
