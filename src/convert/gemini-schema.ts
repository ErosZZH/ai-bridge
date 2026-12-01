// Copilot's Gemini schema adapter accepts only a subset of JSON Schema.
// Compatibility repairs deliberately relax ordinary tuple positions. They must
// not run where references, dialects or applicators make that relaxation unsafe.
type Schema = Record<string, unknown>;

function isObject(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const MAPS = new Set(["properties", "$defs", "definitions", "patternProperties", "dependentSchemas"]);
const LISTS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
const CHILDREN = new Set([
  "items", "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "propertyNames",
  "contains", "not", "if", "then", "else", "additionalItems", "contentSchema",
]);

// Only visit schema nodes: annotations and keyword-named properties are data.
function mapChildren(schema: Schema, visit: (value: unknown) => unknown): Schema {
  const out = { ...schema };
  for (const [key, value] of Object.entries(schema)) {
    if (MAPS.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visit(child)]));
    } else if (LISTS.has(key) && Array.isArray(value)) {
      out[key] = value.map(visit);
    } else if (CHILDREN.has(key)) {
      out[key] = visit(value);
    }
  }
  return out;
}

function declaredTypes(type: unknown): string[] | undefined {
  if (typeof type === "string") return [type];
  if (Array.isArray(type) && type.every((value) => typeof value === "string")) return type;
  return undefined;
}

export function normalizeGeminiSchema(schema: unknown): unknown {
  // Do not partially transform a reference graph: even an unchanged pointer can
  // change meaning when its target gains parent constraints or is relocated.
  // Passing these schemas through may expose an upstream compatibility error,
  // but preserves their contract and avoids resolving arbitrary resources.
  let preserve = false;
  let allowRelaxation = true;
  // Bound recursive callback frames before either inspection or normalization
  // can exhaust the stack. Deep schemas remain opaque, as before this mapper.
  const maxDepth = 100;
  function inspect(value: unknown, depth = 0): unknown {
    if (preserve || !isObject(value)) return value;
    if (depth >= maxDepth) {
      preserve = true;
      return value;
    }
    // Undeclared dialects can still contain legacy schema-child forms. Do not
    // rewrite their reference targets under an assumed 2020-12 interpretation.
    if (Object.hasOwn(value, "dependencies") || Array.isArray(value.items)) {
      preserve = true;
      return value;
    }
    if (["$ref", "$dynamicRef", "$recursiveRef", "$id", "id", "unevaluatedItems", "unevaluatedProperties"]
      .some((key) => Object.hasOwn(value, key))) preserve = true;
    if (Object.hasOwn(value, "$schema") &&
        value.$schema !== "https://json-schema.org/draft/2020-12/schema" &&
        value.$schema !== "https://json-schema.org/draft/2020-12/schema#") preserve = true;
    // Widening a branch can narrow not/oneOf/if or alter contains counts. Be
    // conservative for the entire tool schema rather than guessing polarity.
    if (["not", "oneOf", "if", "contains"].some((key) => Object.hasOwn(value, key))) allowRelaxation = false;
    if (!preserve) mapChildren(value, (child) => inspect(child, depth + 1));
    return value;
  }
  inspect(schema);
  if (preserve) return schema;

  function normalize(value: unknown): unknown {
    if (!isObject(value)) return value;
    const out = mapChildren(value, normalize);
    const types = declaredTypes(out.type);

    // Distribute the parent's object/null intersection into every branch.
    // No blanket object inference: properties alone also accepts non-objects.
    if (out.properties === undefined && Array.isArray(out.required) && types?.length &&
        types.every((type) => type === "object" || type === "null")) {
      for (const key of ["anyOf", "oneOf"]) {
        const branches = out[key];
        if (!Array.isArray(branches) || !branches.length ||
            !branches.every((branch) => isObject(branch) && isObject(branch.properties) &&
              (out.required as unknown[]).every((name) => typeof name === "string" && Object.hasOwn(branch.properties as Schema, name)))) continue;
        out[key] = branches.map((branch) => {
          const branchTypes = declaredTypes(branch.type);
          const intersection = branchTypes ? types.filter((type) => branchTypes.includes(type)) : types;
          if (!intersection.length) return false;
          return {
            ...branch,
            type: intersection.length === 1 ? intersection[0] : [...intersection],
            required: [...new Set([...(Array.isArray(branch.required) ? branch.required : []), ...out.required as unknown[]])],
          };
        });
        delete out.required;
        delete out.type;
        break;
      }
    }

    // Homogeneous items relax tuple positions, but preserve closed length caps.
    // No schema duplication or relocation: reference graphs bypass this repair.
    if (allowRelaxation && Array.isArray(out.prefixItems)) {
      const prefix = out.prefixItems;
      const alternatives = [...prefix];
      if (out.items === undefined || out.items === true) alternatives.push({});
      else if (isObject(out.items)) alternatives.push(out.items);
      if (out.items === false) out.maxItems = typeof out.maxItems === "number" ? Math.min(out.maxItems, prefix.length) : prefix.length;
      out.items = alternatives.some((item) => item === true || (isObject(item) && !Object.keys(item).length))
        ? {}
        : alternatives.length ? { anyOf: alternatives } : false;
      delete out.prefixItems;
    }

    // Repair the MCP array-element enum convention, not valid scalar unions.
    if (allowRelaxation && types?.includes("array") && types.every((type) => type === "array" || type === "null") &&
        Array.isArray(out.enum) && out.enum.length &&
        out.enum.every((item) => item !== null && !Array.isArray(item) && typeof item !== "object") &&
        (out.items === undefined || isObject(out.items))) {
      out.items = isObject(out.items) && out.items.enum !== undefined
        ? { allOf: [out.items, { enum: out.enum }] }
        : { ...(isObject(out.items) ? out.items : {}), enum: out.enum };
      delete out.enum;
    }
    return out;
  }
  return normalize(schema);
}
