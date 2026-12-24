import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { PRIMORDIAL_GLOBAL_BINDINGS } from "../../../contracts/runtime/primordial-registry.ts";
import { noPrimordialMutation } from "../src/no-primordial-mutation.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const typescript = { languageOptions: { parserOptions: { lang: "ts" as const } } };

function locked(count = 1) {
	return Array.from({ length: count }, () => ({ messageId: "locked" }));
}

new RuleTester().run("no-primordial-mutation", noPrimordialMutation, {
	valid: [
		{
			name: "host objects and new globals stay writable",
			code: 'globalThis.config = {};\nprocess.exitCode = 1;\nconsole.log = () => {};\nObject.defineProperty(globalThis, "settings", { value: {} });',
		},
		{
			name: "Node's stack trace hooks accept assignment",
			code: "Error.stackTraceLimit = 50;\nError.prepareStackTrace = (error, frames) => frames;",
		},
		{
			name: "properties added to a built-in function, constructor or namespace",
			code: 'Math.clamp = clamp;\nMath.seed++;\nNumber.count += 1;\nMath.clamp.limits = {};\ndelete Math.clamp;\nObject.defineProperty(Reflect, "getMetadata", { value: get });\nObject.assign(Math, helpers, { lerp });',
		},
		{
			name: "a local binding named like a built-in is not the built-in",
			code: "function install(Math) {\n\tMath.clamp = clamp;\n}\nconst Map = createMap();\nMap.prototype.extra = 1;",
		},
		{
			name: "reading built-ins or calling their methods on other receivers",
			code: 'const max = Math.max;\nArray.prototype.push.call(list, 1);\nObject.assign({}, defaults);\nReflect.set(target, "key", 1);',
		},
	],
	invalid: [
		{
			name: "replacing any primordial global",
			code: PRIMORDIAL_GLOBAL_BINDINGS.map(
				({ name }) => `globalThis.${name} = value;`,
			).join("\n"),
			errors: PRIMORDIAL_GLOBAL_BINDINGS.map(({ name }) => ({
				messageId: "locked",
				data: { target: `globalThis.${name}`, operation: "assignment" },
			})),
		},
		{
			name: "a method of a built-in replaced, also where it is inherited",
			code: "Math.max = max;\nJSON.stringify = stringify;\nTypeError.captureStackTrace = capture;",
			errors: locked(3),
		},
		{
			name: "a name the runtime looks up on every object",
			code: "Math.then = resolve;\nReflect.toJSON = serialize;",
			errors: locked(2),
		},
		{
			name: "a method added to a built-in prototype",
			code: 'Array.prototype.last = function () {};\nObject["prototype"]["extra"] = 1;',
			errors: locked(2),
		},
		{
			name: "a compound assignment or update",
			code: "Number.MAX_VALUE += 1;\nMath.PI++;",
			errors: locked(2),
		},
		{
			name: "a delete, including of a stack trace hook",
			code: "delete Object.prototype.toString;\ndelete Error.stackTraceLimit;",
			errors: [
				{
					messageId: "locked",
					data: { target: "Object.prototype.toString", operation: "delete" },
				},
				{
					messageId: "locked",
					data: { target: "Error.stackTraceLimit", operation: "delete" },
				},
			],
		},
		{
			name: "a path through globalThis",
			code: "globalThis.Array.prototype.first = first;",
			errors: [
				{
					messageId: "locked",
					data: { target: "globalThis.Array.prototype.first", operation: "assignment" },
				},
			],
		},
		{
			name: "a reflected change of a prototype or of what a built-in holds",
			code: 'Object.defineProperty(Array.prototype, "last", { get() {} });\nObject.assign(Math, { clamp, max });\nReflect.setPrototypeOf(JSON, null);',
			errors: [
				{
					messageId: "locked",
					data: { target: "Array.prototype", operation: "`Object.defineProperty` call" },
				},
				{
					messageId: "locked",
					data: { target: "Math.max", operation: "`Object.assign` call" },
				},
				{
					messageId: "locked",
					data: { target: "JSON", operation: "`Reflect.setPrototypeOf` call" },
				},
			],
		},
		{
			name: "a primordial global defined or deleted through globalThis",
			code: 'Object.defineProperty(globalThis, "Promise", { value: CustomPromise });\nReflect.deleteProperty(globalThis, "JSON");',
			errors: [
				{
					messageId: "locked",
					data: {
						target: "globalThis.Promise",
						operation: "`Object.defineProperty` call",
					},
				},
				{
					messageId: "locked",
					data: { target: "globalThis.JSON", operation: "`Reflect.deleteProperty` call" },
				},
			],
		},
		{
			name: "an in-place array method called on Array.prototype itself",
			code: "Array.prototype.push(1);",
			errors: [
				{
					messageId: "locked",
					data: { target: "Array.prototype", operation: "`Array.prototype.push` call" },
				},
			],
		},
		{
			name: "type assertions are erased",
			code: '(Math as unknown as { max: unknown }).max = max;\nObject.prototype!.extra = 1;\nObject.defineProperty(Array.prototype as object, "last", {});',
			errors: locked(3),
			...typescript,
		},
	],
});
