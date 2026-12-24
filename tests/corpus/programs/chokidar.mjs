import chokidar from "chokidar";
const w = chokidar.watch("data");
w.on("ready", async () => {
	console.log(Object.values(w.getWatched()).flat().length);
	await w.close();
});
