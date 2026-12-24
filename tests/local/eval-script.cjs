// Runs the script that EVAL_SCRIPT names as global code compiled at run time.
(0, eval)(require("node:fs").readFileSync(process.env.EVAL_SCRIPT, "utf8"));
