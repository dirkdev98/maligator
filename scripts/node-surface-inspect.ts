import type { NodeShape as Shape } from "../contracts/runtime/node-surface.ts";

export type Location = readonly [
	view: "named" | "commonjs",
	...properties: Array<string>,
];
type Member = readonly [location: Location, shape: Shape, alias?: string];
export type Inventory = Record<string, Array<Member>>;

function throwsUnimplemented(value: unknown, receiver: unknown): boolean {
	if (typeof value !== "function") return false;
	try {
		const result: unknown = Reflect.apply(value, receiver, []);
		if (result instanceof Promise) void result.catch(() => {});
	} catch (error) {
		return (
			error instanceof Error &&
			(error as Error & { code?: string }).code === "ERR_METHOD_NOT_IMPLEMENTED" &&
			/^The .+\..+\(\) method is not implemented$/.test(error.message)
		);
	}
	return false;
}

export function inspectModule(
	id: string,
	namespace: Record<string, unknown>,
	stubCandidates: ReadonlyArray<Location> = [],
): Array<Member> {
	const entries: Array<{ member: Member; value: unknown }> = [];
	const candidates = new Set(stubCandidates.map((path) => JSON.stringify(path)));
	const stubs = new Set<unknown>();
	const add = (member: Member, value: unknown, receiver: unknown): void => {
		if (
			!stubs.has(value) &&
			candidates.has(JSON.stringify(member[0])) &&
			throwsUnimplemented(value, receiver)
		)
			stubs.add(value);
		entries.push({ member, value });
	};
	const inventory = () =>
		entries.flatMap(({ member, value }) => (stubs.has(value) ? [] : [member]));
	const isObject = (value: unknown): value is object =>
		(typeof value === "object" && value !== null) || typeof value === "function";
	const describe = (descriptor: PropertyDescriptor, runtimeValue = false): Shape => {
		if (!("value" in descriptor)) return ["accessor"];
		const value: unknown = descriptor.value;
		if (typeof value === "function") {
			const prototype: unknown = Object.getOwnPropertyDescriptor(
				value,
				"prototype",
			)?.value;
			const isClass =
				isObject(prototype) &&
				(Object.getOwnPropertyNames(prototype).length > 1 ||
					Object.getOwnPropertyDescriptor(value, "prototype")?.writable === false);
			return [isClass ? "class" : "function", value.name, value.length];
		}
		if (isObject(value)) return ["object"];
		if (value === undefined) return ["undefined"];
		if (!runtimeValue && typeof value === "number" && !Number.isFinite(value))
			return [
				"nonfinite",
				Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity",
			];
		if (typeof value === "symbol") return ["symbol"];
		if (
			!runtimeValue &&
			(value === null ||
				typeof value === "string" ||
				typeof value === "boolean" ||
				(typeof value === "number" && Number.isFinite(value)))
		)
			return ["constant", value];
		return ["runtime"];
	};
	const inspectProperties = (
		value: object,
		path: Location,
		skip: ReadonlyArray<string>,
	): void => {
		for (const name of Object.getOwnPropertyNames(value).sort()) {
			if (skip.includes(name)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(value, name)!;
			add([[...path, name], describe(descriptor)], descriptor.value, value);
		}
	};
	for (const name of Object.getOwnPropertyNames(namespace).sort()) {
		if (name === "module.exports") continue;
		const value = namespace[name];
		add(
			[["named", name], describe({ value }, id === "node:process")],
			value,
			namespace.default,
		);
	}
	const commonjs = namespace.default;
	if (!isObject(commonjs)) return inventory();
	const functionInternals = ["arguments", "caller", "length", "name", "prototype"];
	const properties = new Map<
		string,
		{ descriptor: PropertyDescriptor; value: unknown }
	>();
	let owner: object | null = commonjs;
	while (owner && owner !== Function.prototype && owner !== Object.prototype) {
		for (const name of Object.getOwnPropertyNames(owner).sort()) {
			if (
				properties.has(name) ||
				(typeof commonjs === "function" &&
					functionInternals.includes(name) &&
					name !== "prototype")
			)
				continue;
			const descriptor = Object.getOwnPropertyDescriptor(owner, name)!;
			let value: unknown = descriptor.value;
			if (descriptor.get && id !== "node:process") {
				try {
					value = Reflect.get(commonjs, name);
				} catch {
					value = undefined;
				}
			}
			properties.set(name, { descriptor, value });
		}
		// Functions such as Stream inherit the EventEmitter constructor's statics.
		owner = typeof commonjs === "function" ? Reflect.getPrototypeOf(owner) : null;
	}
	for (const [name, { descriptor, value }] of properties) {
		const alias =
			typeof value === "function" &&
			[...properties].find(
				([key, member]) => key !== name && member.value === value,
			)?.[0];
		const shape =
			descriptor.get && value !== undefined
				? (["accessor", describe({ value })] as const)
				: describe(descriptor, id === "node:process");
		add(
			alias ? [["commonjs", name], shape, alias] : [["commonjs", name], shape],
			value,
			commonjs,
		);
		if (typeof value === "function") {
			inspectProperties(value, ["commonjs", name], functionInternals);
			const prototype: unknown = Object.getOwnPropertyDescriptor(
				value,
				"prototype",
			)?.value;
			if (isObject(prototype))
				inspectProperties(prototype, ["commonjs", name, "prototype"], ["constructor"]);
		} else if (
			isObject(value) &&
			name === "prototype" &&
			typeof commonjs === "function"
		) {
			inspectProperties(value, ["commonjs", name], ["constructor"]);
		} else if (isObject(value) && name === "constants") {
			inspectProperties(value, ["commonjs", name], []);
			for (const group of Object.getOwnPropertyNames(value).sort()) {
				const child: unknown = Object.getOwnPropertyDescriptor(value, group)?.value;
				if (isObject(child)) inspectProperties(child, ["commonjs", name, group], []);
			}
		}
	}
	return inventory();
}
