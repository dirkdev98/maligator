import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as runtime from "../src/testing/runtime.mjs";

const run = (
	options: Partial<Parameters<typeof runtime.__run>[0]> = {},
): ReturnType<typeof runtime.__run> =>
	runtime.__run({
		repeat: 1,
		bail: false,
		timeoutMs: 1000,
		...options,
	});

beforeEach(() => runtime.__reset());
afterEach(() => runtime.__reset());

describe("registration and lifecycle", () => {
	test("installs runner globals only through explicit initialization", () => {
		expect(Reflect.has(globalThis, "__maligatorTestApi")).toBe(false);
		expect(Reflect.has(globalThis, "__maligatorTestBeginFile")).toBe(false);
		runtime.__initializeRunner();
		try {
			expect(Reflect.get(globalThis, "__maligatorTestApi")).toMatchObject({
				test: runtime.test,
			});
			expect(Reflect.get(globalThis, "__maligatorTestBeginFile")).toBe(
				runtime.__beginFile,
			);
		} finally {
			Reflect.deleteProperty(globalThis, "__maligatorTestApi");
			Reflect.deleteProperty(globalThis, "__maligatorTestBeginFile");
			Reflect.deleteProperty(globalThis, "__maligatorTestEndFile");
		}
	});
	test("keeps implicit test-file hooks and results separate in a shared realm", async () => {
		const calls: Array<string> = [];
		runtime.__beginFile("a.test.ts");
		runtime.beforeEach(() => calls.push("a beforeEach"));
		runtime.test("first", () => calls.push("a test"));
		runtime.__endFile();
		runtime.__beginFile("b.test.ts");
		runtime.beforeEach(() => calls.push("b beforeEach"));
		runtime.test("second", () => calls.push("b test"));
		runtime.__endFile();

		const result = await run();
		expect(calls).toEqual(["a beforeEach", "a test", "b beforeEach", "b test"]);
		expect(result.files.map(({ durationMs: _durationMs, ...file }) => file)).toEqual([
			{
				file: "a.test.ts",
				passed: 1,
				failed: 0,
				skipped: 0,
				todo: 0,
			},
			{
				file: "b.test.ts",
				passed: 1,
				failed: 0,
				skipped: 0,
				todo: 0,
			},
		]);
		expect(result.files.every((file) => typeof file.durationMs === "number")).toBe(true);
		expect(
			result.events.find(
				(event) => event.type === "test-pass" && event.name?.endsWith("first") === true,
			),
		).toMatchObject({ file: "a.test.ts" });

		calls.length = 0;
		const selected = await run({ files: ["b.test.ts"] });
		expect(calls).toEqual(["b beforeEach", "b test"]);
		expect(selected.files.map((file) => file.file)).toEqual(["b.test.ts"]);
	});

	test("ignores focused tests outside a selected cached-image entry", async () => {
		const calls: Array<string> = [];
		runtime.__beginFile("focused.test.ts");
		runtime.test.only("focused elsewhere", () => calls.push("focused"));
		runtime.__endFile();
		runtime.__beginFile("selected.test.ts");
		runtime.test("selected", () => calls.push("selected"));
		runtime.__endFile();

		const result = await run({ files: ["selected.test.ts"] });
		expect(result.focused).toBe(false);
		expect(result.passed).toBe(1);
		expect(calls).toEqual(["selected"]);
	});

	test("registers nested names and orders hooks", async () => {
		const calls: Array<string> = [];
		runtime.beforeAll(() => calls.push("outer beforeAll"));
		runtime.afterAll(() => calls.push("outer afterAll"));
		runtime.beforeEach(() => calls.push("outer beforeEach"));
		runtime.afterEach(() => calls.push("outer afterEach"));
		runtime.describe("store", () => {
			runtime.beforeAll(() => calls.push("inner beforeAll"));
			runtime.afterAll(() => calls.push("inner afterAll"));
			runtime.beforeEach(() => calls.push("inner beforeEach"));
			runtime.afterEach(() => calls.push("inner afterEach"));
			runtime.test("works", () => calls.push("test"));
		});

		const result = await run();
		expect(result.failed).toBe(0);
		expect(result.passed).toBe(1);
		expect(
			result.events.some(
				(event) => event.type === "test-pass" && event.name === "store > works",
			),
		).toBe(true);
		expect(calls).toEqual([
			"outer beforeAll",
			"inner beforeAll",
			"outer beforeEach",
			"inner beforeEach",
			"test",
			"inner afterEach",
			"outer afterEach",
			"inner afterAll",
			"outer afterAll",
		]);
	});

	test("awaits tests and reports hook failures against the test", async () => {
		let prepared = false;
		let preparedBeforeBody = false;
		let completed = false;
		let completedBeforeCleanup = false;
		runtime.describe("async", () => {
			runtime.beforeEach(async () => {
				await setImmediate();
				prepared = true;
			});
			runtime.afterEach(() => {
				completedBeforeCleanup = completed;
				throw new Error("cleanup failed");
			});
			runtime.test("settles", async () => {
				preparedBeforeBody = prepared;
				await setImmediate();
				completed = true;
			});
		});

		const result = await run();
		expect(preparedBeforeBody).toBe(true);
		expect(completedBeforeCleanup).toBe(true);
		expect(result.failed).toBe(1);
		const failed = result.events.find((event) => event.type === "test-fail");
		expect(failed).toMatchObject({
			name: "async > settles",
			failures: [{ kind: "hook", message: "cleanup failed" }],
		});
	});

	test("focuses selected tests and shuffles repeated runs deterministically", async () => {
		const selected = ["one", "two", "three", "four"];
		const execute = async (shuffleSeed?: number) => {
			runtime.__reset();
			const order: Array<string> = [];
			runtime.test("normal", () => order.push("normal"));
			runtime.test.skip("skipped", () => order.push("skipped"));
			runtime.test.todo("later");
			runtime.describe("focused", () => {
				for (const name of selected) runtime.test.only(name, () => order.push(name));
			});
			const result = await run({ repeat: 2, shuffleSeed });
			return { result, order };
		};

		const { result: first, order: firstOrder } = await execute(18492);
		const { result: second, order: secondOrder } = await execute(18492);
		const { order: otherSeed } = await execute(724);
		const { order: unshuffled } = await execute();
		expect(unshuffled).toEqual([...selected, ...selected]);
		expect(
			[firstOrder, otherSeed].some((order) => order.join() !== unshuffled.join()),
		).toBe(true);
		for (const order of [firstOrder, otherSeed])
			expect(order.toSorted()).toEqual(unshuffled.toSorted());

		expect(first.focused).toBe(true);
		expect(first.passed).toBe(selected.length * 2);
		expect(first.skipped).toBe(0);
		expect(first.todo).toBe(0);
		const diagnostic = first.events.find((event) => event.type === "diagnostic");
		expect(diagnostic).toMatchObject({ type: "diagnostic", level: "warning" });
		expect(diagnostic?.message).toContain(".only");
		expect(firstOrder).toEqual(secondOrder);
		expect(first.events.map((event) => event.type)).toEqual(
			second.events.map((event) => event.type),
		);
	});

	test("filters skipped and todo tests by hierarchical name", async () => {
		runtime.describe("router", () => {
			runtime.test.skip("skipped", () => {});
			runtime.test.todo("later");
		});
		runtime.describe("store", () => {
			runtime.test.skip("skipped", () => {});
			runtime.test.todo("later");
		});

		const result = await run({ nameFilter: "router" });
		expect(result.skipped).toBe(1);
		expect(result.todo).toBe(1);
		expect(result.events.filter(({ type }) => type === "test-skip")).toMatchObject([
			{ name: "router > skipped" },
		]);
		expect(result.events.filter(({ type }) => type === "test-todo")).toMatchObject([
			{ name: "router > later" },
		]);
	});

	test("classifies timeouts and suite hook failures", async () => {
		runtime.describe("broken setup", () => {
			runtime.beforeAll(() => {
				throw new Error("suite setup failed");
			});
			runtime.test("does not run", () => {
				throw new Error("unreachable");
			});
		});
		runtime.test("times out", () => new Promise(() => {}));

		const result = await run({ timeoutMs: 5 });
		expect(result.failed).toBe(2);
		const hookFailure = result.events.find((event) => event.type === "hook-fail");
		expect(hookFailure).toMatchObject({
			type: "hook-fail",
			name: "broken setup",
			hook: "beforeAll",
			failure: { kind: "hook" },
		});
		const timeoutFailure = result.events.find(
			(event) => event.type === "test-fail" && event.name === "times out",
		);
		expect(timeoutFailure).toMatchObject({
			type: "test-fail",
			name: "times out",
			failures: [{ kind: "timeout" }],
		});
	});
});

