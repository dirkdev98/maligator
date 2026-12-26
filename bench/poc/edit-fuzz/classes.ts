import {
	clearDerived,
	derive,
	freshValue,
	insertModule,
	liveModules,
	MAX_MODULES,
	MIN_MODULES,
	moduleFile,
	newHelper,
	newModule,
	render,
	RETURN_KINDS,
	sameEntry,
	sameTree,
	sameWidthValue,
} from "./program.ts";
import type { Choices, FileMap, Helper, Module, Program } from "./program.ts";

/** An arm whose output or store an operation targets; source operations apply to all arms. */
export type StoreArm = "watch" | "restart";

/**
 * One concrete change to the program tree, a store or an output. Paths are relative
 * to the package root. Plans are plain data, so a reproducer can replay one.
 */
export type Operation =
	/** Writes `text`, then stamps a new whole-second modification time. */
	| {
			readonly op: "write";
			readonly file: string;
			readonly text: string;
			readonly via: "rename" | "in-place";
	  }
	/** Writes `text` of the same size in place and puts back the previous access and modification times. */
	| { readonly op: "write-keep-times"; readonly file: string; readonly text: string }
	| { readonly op: "remove"; readonly file: string }
	/** Points the symbolic link `file` at `target` in one rename. */
	| { readonly op: "link"; readonly file: string; readonly target: string }
	/** Stamps a new whole-second modification time without changing the bytes. */
	| { readonly op: "touch"; readonly file: string }
	/** Damages the `pick`-th file, modulo their count, of an arm's store in sorted order. */
	| {
			readonly op: "damage";
			readonly arm: StoreArm;
			readonly pick: number;
			readonly how: "flip" | "truncate" | "remove";
	  }
	| { readonly op: "remove-output"; readonly arm: StoreArm }
	/** Waits before the next operation, so a watch build can start in between. */
	| { readonly op: "pause"; readonly ms: number };

export type NodeRejection =
	| { readonly kind: "syntax" }
	| { readonly kind: "missing-module"; readonly file: string };

export interface StepPlan {
	readonly className: string;
	readonly variant: string;
	readonly description: string;
	readonly operations: ReadonlyArray<Operation>;
	/** The diagnostic Node must produce when the edit deliberately breaks the program. */
	readonly nodeRejection?: NodeRejection;
}

export interface EditClass {
	readonly name: string;
	/**
	 * Symbolic links and previously missing files depend on real-path resolution
	 * identity, which `tests/poc/resolution.test.ts` covers; these classes stay off
	 * where it does not pass.
	 */
	readonly resolution?: true;
	/** Deals per round; more than one balances a class against others that undo it. */
	readonly weight?: number;
	applicable(program: Program): boolean;
	/**
	 * Mutates `program` and returns its steps: one, or a break followed by its repair.
	 * `previous` is the program before the last class planned, which a revert restores.
	 */
	plan(
		program: Program,
		choices: Choices,
		previous: Program | undefined,
	): Array<StepPlan>;
}

/**
 * The source operations that turn `before` into `after`: new files first, then
 * changed ones, then removals, so no intermediate state imports a file not yet
 * written, except where the class means to.
 */
function sourceOperations(
	before: FileMap,
	after: FileMap,
	choices: Choices,
): Array<Operation> {
	const added = [...after.keys()].filter((file) => !before.has(file)).sort();
	const changed = [...after.keys()]
		.filter((file) => before.has(file) && !sameEntry(before.get(file), after.get(file)))
		.sort();
	const removed = [...before.keys()].filter((file) => !after.has(file)).sort();
	return [
		...[...added, ...changed].map((file): Operation => {
			const entry = after.get(file)!;
			return entry.kind === "link"
				? { op: "link", file, target: entry.target }
				: {
						op: "write",
						file,
						text: entry.text,
						via: choices.chance(0.5) ? "rename" : "in-place",
					};
		}),
		...removed.map((file): Operation => ({ op: "remove", file })),
	];
}

