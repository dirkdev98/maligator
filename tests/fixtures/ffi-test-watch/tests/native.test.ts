import { watch_next, watch_report, watch_value } from "maligator:ffi/watch";
import { expect, test } from "maligator:test";

test("calls native code", () => {
	watch_report();
	expect(watch_value()).toBe(1);
	expect(watch_next()).toBe(1);
});
