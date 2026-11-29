/* oxlint-disable no-console -- The fixture reports its results on standard output. */
import { shapes_canvas_open, shapes_canvases_open } from "maligator:ffi/shapes";

const collectGarbage = (
	globalThis as typeof globalThis & { __mal_collect_garbage: () => void }
).__mal_collect_garbage;

function openWithoutClosing(): void {
	shapes_canvas_open("Dropped");
}

openWithoutClosing();
console.log(`open before collection ${shapes_canvases_open()}`);
collectGarbage();
console.log(`open after collection ${shapes_canvases_open()}`);