/** Applies `mutate` to the model and returns the source operations it caused. */
function edit(program: Program, choices: Choices, mutate: () => void): Array<Operation> {
	const before = render(program);
	mutate();
	const operations = sourceOperations(before, render(program), choices);
	if (operations.length === 0) throw new Error("edit generator produced no change");
	return operations;
}

function step(
	className: string,
	variant: string,
	description: string,
	operations: Array<Operation>,
	nodeRejection?: NodeRejection,
): StepPlan {
	return {
		className,
		variant,
		description,
		operations,
		...(nodeRejection === undefined ? {} : { nodeRejection }),
	};
}

function pickHelper(module: Module, choices: Choices): Helper {
	return choices.pick(module.helpers);
}

/** Gives `helper` a fresh addend, so its value and every output that reaches it change. */
function changeConstant(program: Program, helper: Helper): void {
	helper.terms[1] = freshValue(program, 4);
}

/** Drops `importer`'s import of `callee`, and the constant it derived from it. */
function removeEdge(program: Program, importer: Module, callee: number): void {
	const index = importer.imports.findIndex((edge) => edge.module === callee);
	if (index >= 0) importer.imports.splice(index, 1);
	if (importer.derived?.from === callee) clearDerived(program, importer);
}

const privateBody: EditClass = {
	name: "private-body",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const module = choices.pick(liveModules(program));
		const drawn = choices.pick([
			"constant",
			"constant",
			"loop",
			"closure",
			"add-helper",
			"remove-helper",
		]);
		const variant =
			drawn === "remove-helper" && module.helpers.length < 2 ? "constant" : drawn;
		const helper = pickHelper(module, choices);
		let description = "";
		const operations = edit(program, choices, () => {
			if (variant === "loop") {
				helper.loop = (helper.loop + choices.int(1, 3)) % 5;
				helper.terms[2] = choices.int(2, 9);
				description = `${helper.name} loops ${helper.loop} times`;
			} else if (variant === "closure") {
				module.mixer = freshValue(program, 2);
				module.capturesParameter = !module.capturesParameter;
				description = `f${module.id}'s closure multiplies by ${module.mixer}${module.capturesParameter ? " and captures p1" : ""}`;
			} else if (variant === "add-helper") {
				const added = newHelper(module, choices);
				module.helpers.push(added);
				description = `m${module.id} gains private ${added.name}`;
			} else if (variant === "remove-helper") {
				module.helpers.splice(module.helpers.indexOf(helper), 1);
				for (const other of module.helpers)
					if (other.adds === helper.name) other.adds = undefined;
				description = `m${module.id} loses private ${helper.name}`;
			} else {
				changeConstant(program, helper);
				description = `${helper.name} adds ${helper.terms[1]}`;
			}
		});
		return [step(this.name, variant, description, operations)];
	},
};

const signature: EditClass = {
	name: "signature",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const module = choices.pick(liveModules(program));
		const variant = choices.pick([
			"arity-with-callers",
			"arity-callee-only",
			"defaults",
			"return-kind",
		]);
		let description = "";
		const operations = edit(program, choices, () => {
			if (variant === "return-kind") {
				module.returns = choices.pick(
					RETURN_KINDS.filter((kind) => kind !== module.returns),
				);
				description = `f${module.id} returns ${module.returns}`;
			} else if (variant === "defaults") {
				// Without parameters a default has nothing to apply to; add one first.
				if (module.parameters === 0) module.parameters = 1;
				module.defaults = !module.defaults;
				description = `f${module.id}'s ${module.parameters} parameters ${module.defaults ? "get" : "lose"} defaults`;
			} else {
				module.parameters = (module.parameters + choices.int(1, 3)) % 4;
				if (variant === "arity-with-callers") {
					module.mainPasses = module.parameters;
					for (const importer of program.modules)
						for (const edge of importer.imports)
							if (edge.module === module.id) edge.passes = module.parameters;
				}
				description = `f${module.id} takes ${module.parameters} extra parameters${variant === "arity-with-callers" ? ", as every caller passes" : ", callers unchanged"}`;
			}
		});
		return [step(this.name, variant, description, operations)];
	},
};

