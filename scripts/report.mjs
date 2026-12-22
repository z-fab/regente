import fs from "node:fs";

// End of the JSON object that starts at `start`, respecting strings and escapes (or -1).
function objectEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) return i;
  }
  return -1;
}

// The last JSON object in the text that `accept` accepts. Text before, after or between objects does not matter.
export function lastJsonObject(text, accept = () => true) {
  const source = String(text || "");
  let tries = 0;
  for (let start = source.lastIndexOf("{"); start >= 0 && tries < 5000; start = source.lastIndexOf("{", start - 1), tries += 1) {
    const end = objectEnd(source, start);
    if (end < 0) continue;
    let value;
    try { value = JSON.parse(source.slice(start, end + 1)); } catch { continue; }
    if (value && typeof value === "object" && !Array.isArray(value) && accept(value)) return value;
    if (start === 0) break;
  }
  return null;
}

const isReport = value => typeof value?.summary === "string" && Array.isArray(value.findings) &&
  value.findings.every(f => ["high", "medium", "low"].includes(f?.severity) &&
    [f.file, f.summary, f.failure_scenario].every(x => typeof x === "string") &&
    (f.line === null || Number.isInteger(f.line)));

export function parseReport(answer) {
  return lastJsonObject(answer, isReport);
}

const TYPES = {
  string: v => typeof v === "string",
  boolean: v => typeof v === "boolean",
  integer: v => Number.isInteger(v),
  number: v => typeof v === "number" && Number.isFinite(v),
  null: v => v === null,
  array: v => Array.isArray(v),
  object: v => v !== null && typeof v === "object" && !Array.isArray(v),
};

// Validates the JSON Schema subset the plugin schemas use: type, enum, required, properties,
// additionalProperties false and items.
export function schemaErrors(schema, value, where = "$") {
  const errors = [];
  const types = [].concat(schema.type || []);
  if (types.length && !types.some(type => TYPES[type]?.(value))) return [`${where}: expected ${types.join(" or ")}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${where}: value not in ${schema.enum.join(", ")}`);
  if (TYPES.object(value)) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) errors.push(`${where}.${key}: required`);
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties?.[key]) errors.push(...schemaErrors(schema.properties[key], item, `${where}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${where}.${key}: unexpected field`);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => errors.push(...schemaErrors(schema.items, item, `${where}[${i}]`)));
  return errors;
}

export function schemaErrorsFromFile(file, value) {
  return schemaErrors(JSON.parse(fs.readFileSync(file, "utf8")), value);
}
