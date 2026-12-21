const require = "own require";
globalThis.redeclaredWrapper = [require, this === undefined];