const exportConstant: EditClass = {
	name: "export-constant",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const module = choices.pick(liveModules(program));
		const drawn = choices.pick(["value", "value", "derive", "underive"]);
		const variant =
			(drawn === "derive" && module.imports.length === 0) ||
			(drawn === "underive" && !module.derived)
				? "value"
				: drawn;
		let description = "";
		const operations = edit(program, choices, () => {
			if (variant === "derive") {
				derive(program, module, choices);
				const { reads, from, factor, addend } = module.derived!;
				description = `D${module.id} = ${reads}${from} * ${factor} + ${addend}`;
			} else if (variant === "underive") {
				clearDerived(program, module);
				description = `D${module.id} is removed; constants derived from it read K${module.id}`;
			} else {
				module.constant = freshValue(program, choices.int(2, 4));
				description = `K${module.id} = ${module.constant}, read by main, importers and derived constants`;
			}
		});
		return [step(this.name, variant, description, operations)];
	},
};

function unconnectedPairs(program: Program): Array<[Module, Module]> {
	const live = liveModules(program);
	return live.flatMap((importer) =>
		importer.imports.length >= 3
			? []
			: live
					.filter(
						(callee) =>
							callee.id < importer.id &&
							!importer.imports.some((edge) => edge.module === callee.id),
					)
					.map((callee): [Module, Module] => [importer, callee]),
	);
}

const importAdd: EditClass = {
	name: "import-add",
	applicable: (program) => unconnectedPairs(program).length > 0,
	plan(program, choices) {
		const [importer, callee] = choices.pick(unconnectedPairs(program));
		const passes = choices.chance(0.7) ? callee.parameters : choices.int(0, 3);
		const operations = edit(program, choices, () => {
			importer.imports.push({ module: callee.id, passes });
		});
		return [step(this.name, "edge", `m${importer.id} imports m${callee.id}`, operations)];
	},
};

const importRemove: EditClass = {
	name: "import-remove",
	applicable: (program) =>
		liveModules(program).some((module) => module.imports.length > 0),
	plan(program, choices) {
		const importer = choices.pick(
			liveModules(program).filter((module) => module.imports.length > 0),
		);
		const edge = choices.pick(importer.imports);
		const operations = edit(program, choices, () => {
			removeEdge(program, importer, edge.module);
		});
		return [
			step(
				this.name,
				"edge",
				`m${importer.id} no longer imports m${edge.module}`,
				operations,
			),
		];
	},
};

const moduleAdd: EditClass = {
	name: "module-add",
	applicable: (program) => program.modules.length < MAX_MODULES,
	plan(program, choices) {
		let added: Module | undefined;
		const operations = edit(program, choices, () => {
			added = newModule(program, choices);
			insertModule(program, added);
		});
		return [
			step(
				this.name,
				"module",
				`adds m${added!.id}${added!.id < program.nextId - 1 ? " under a deleted module's name" : ""}, importing ${added!.imports.map((edge) => `m${edge.module}`).join(" and ") || "nothing"}`,
				operations,
			),
		];
	},
};

const moduleDelete: EditClass = {
	name: "module-delete",
	// Other classes add modules too; dealing this one twice keeps the module count
	// wandering instead of pinning at the maximum.
	weight: 2,
	applicable: (program) => liveModules(program).length > MIN_MODULES,
	plan(program, choices) {
		const victim = choices.pick(liveModules(program));
		const operations = edit(program, choices, () => {
			program.modules.splice(program.modules.indexOf(victim), 1);
			for (const module of program.modules) removeEdge(program, module, victim.id);
		});
		return [
			step(this.name, "module", `deletes m${victim.id} and its imports`, operations),
		];
	},
};

