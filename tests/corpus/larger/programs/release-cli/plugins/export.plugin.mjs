import { markdown } from "./format.mjs";

export const name = "export";

export function register(root, services) {
  root.command("export <filename>").description("Export a Markdown release")
    .action(async (filename) => {
      const notes = await services.readNotes();
      await services.writeReport(filename, markdown(notes));
      services.output("exported", notes.length);
    });
}
