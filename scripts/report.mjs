import fs from "node:fs";

// Fim do objeto JSON que começa em `start`, respeitando strings e escapes (ou -1).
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

// O último objeto JSON do texto que `accept` aceita. Texto antes, depois ou entre objetos não atrapalha.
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

// Validação do subconjunto de JSON Schema que os schemas do plugin usam: type, enum, required,
// properties, additionalProperties false e items.
export function schemaErrors(schema, value, where = "$") {
  const errors = [];
  const types = [].concat(schema.type || []);
  if (types.length && !types.some(type => TYPES[type]?.(value))) return [`${where}: esperado ${types.join(" ou ")}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${where}: valor fora de ${schema.enum.join(", ")}`);
  if (TYPES.object(value)) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) errors.push(`${where}.${key}: obrigatório`);
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties?.[key]) errors.push(...schemaErrors(schema.properties[key], item, `${where}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${where}.${key}: campo não previsto`);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => errors.push(...schemaErrors(schema.items, item, `${where}[${i}]`)));
  return errors;
}

export function schemaErrorsFromFile(file, value) {
  return schemaErrors(JSON.parse(fs.readFileSync(file, "utf8")), value);
}
