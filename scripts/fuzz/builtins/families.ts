import type { Family } from "../generator.ts";
import { inputs } from "./inputs.ts";
import type { Role } from "./inputs.ts";
import { builtinMembers, intrinsicOwners } from "./manifest.ts";

// Snapshot only the final call, outside the hot loop. Own descriptors distinguish an
// array hole from undefined and avoid invoking a getter just to print its result.
const snapshot = `function snapshot(v, depth = 0) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "symbol") return String(v);
    if (typeof v === "function") return "function";
    return v;
  }
  if (depth === 3) return "object";
  const parts = [];
  if (Array.isArray(v)) parts.push("length=" + v.length);
  for (const k of Reflect.ownKeys(v)) {
    const d = Object.getOwnPropertyDescriptor(v,k);
    if (!d.enumerable) continue;
    const value = "value" in d ? snapshot(d.value, depth+1) : "accessor";
    parts.push(JSON.stringify([String(k), typeof value, Object.is(value,-0) ? "-0" : String(value)]));
  }
  return parts.join("|");
}`;

function property(key: string) {
	return key.startsWith("@") ? `Symbol.${key.slice(1)}` : JSON.stringify(key);
}

export const builtinFamilies: Array<Family> = [];
for (const section of new Set(builtinMembers.map((m) => m.section))) {
	const members = new Map(
		builtinMembers
			.filter((m) => !m.excluded && m.section === section)
			.map((m) => [m.id, m]),
	);
	builtinFamilies.push({
		name: `builtin-${section}`,
		operations: [...members.keys()],
		scenario(choose, id) {
			const member = members.get(id)!;
			const owner = intrinsicOwners[member.owner] ?? member.owner;
			const key = property(member.key);
			const bindings: Array<[string, Role]> = member.args.map((role, i) => [
				`a${i}`,
				role,
			]);
			if (member.newTarget) bindings.push(["newTarget", member.newTarget]);
			if (member.receiver) bindings.unshift(["r", member.receiver]);
			const changed = bindings
				.filter(([, role]) => inputs[role].length > 1)
				.map(([name, role]) => {
					const variants: ReadonlyArray<string> = inputs[role];
					const edge = choose(variants.slice(1));
					return { name, role, edge, index: variants.indexOf(edge) };
				});
			// A choice slot always has the same bounds when an earlier choice is reduced.
			const targets = changed.map((field) => [field]);
			if (changed.length > 1) targets.push(changed);
			const target = choose(targets.length ? targets : [[]]);
			const declarations = bindings.map(([name]) => name).join(", ");
			const prepare = bindings
				.map(([name, role]) => {
					const ordinary = inputs[role][0];
					const field = target.find((f) => f.name === name);
					const input = field ? `edge ? (${field.edge}) : (${ordinary})` : ordinary;
					return `${name} = ${input};`;
				})
				.join("\n    ");
			const args = member.args.map((_, i) => `a${i}`).join(", ");
			const fn = `${owner}[${key}]`;
			let call: string;
			switch (member.kind) {
				case "get":
				case "set": {
					const receiver = member.receiver
						? "r"
						: member.owner === "TypedArray"
							? "Uint8Array"
							: owner;
					call = `Object.getOwnPropertyDescriptor(${owner}, ${key}).${member.kind}.call(${receiver}${args ? `, ${args}` : ""})`;
					break;
				}
				case "constructor": {
					const name =
						member.owner === "globalThis" ? member.key : member.owner.split(".")[0];
					if (member.newTarget) {
						call = `Reflect.construct(${fn}, [${args}], newTarget)`;
						break;
					}
					call = `${name === "Symbol" || name === "BigInt" ? "" : "new "}(${fn})(${args})`;
					break;
				}
				case "method":
					// Access the declared owner even for generic methods or alias properties.
					call = `${fn}.call(r${args ? `, ${args}` : ""})`;
					break;
				default:
					call =
						member.owner === "TypedArray"
							? `${fn}.call(Uint8Array, ${args})`
							: `${fn}(${args})`;
			}
			if (member.consume) call = `Array.from(${call})`;
			const tokens = bindings.some(([, role]) =>
				inputs[role].some((x) => /\b(token|otherToken)\b/.test(x)),
			);
			return {
				async: member.async,
				volatile: member.volatile,
				operation: call,
				beforeRead: member.fresh ? 'trace = ""; prepare();' : 'trace = "";',
				harness: snapshot,
				setup: `let edge = false, trace = "";
  ${tokens ? "const token = {}, otherToken = {};" : ""}
  ${declarations ? `let ${declarations};` : ""}
  function prepare() { ${prepare} }
  ${member.fresh ? "" : "prepare();"}`,
				transitionKind:
					target.map((f) => `${f.name}-${f.role}-${f.index}`).join("+") || "repeat",
				transition: `edge = true;${member.fresh ? "" : " prepare();"}`,
				result: `error === undefined ? snapshot(${member.result ?? "result"}) : undefined`,
				observations: [
					["trace", "trace"],
					...(member.state
						? [["state", `snapshot(${member.state})`] as [string, string]]
						: []),
				],
			};
		},
	});
}
