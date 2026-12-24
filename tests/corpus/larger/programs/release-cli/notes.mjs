import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const note = z.object({
  group: z.enum(["added", "fixed", "removed"]),
  text: z.string().min(1),
});
const notes = z.array(note);

export async function readNotes(workspace) {
  const source = await readFile(join(workspace, "release.json"), "utf8");
  return notes.parse(JSON.parse(source));
}
