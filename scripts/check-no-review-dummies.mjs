// Fails when a dummy value from a review copy is left in any served or deployed file.
import { execFileSync } from "node:child_process";

const DUMMY = ["placeholder", "review"].join("_");
const paths = ["functions", "js", "css", "src", "login", "daftar", "public", "wrangler.toml"];
let found = "";
try {
  found = execFileSync("git", ["grep", "-n", "-I", DUMMY, "--", ...paths], { encoding: "utf8" });
} catch (error) {
  if (error.status !== 1) throw error;
}
if (found.trim()) {
  console.error("Dummy values left in served files:\n" + found.slice(0, 2000));
  process.exit(1);
}
console.log("no review dummy values in served files");
