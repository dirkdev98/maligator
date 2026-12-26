const request = process.argv[2];
const builtin = require("node:os");
if (process.getBuiltinModule(request) !== builtin) throw new Error("builtin identity");
const load = require;
if (load(request) !== builtin) throw new Error("computed require identity");
