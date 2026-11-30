import filenames from "./commonjs-filenames.cjs";

globalThis.commonJsEsmLoads = (globalThis.commonJsEsmLoads || 0) + 1;

export const dependencyMain = filenames.main;
export const named = 42;
export default { value: "default" };