describe("matchers", () => {
	test("supports scalar, structural, negated, and asymmetric assertions", () => {
		void runtime.expect(1).toBe(1);
		void runtime.expect({ value: [1, 2] }).toEqual({ value: [1, 2] });
		void runtime.expect({ value: 1 }).not.toEqual({ value: 2 });
		void runtime
			.expect({ name: "router", nested: { value: 4 }, extra: true })
			.toMatchObject({
				name: runtime.expect.stringMatching(/^route/),
				nested: runtime.expect.objectContaining({ value: runtime.expect.any(Number) }),
			});
		void runtime
			.expect(["alpha", { id: 2 }, true])
			.toEqual([
				runtime.expect.any(String),
				runtime.expect.objectContaining({ id: 2 }),
				runtime.expect.anything(),
			]);
	});

	test("matches object properties recursively while preserving exact arrays", () => {
		void runtime
			.expect({ extra: true, value: { detail: "kept", score: 1 } })
			.toMatchObject({ value: { score: 1 } });
		void runtime
			.expect({ rows: [{ detail: "kept", score: 1 }] })
			.toMatchObject({ rows: [{ score: 1 }] });

		expect(() => {
			void runtime
				.expect({ rows: [{ score: 1 }, { score: 2 }] })
				.toMatchObject({ rows: [{ score: 1 }] });
		}).toThrow(
			expect.objectContaining({ name: "AssertionError", matcher: "toMatchObject" }),
		);
		expect(() => {
			void runtime
				.expect({ value: { detail: "kept", score: 1 } })
				.toMatchObject({ value: { score: 2 } });
		}).toThrow(
			expect.objectContaining({ name: "AssertionError", matcher: "toMatchObject" }),
		);
	});

	test("compares a value repeated on either side structurally", () => {
		const item = { sku: "fictional-1" };
		void runtime
			.expect([{ sku: "fictional-1" }, { sku: "fictional-1" }])
			.toEqual([item, item]);
		void runtime
			.expect([item, item])
			.toEqual([{ sku: "fictional-1" }, { sku: "fictional-1" }]);
		void runtime
			.expect({ first: { sku: "fictional-1" }, second: { sku: "fictional-1" } })
			.toStrictEqual({ first: item, second: item });
		void runtime
			.expect({ rows: [{ sku: "fictional-1", extra: true }, { sku: "fictional-1" }] })
			.toMatchObject({ rows: [item, item] });
		void runtime
			.expect([{ sku: "fictional-1" }, { sku: "fictional-1" }])
			.toEqual([runtime.expect.objectContaining(item), item]);
		expect(() => {
			void runtime
				.expect([{ sku: "fictional-1" }, { sku: "fictional-2" }])
				.toEqual([item, item]);
		}).toThrow(expect.objectContaining({ name: "AssertionError", matcher: "toEqual" }));
	});

	test("matches a cycle only against the same cycle", () => {
		const cycle = (): Record<string, unknown> => {
			const node: Record<string, unknown> = { name: "loop" };
			node.self = node;
			return node;
		};
		void runtime.expect(cycle()).toEqual(cycle());
		void runtime.expect([cycle(), cycle()]).toStrictEqual([cycle(), cycle()]);

		const unrolled = { name: "loop", self: { name: "loop", self: {} } };
		expect(() => {
			void runtime.expect(cycle()).toEqual(unrolled);
		}).toThrow(expect.objectContaining({ name: "AssertionError", matcher: "toEqual" }));
	});

	test("supports resolves, rejects, and throw matching", async () => {
		await runtime.expect(Promise.resolve({ answer: 42 })).resolves.toEqual({
			answer: 42,
		});
		await runtime
			.expect(Promise.reject(new TypeError("duplicate key")))
			.rejects.toThrow(TypeError);
		void runtime
			.expect(() => {
				throw new Error("bad route");
			})
			.toThrow(/route/);
	});

	test("matches array containment by element identity", async () => {
		const item = { id: 1 };
		const equal = { id: 1 };
		void runtime.expect([item]).toContain(item);
		void runtime.expect([item]).not.toContain(equal);
		expect(() => {
			void runtime.expect([item]).toContain(equal);
		}).toThrow(/toContain failed/);
		await runtime.expect(Promise.resolve([item])).resolves.not.toContain(equal);
		void runtime.expect("garden").toContain("ard");
	});

	test("returns owned assertion details and a structural diff", async () => {
		runtime.test("failure", () => {
			void runtime.expect({ status: 200, body: [1, 2] }).toEqual({
				status: 400,
				body: [1, 3],
			});
		});

		const result = await run();
		const failed = result.events.find((event) => event.type === "test-fail");
		expect(failed?.failures?.[0]).toMatchObject({
			kind: "assertion",
			matcher: "toEqual",
		});
		const diff = failed?.failures?.[0]?.diff;
		for (const status of [200, 400])
			expect(diff).toMatch(new RegExp(`["']?status["']?\\s*:\\s*${status}\\b`));
	});
});
