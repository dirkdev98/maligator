import { BodyReader, HirOp } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { RejectModule } from "./module-links.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { NameTable } from "./names.ts";
import type { ParsedFunction } from "./parser.ts";

interface AuditedFunction {
	readonly written: FunctionHir;
	/** Where it starts, from which its positions count. */
	readonly start: number;
	/** Per outer slot whether nothing in the module declares its name. Without it all may be. */
	readonly isGlobal?: ReadonlyArray<boolean>;
	/** Whether an object around it can have any of the names that it uses. */
	readonly inWith: boolean;
}

/**
 * Rejects each call of the global `eval` and `Function` by their names, for a build that has no
 * code made at run time. A value that got there in another way still fails at run time.
 */
export function rejectDynamicCode(
	program: FunctionHir,
	functions: ReadonlyArray<ParsedFunction>,
	names: NameTable,
	isDeclared: (name: string) => boolean,
	reject: RejectModule,
): void {
	const found: Array<{ position: number; name: string }> = [];
	const pending: Array<AuditedFunction> = [
		{ written: program, start: 0, inWith: false },
		...functions.map((written) => ({ written, start: written.start, inWith: false })),
	];
	for (const { written, start, isGlobal, inWith } of pending) {
		const reader = new BodyReader(written.body, names);
		const callee = new BodyReader(written.body, names);
		const operands = new ModuleOperands();
		const outer = (slot: number) =>
			slot < 0 && (isGlobal?.[~slot] ?? !isDeclared(reader.bindingName(slot)));
		let links: Array<boolean> = [];
		let withs = inWith ? 1 : 0;
		while (reader.next()) {
			const { op, operand } = reader;
			operands.enter(reader);
			switch (op) {
				case HirOp.With:
					withs++;
					break;
				case HirOp.EndWith:
					withs--;
					break;
				case HirOp.Link:
					links.push(outer(operand));
					break;
				case HirOp.Function:
					pending.push({
						written: written.functions[operand]!,
						start: start + reader.position,
						isGlobal: links,
						inWith: withs > 0,
					});
					links = [];
					break;
				case HirOp.Call:
				case HirOp.SpreadCall:
				case HirOp.Construct:
				case HirOp.SpreadConstruct:
				case HirOp.EvalCall:
				case HirOp.EvalSpreadCall: {
					const from = operands.input(0);
					if (withs > 0 || from < 0 || !isCalledByName(reader, callee, from)) break;
					const name = callee.bindingName(callee.operand);
					const isConstructor = op === HirOp.Construct || op === HirOp.SpreadConstruct;
					if (name !== "Function" && (name !== "eval" || isConstructor)) break;
					if (outer(callee.operand))
						found.push({ position: start + callee.position, name });
					break;
				}
			}
			operands.leave(reader);
		}
	}
	found.sort((left, right) => left.position - right.position);
	for (const { position, name } of found)
		reject(
			position,
			`dynamic code is rejected by your build config (engine.eval is "compile-check": ${name})`,
		);
}

/**
 * Whether the callee of the call at `reader`, whose value the operation at `from` makes, is only
 * a name. Moves `callee` to it.
 */
function isCalledByName(reader: BodyReader, callee: BodyReader, from: number): boolean {
	switch (moduleOpAt(callee, from)) {
		case HirOp.CalleeBinding:
		case HirOp.EscapedCalleeBinding:
		case HirOp.EvalCallee:
			return true;
		case HirOp.ReadBinding:
			break;
		default:
			return false;
	}
	// The last value of a sequence is such a read too. Its other values are then operations
	// between the start of the call and the read, as the start is where the sequence starts.
	const { position: start, op } = reader;
	if (op !== HirOp.Construct && op !== HirOp.SpreadConstruct)
		return callee.position === start;
	let before = from - 1;
	while (before >= 0 && moduleOpAt(callee, before) === HirOp.Drop) before--;
	const isAlone = before < 0 || callee.position < start;
	callee.seek(from);
	return isAlone;
}
