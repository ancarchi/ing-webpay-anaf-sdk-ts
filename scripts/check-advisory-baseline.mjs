/** Fail closed on any reported advisory, including development dependencies. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
export function inspectAdvisories(runtime, full) {
  const errors=[];
  function valid(report) {
    if (!report || report.error || report.auditReportVersion !== 2 || !report.vulnerabilities ||
        typeof report.vulnerabilities !== "object" || Array.isArray(report.vulnerabilities)) return false;
    const counts=report.metadata?.vulnerabilities;
    if (!counts || !["info","low","moderate","high","critical","total"].every(k=>Number.isSafeInteger(counts[k])&&counts[k]>=0)) return false;
    const entries=Object.values(report.vulnerabilities);
    return counts.total===entries.length &&
      ["info","low","moderate","high","critical"].every(k=>entries.filter(x=>x?.severity===k).length===counts[k]);
  }
  if (!valid(runtime) || !valid(full)) return ["Invalid or incomplete npm audit evidence"];
  if (Object.keys(runtime.vulnerabilities).length!==0) errors.push("Runtime advisory detected");
  if (Object.keys(full.vulnerabilities).length!==0) errors.push("Full dependency advisory detected");
  return errors;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [runtime,full]=process.argv.slice(2).map(p=>JSON.parse(readFileSync(p,"utf8")));
  const errors=inspectAdvisories(runtime,full);
  if(errors.length) { console.error(errors.join("\n")); process.exitCode=1; }
  else console.log("Advisory gate PASS: zero reported vulnerabilities in runtime and full dependency tree");
}