const sameSize: EditClass = {
	name: "same-size",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const module = choices.pick(liveModules(program));
		const helper = pickHelper(module, choices);
		const term = choices.pick([1, 3, 4]);
		const file = moduleFile(program, module.id);
		const before = render(program).get(file)!;
		helper.terms[term] = sameWidthValue(program, helper.terms[term]!);
		const after = render(program).get(file)!;
		if (
			before.kind !== "file" ||
			after.kind !== "file" ||
			before.text.length !== after.text.length ||
			before.text === after.text
		)
			throw new Error(`same-size edit of ${file} changed its size`);
		return [
			step(
				this.name,
				"restored-times",
				`${helper.name} term ${term} = ${helper.terms[term]}, same size, access and modification times restored`,
				[{ op: "write-keep-times", file, text: after.text }],
			),
		];
	},
};

const lineShift: EditClass = {
	name: "line-shift",
	applicable: () => true,
	plan(program, choices) {
		const live = liveModules(program);
		const target =
			live.length > 0 && choices.chance(0.75) ? choices.pick(live) : undefined;
		const variant = target ? choices.pick(["top", "probe", "column"]) : "main";
		const shift = (value: number) => {
			const by = choices.int(1, 6);
			return value >= by && choices.chance(0.4) ? value - by : value + by;
		};
		let description = "";
		const operations = edit(program, choices, () => {
			if (!target) {
				program.mainPadding = shift(program.mainPadding);
				description = `main.js starts after ${program.mainPadding} comment lines`;
			} else if (variant === "top") {
				target.padding = shift(target.padding);
				description = `m${target.id} starts after ${target.padding} comment lines`;
			} else if (variant === "probe") {
				target.probePadding = shift(target.probePadding);
				description = `fail${target.id} sits after ${target.probePadding} comment lines`;
			} else {
				target.probeIndent = shift(target.probeIndent);
				description = `fail${target.id}'s throwing read moves to indent ${target.probeIndent}`;
			}
		});
		return [step(this.name, variant, description, operations)];
	},
};

/** Past the slack the placement tests grow into: 24 statements already move a small function. */
const GROWTH_STEP = { min: 16, max: 40 } as const;
const GROWTH_LIMIT = 160;

const placementGrowth: EditClass = {
	name: "placement-growth",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const module = choices.pick(liveModules(program));
		const helper = pickHelper(module, choices);
		const grow = helper.growth < GROWTH_LIMIT - GROWTH_STEP.max && choices.chance(0.7);
		const operations = edit(program, choices, () => {
			if (grow) helper.growth += choices.int(GROWTH_STEP.min, GROWTH_STEP.max);
			else {
				helper.growth = choices.int(0, Math.floor(helper.growth / 2));
				// Shrinking alone may not change the text; the constant keeps the step an edit.
				changeConstant(program, helper);
			}
		});
		return [
			step(
				this.name,
				grow ? "grow" : "shrink",
				`${helper.name} has ${helper.growth} statements of growth`,
				operations,
			),
		];
	},
};

const damagedRecord: EditClass = {
	name: "damaged-record",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const how = choices.pick(["flip", "truncate", "remove"] as const);
		const companion = choices.pick([
			"edit",
			"edit",
			"none",
			"remove-executable",
		] as const);
		const operations: Array<Operation> = [
			{ op: "damage", arm: "restart", pick: choices.int(0, 1_000_000), how },
			{ op: "damage", arm: "watch", pick: choices.int(0, 1_000_000), how },
		];
		let description = `${how} a store file of each arm`;
		if (companion === "edit") {
			const module = choices.pick(liveModules(program));
			const helper = pickHelper(module, choices);
			operations.push(...edit(program, choices, () => changeConstant(program, helper)));
			description += `, then ${helper.name} adds ${helper.terms[1]}`;
		} else if (companion === "remove-executable") {
			operations.push({ op: "remove-output", arm: "restart" });
			description += ", then remove the restart arm's executable";
		}
		return [step(this.name, `${how}-${companion}`, description, operations)];
	},
};

