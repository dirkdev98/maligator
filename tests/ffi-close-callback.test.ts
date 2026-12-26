import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { planBindings } from "../src/ffi/binding-plan.ts";
import { extractCModel } from "../src/ffi/c-extract.ts";
import type { CModel } from "../src/ffi/c-model.ts";
import type { MaligatorFfiValueFacts } from "../src/public-api.d.ts";

describe("one-shot C close completion contracts", () => {
	let model: CModel;
	beforeAll(() => {
		const compiler = process.env.CC ?? "clang";
		const version = spawnSync(compiler, ["--version"], { encoding: "utf8" });
		expect(version.status, version.stderr).toBe(0);
		model = extractCModel({
			compiler: { path: compiler, version: version.stdout.split("\n")[0]! },
			environment: process.env,
			headers: ["close.h"],
			compileArguments: [
				"-I",
				path.resolve(import.meta.dirname, "fixtures/ffi-close-callback"),
			],
		});
	});
	it("selects the closing handle by its 1-based position", () => {
		const completion = (closes: string) =>
			planBindings(model, {
				types: { CloseBase: { handle: {} } },
				functions: { close_later: { params: { done: { callback: { closes } } } } },
			})
				.functions.find((entry) => entry.name === "close_later")
				?.params.find((entry) => entry.name === "done")?.value;
		const byName = completion("handle");
		expect(byName).toMatchObject({
			kind: "callback",
			lifetime: { kind: "completion", param: 0 },
		});
		expect(completion("1")).toEqual(byName);
	});
	it.each([
		["close_later", { callback: { closes: "missing" } }, "pointer handle input"],
		["close_later", { nullable: true, callback: { closes: "handle" } }, "nonnullable"],
		[
			"close_later",
			{ callback: { closes: "handle", params: { "1": { nullable: true } } } },
			"nonnullable",
		],
		["close_status", { callback: { closes: "handle" } }, "returns void"],
		["close_wrong", { callback: { closes: "handle" } }, "closing handle"],
		["close_missing", { callback: { closes: "handle" } }, "handle or user data"],
		[
			"close_later",
			{ callback: { closes: "handle", replaced: true } },
			"replaced and closes are alternative lifetimes",
		],
		[
			"close_later",
			{ callback: { owner: "handle" } },
			"owner applies to callbacks kept with release or replaced",
		],
	] satisfies Array<[string, MaligatorFfiValueFacts, string]>)(
		"rejects an unsound lifetime on %s with %j",
		(name, done, message) => {
			expect(() =>
				planBindings(model, {
					types: { CloseBase: { handle: {} }, CloseOther: { handle: {} } },
					functions: { [name]: { params: { done } } },
				}),
			).toThrow(message);
		},
	);
});
