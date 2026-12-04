/**
 * Checks source formatting after redacting application-specific comments.
 * A whitespace-only line or stacked empty lines must not be left in public SDK source.
 * Template-literal content is intentionally excluded to preserve generated XML.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
let findings = 0;
let checked = 0;
function visit(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const filepath = join(directory, item.name);
    if (item.isDirectory()) { visit(filepath); continue; }
    if (!item.isFile() || !item.name.endsWith(".ts")) continue;
    checked++;
    let inTemplate = false;
    let previousBlank = false;
    for (const [index, line] of readFileSync(filepath, "utf8").split(/\r?\n/).entries()) {
      const blank = /^\s*$/.test(line);
      if (!inTemplate && blank && (line.length !== 0 || previousBlank)) {
        findings++;
        process.stderr.write(
          `Unexpected source whitespace: ${relative(root, filepath)}:${index + 1}\n`,
        );
      }
      previousBlank = !inTemplate && blank;
      let backticks = 0;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === "`" && line[i - 1] !== "\\") backticks++;
      }
      if (backticks % 2 !== 0) inTemplate = !inTemplate;
    }
    if (inTemplate) {
      findings++;
      process.stderr.write(`Unbalanced template boundary: ${relative(root, filepath)}\n`);
    }
  }
}
visit(join(root, "src"));
if (findings) process.exit(1);
process.stdout.write(`Source-spacing gate PASS (${checked} TypeScript files)\n`);