const removeExecutable: EditClass = {
	name: "remove-executable",
	applicable: () => true,
	plan() {
		return [
			step(this.name, "executable", "removes only the executables", [
				{ op: "remove-output", arm: "restart" },
				{ op: "remove-output", arm: "watch" },
			]),
		];
	},
};

const touch: EditClass = {
	name: "touch",
	applicable: () => true,
	plan(program, choices) {
		const file = choices.pick(
			[...render(program)]
				.filter(([, entry]) => entry.kind === "file")
				.map(([name]) => name),
		);
		return [
			step(this.name, "mtime", `touches ${file} without changing it`, [
				{ op: "touch", file },
			]),
		];
	},
};

const earlyError: EditClass = {
	name: "early-error",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const module = choices.pick(liveModules(program));
		const helper = pickHelper(module, choices);
		const broken = edit(program, choices, () => {
			helper.redeclares = true;
		});
		const repaired = edit(program, choices, () => {
			helper.redeclares = false;
			changeConstant(program, helper);
		});
		return [
			step(
				this.name,
				"break",
				`${helper.name} redeclares v, which Node rejects`,
				broken,
				{ kind: "syntax" },
			),
			step(
				this.name,
				"repair",
				`${helper.name} declares v once and adds ${helper.terms[1]}`,
				repaired,
			),
		];
	},
};

const symlinkRetarget: EditClass = {
	name: "symlink-retarget",
	resolution: true,
	applicable: (program) => program.alias !== undefined,
	plan(program, choices) {
		const alias = program.alias!;
		const next = alias.target === "variantA.js" ? "variantB.js" : "variantA.js";
		// Mostly byte-identical variants: only the real path tells which module loaded.
		const differ = choices.chance(0.3);
		const operations = edit(program, choices, () => {
			alias.factors[next] = differ ? freshValue(program, 2) : alias.factors[alias.target];
			alias.target = next;
		});
		return [
			step(
				this.name,
				differ ? "retarget-differing" : "retarget-identical",
				`alias.js points at ${next}${differ ? `, whose factor is ${alias.factors[next]}` : ", identical bytes"}`,
				operations,
			),
		];
	},
};

const missingFile: EditClass = {
	name: "missing-file",
	resolution: true,
	applicable: (program) => program.modules.length < MAX_MODULES,
	plan(program, choices) {
		let late: Module | undefined;
		const missing = edit(program, choices, () => {
			late = newModule(program, choices);
			late.absent = true;
			insertModule(program, late);
		});
		const created = edit(program, choices, () => {
			late!.absent = false;
		});
		const file = moduleFile(program, late!.id);
		return [
			step(
				this.name,
				"missing",
				`main.js imports ${file}, which does not exist`,
				missing,
				{ kind: "missing-module", file },
			),
			step(this.name, "created", `${file} appears`, created),
		];
	},
};

/** Two or three private edits in quick succession, some landing while the watch builds the one before. */
const burst: EditClass = {
	name: "burst",
	applicable: (program) => liveModules(program).length > 0,
	plan(program, choices) {
		const operations: Array<Operation> = [];
		const edited: Array<string> = [];
		const count = choices.int(2, 3);
		for (let index = 0; index < count; index++) {
			if (index > 0) operations.push({ op: "pause", ms: choices.int(0, 40) });
			const helper = pickHelper(choices.pick(liveModules(program)), choices);
			operations.push(...edit(program, choices, () => changeConstant(program, helper)));
			edited.push(`${helper.name} adds ${helper.terms[1]}`);
		}
		return [step(this.name, `${count}-writes`, edited.join(", then "), operations)];
	},
};

