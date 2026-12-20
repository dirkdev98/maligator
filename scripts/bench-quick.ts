import { CompilerUnavailableError } from "../src/compiler-unavailable.ts";

// Every quick workload compiles JavaScript: an application graph through each
// revision's compiler, a production batch binary, or the compiler itself. The
// performance portfolio still runs this entry for its quick families, so it rejects
// with the stable error instead of disappearing.
throw new CompilerUnavailableError("npm run bench:quick");
