import fs from "node:fs";
import path from "node:path";
import { RESULT_SCHEMA, TOOLS, toolInputJsonSchema } from "./contract.js";
import { packageRootFromHere } from "./config.js";

const root = packageRootFromHere();
const dir = path.join(root, "schemas");
fs.mkdirSync(dir, { recursive: true });
const document = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Godot MCP v0 tool inputs",
  tools: Object.fromEntries(TOOLS.map((tool) => [tool.name, {
    description: tool.description,
    input: toolInputJsonSchema(tool),
  }])),
  result: RESULT_SCHEMA,
};
fs.writeFileSync(path.join(dir, "tools.schema.json"), `${JSON.stringify(document, null, 2)}\n`);
process.stderr.write(`wrote ${path.join(dir, "tools.schema.json")}\n`);