/** Puts the program the last class changed back, so reuse meets records of an earlier state. */
const revert: EditClass = {
	name: "revert",
	applicable: () => true,
	plan(program, choices, previous) {
		const restored = previous && structuredClone(previous);
		if (restored && !sameTree(render(program), render(restored))) {
			const operations = edit(program, choices, () => {
				program.modules.splice(0, program.modules.length, ...restored.modules);
				program.mainPadding = restored.mainPadding;
				program.alias = restored.alias;
				program.packageType = restored.packageType;
			});
			return [
				step(
					this.name,
					"undo",
					`restores the program from before the last edit class (${operations.length} operations)`,
					operations,
				),
			];
		}
		// Nothing to undo, as after a touch: a private edit gives the next revert something.
		const helper = pickHelper(choices.pick(liveModules(program)), choices);
		const operations = edit(program, choices, () => changeConstant(program, helper));
		return [
			step(
				this.name,
				"edit",
				`nothing to undo; ${helper.name} adds ${helper.terms[1]}`,
				operations,
			),
		];
	},
};

const packageType: EditClass = {
	name: "package-type",
	applicable: () => true,
	plan(program, choices) {
		const broken = edit(program, choices, () => {
			program.packageType = "commonjs";
		});
		const repaired = edit(program, choices, () => {
			program.packageType = "module";
		});
		return [
			step(
				this.name,
				"commonjs",
				"package.json makes the modules CommonJS, which Node rejects",
				broken,
				{ kind: "syntax" },
			),
			step(this.name, "module", "package.json makes them modules again", repaired),
		];
	},
};

export const EDIT_CLASSES: ReadonlyArray<EditClass> = [
	privateBody,
	signature,
	exportConstant,
	importAdd,
	importRemove,
	moduleAdd,
	moduleDelete,
	sameSize,
	lineShift,
	placementGrowth,
	damagedRecord,
	removeExecutable,
	touch,
	earlyError,
	burst,
	revert,
	packageType,
	symlinkRetarget,
	missingFile,
];

export function editClass(name: string): EditClass {
	const found = EDIT_CLASSES.find((candidate) => candidate.name === name);
	if (!found)
		throw new Error(
			`unknown edit class ${JSON.stringify(name)}; known: ${EDIT_CLASSES.map((entry) => entry.name).join(", ")}`,
		);
	return found;
}

/**
 * Deals classes from a seeded shuffled deck, so every enabled class runs once per
 * round in a seed-dependent order. A class that does not apply to the program yet,
 * such as removing a module at the minimum, goes to the back of the round once, and
 * then waits for the next round.
 */
export class Generator {
	readonly program: Program;
	readonly #choices: Choices;
	readonly #classes: ReadonlyArray<EditClass>;
	#deck: Array<EditClass> = [];
	readonly #deferred = new Set<EditClass>();
	#previous: Program | undefined;
	readonly #queued: Array<StepPlan> = [];
	readonly covered = new Set<string>();

	constructor(program: Program, choices: Choices, classes: ReadonlyArray<EditClass>) {
		if (classes.length === 0) throw new Error("no edit classes enabled");
		this.program = program;
		this.#choices = choices;
		this.#classes = classes;
	}

	/** Whether the last step left a repair to run before the program is valid again. */
	get pending(): boolean {
		return this.#queued.length > 0;
	}

	get allCovered(): boolean {
		return this.#classes.every((entry) => this.covered.has(entry.name));
	}

	next(): StepPlan {
		const queued = this.#queued.shift();
		if (queued) return queued;
		const round = this.#classes.flatMap((entry) =>
			Array.from({ length: entry.weight ?? 1 }, () => entry),
		);
		// Two rounds, each with every class deferred once, bound the search.
		for (let attempt = 0; attempt < round.length * 4; attempt++) {
			if (this.#deck.length === 0) {
				this.#deck = this.#choices.shuffle(round);
				this.#deferred.clear();
			}
			const candidate = this.#deck.shift()!;
			if (!candidate.applicable(this.program)) {
				if (!this.#deferred.has(candidate)) {
					this.#deferred.add(candidate);
					this.#deck.push(candidate);
				}
				continue;
			}
			const previous = structuredClone(this.program);
			const [first, ...rest] = candidate.plan(
				this.program,
				this.#choices,
				this.#previous,
			);
			this.#previous = previous;
			this.#queued.push(...rest);
			this.covered.add(candidate.name);
			return first!;
		}
		throw new Error("no enabled edit class applies to the program");
	}
}
