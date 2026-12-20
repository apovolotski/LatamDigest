import { parse } from "acorn";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function member(node) {
  if (node.type !== "MemberExpression") return;
  return node.computed ? node.property.value : node.property.name;
}

// Check the clock source, including references passed to callbacks. A second
// read can hide several calls away from the assertion in a fixture factory.
export function clockViolations(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true });
  const violations = [];
  function visit(node, parent) {
    if (!node?.type) return;
    const key = member(node);
    const owner = node.object?.name;
    const propertyName = (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
      || (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand);
    const date = (node.type === "Identifier" && node.name === "Date" && !propertyName)
      || (key === "Date" && ["global", "globalThis"].includes(owner));
    if (date) {
      const explicitDate = parent.type === "NewExpression" && parent.callee === node &&
        parent.arguments.some(arg => arg.type !== "SpreadElement");
      const conversion = parent.object === node && ["parse", "UTC", "prototype"].includes(member(parent));
      const typeCheck = parent.operator === "instanceof" && parent.right === node;
      if (!explicitDate && !conversion && !typeCheck) violations.push(node.loc.start);
    }
    if ((owner === "performance" && key === "now") || (owner === "process" && key === "hrtime")
        || (owner === "Temporal" && key === "Now")) violations.push(node.loc.start);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(item => visit(item, node));
      else visit(child, node);
    }
  }
  visit(ast);
  return violations;
}

export function checkTestClocks(root) {
  const files = readdirSync(root, { recursive: true }).filter(name => /\.[cm]?js$/.test(name)).sort();
  if (!files.length) throw new Error("No test sources found");
  const errors = [];
  for (const name of files) {
    const file = join(root, name);
    const path = relative(process.cwd(), file);
    try {
      for (const { line, column } of clockViolations(readFileSync(file, "utf8"))) {
        errors.push(`${path}:${line}:${column + 1} Use fixtureNow from test/fixture-time.js or an explicit timestamp. Mock Date for time-sensitive code.`);
      }
    } catch (error) {
      throw new Error(`Cannot check ${path}: ${error.message}`, { cause: error });
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return files.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const count = checkTestClocks(fileURLToPath(new URL("../test/", import.meta.url)));
  console.log(`Test clock check passed for ${count} files.`);
}
