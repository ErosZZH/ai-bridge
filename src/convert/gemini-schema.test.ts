import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGeminiSchema } from "./gemini-schema.js";
import { mapRequest } from "./request.js";

test("Gemini tuples retain all element shapes and allow unspecified trailing items", () => {
  assert.deepEqual(normalizeGeminiSchema({ type: "array", prefixItems: [{ type: "string" }, { type: "integer" }], items: false }), {
    type: "array", items: { anyOf: [{ type: "string" }, { type: "integer" }] }, maxItems: 2,
  });
  assert.deepEqual(normalizeGeminiSchema({ type: "array", prefixItems: [{ type: "string" }] }), {
    type: "array", items: {},
  });
});

test("Gemini moves malformed scalar array enums to items, not valid array-valued enums", () => {
  assert.deepEqual(normalizeGeminiSchema({ type: ["array", "null"], items: { type: "integer" }, enum: [0, 1, 2] }), {
    type: ["array", "null"], items: { type: "integer", enum: [0, 1, 2] },
  });
  const valid = { type: "array", items: { type: "integer" }, enum: [[1], [2]] };
  assert.deepEqual(normalizeGeminiSchema(valid), valid);
});

test("Gemini distributes required into discriminated object branches and preserves null", () => {
  const schema = {
    type: ["object", "null"], required: ["name"],
    anyOf: [
      { properties: { name: { const: "People" } } },
      { properties: { name: { const: "Email" }, folder: { type: "string" } }, required: ["folder"] },
    ],
  };
  const original = structuredClone(schema);
  assert.deepEqual(normalizeGeminiSchema(schema), {
    anyOf: [
      { type: ["object", "null"], properties: { name: { const: "People" } }, required: ["name"] },
      { type: ["object", "null"], properties: { name: { const: "Email" }, folder: { type: "string" } }, required: ["folder", "name"] },
    ],
  });
  assert.deepEqual(schema, original);
});

test("schema traversal preserves keyword-named properties and opaque annotation values", () => {
  const schema = {
    type: "object",
    properties: {
      type: { type: "string" },
      items: { type: "array", prefixItems: [{ type: "string" }], items: false },
      description: { type: "string" },
    },
    default: { prefixItems: [1], properties: {} },
    $defs: { nested: { properties: { value: { type: "string" } } } },
  };
  assert.deepEqual(normalizeGeminiSchema(schema), {
    ...schema,
    properties: { ...schema.properties, items: { type: "array", items: { anyOf: [{ type: "string" }] }, maxItems: 1 } },
    $defs: schema.$defs,
  });
});

test("valid mixed scalar/array enums retain their outer constraint", () => {
  for (const scalar of ["string", "number", "integer", "boolean"]) {
    const schema = { type: ["array", scalar], enum: [scalar === "string" ? "red" : scalar === "boolean" ? true : 1], items: { type: "string" } };
    assert.deepEqual(normalizeGeminiSchema(schema), schema);
  }
});

test("explicit object union branches do not gain null and oneOf null overlap survives", () => {
  for (const key of ["anyOf", "oneOf"]) {
    const branches = ["People", "Email"].map((name) => ({ type: "object", properties: { name: { const: name } } }));
    const result = normalizeGeminiSchema({ type: ["object", "null"], required: ["name"], [key]: branches });
    assert.deepEqual(result, { [key]: branches.map((branch) => ({ ...branch, required: ["name"] })) });
  }
  // Both untyped branches accept null; oneOf must still reject it by matching twice.
  const schema = { type: ["object", "null"], required: ["name"], oneOf: [
    { properties: { name: { const: "People" } } }, { properties: { name: { const: "Email" } } },
  ] };
  assert.deepEqual(normalizeGeminiSchema(schema), { oneOf: schema.oneOf.map((branch) => ({ ...branch, type: ["object", "null"], required: ["name"] })) });
});

test("properties does not imply object, including schemas under applicators", () => {
  const untyped = { properties: { label: { type: "string" } }, anyOf: [{ type: "string" }, { type: "object" }] };
  const schema = { properties: { value: untyped }, not: untyped, if: untyped, then: untyped, else: untyped };
  assert.deepEqual(normalizeGeminiSchema(schema), schema);
});

test("closed tuples retain stricter bounds; unevaluated constraints pass through", () => {
  for (const tail of [{ items: false }]) {
    const schema = { type: "array", prefixItems: [{ type: "string" }], ...tail };
    const result = normalizeGeminiSchema(schema) as Record<string, unknown>;
    assert.equal(result.maxItems, 1);
    assert.deepEqual(result.items, { anyOf: [{ type: "string" }] });
    assert.equal((normalizeGeminiSchema({ ...schema, maxItems: 0 }) as Record<string, unknown>).maxItems, 0);
  }
  const complex = { type: "array", prefixItems: [{ type: "string" }], unevaluatedItems: false, contains: { type: "number" } };
  assert.deepEqual(normalizeGeminiSchema(complex), complex);
});

test("reference-bearing schemas stay unchanged, including nested and escaped pointers", () => {
  const schema = {
    type: "object",
    properties: {
      "a/b": { type: "array", prefixItems: [{ type: "array", prefixItems: [{ type: "string" }], items: false }], items: false, $defs: { bridgeTuple: { type: "boolean" } } },
      copy: { $ref: "#/properties/a~1b/prefixItems/0/prefixItems/0" },
      outer: { $ref: "#/properties/a~1b/prefixItems/0" },
    },
    default: { $ref: "#/properties/a~1b/prefixItems/0" },
  };
  const original = structuredClone(schema);
  const result = normalizeGeminiSchema(schema) as typeof schema;
  assert.deepEqual(result, original);
  for (const name of ["copy", "outer"] as const) {
    const ref = result.properties[name].$ref;
    const target = decodeURIComponent(ref).slice(2).split("/").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")], result);
    assert.equal((target as Record<string, unknown>).type, name === "copy" ? "string" : "array");
  }
  assert.deepEqual(result.default, schema.default);
  assert.deepEqual(schema, original);
});

test("referenced nested tuples do not expand exponentially", () => {
  let nested: unknown = { type: "string" };
  for (let i = 0; i < 24; i++) nested = { type: "array", prefixItems: [nested], items: false };
  const schema = { properties: { nested, copy: { $ref: `#/properties/nested${"/prefixItems/0".repeat(24)}` } } };
  const before = JSON.stringify(schema);
  assert.equal(JSON.stringify(normalizeGeminiSchema(schema)), before);
});

test("references into tuple tails and separately referenced union branches retain their targets", () => {
  const schemas = [
    { type: "array", prefixItems: [{ type: "string" }], items: { $ref: "#/items/$defs/N", $defs: { N: { type: "number" } } } },
    { $defs: { tuple: { type: "array", prefixItems: [{ type: "string" }], items: { type: "integer" } } }, properties: { copy: { $ref: "#/$defs/tuple/items" } } },
    { properties: {
      strict: { type: "object", required: ["name"], anyOf: [{ properties: { name: { type: "string" } } }] },
      loose: { $ref: "#/properties/strict/anyOf/0" },
    } },
  ];
  for (const schema of schemas) assert.deepEqual(normalizeGeminiSchema(schema), schema);
});

test("tuples under non-monotone applicators are not relaxed", () => {
  const tuple = { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }], items: false, minItems: 2 };
  const reversed = { ...tuple, prefixItems: [...tuple.prefixItems].reverse() };
  const schemas = [
    { oneOf: [tuple, reversed] },
    { type: "array", not: { prefixItems: [false] } },
    { if: tuple, then: { const: ["x", 1] } },
    { type: "array", contains: tuple, maxContains: 1 },
    { not: { type: "array", enum: [1, 2], items: { type: "integer" } } },
  ];
  for (const schema of schemas) assert.deepEqual(normalizeGeminiSchema(schema), schema);
});

test("schema-valued and enclosing unevaluatedItems constraints remain effective", () => {
  const schemas = [
    { type: "array", prefixItems: [{ type: "string" }], unevaluatedItems: { type: "number" } },
    { type: "array", prefixItems: [{ type: "string" }], unevaluatedItems: false },
    { type: "array", allOf: [{ prefixItems: [{ type: "string" }] }], unevaluatedItems: false },
  ];
  for (const schema of schemas) assert.deepEqual(normalizeGeminiSchema(schema), schema);
});

test("embedded resources, encoded pointers and dynamic references remain intact", () => {
  const tuple = { type: "array", prefixItems: [{ type: "string" }], items: false };
  const schemas = [
    { properties: { child: { ...tuple, $id: "https://example.test/child", $defs: { copy: { $ref: "#/prefixItems/0" } } } } },
    { ...tuple, $defs: { copy: { $ref: "#%2FprefixItems%2F0" } } },
    { ...tuple, $defs: { copy: { $dynamicRef: "#/prefixItems/0" } } },
    { type: "array", prefixItems: [{ type: "string" }], unevaluatedItems: false, $dynamicRef: "#/$defs/all", $defs: { all: { items: true } } },
    { ...tuple, $recursiveRef: "#" },
  ];
  for (const schema of schemas) assert.deepEqual(normalizeGeminiSchema(schema), schema);
});

test("unsupported schema dialects and embedded dialect boundaries pass through", () => {
  const tuple = { type: "array", prefixItems: [{ type: "string" }], items: false };
  for (const dialect of ["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2019-09/schema", "https://example.test/custom"]) {
    const schema = { ...tuple, $schema: dialect };
    assert.deepEqual(normalizeGeminiSchema(schema), schema);
    const embedded = { properties: { old: schema, sibling: tuple } };
    assert.deepEqual(normalizeGeminiSchema(embedded), embedded);
  }
  assert.deepEqual(normalizeGeminiSchema({ ...tuple, $schema: "https://json-schema.org/draft/2020-12/schema" }), {
    type: "array", items: { anyOf: [{ type: "string" }] }, maxItems: 1, $schema: "https://json-schema.org/draft/2020-12/schema",
  });
});

test("reference-looking annotation data does not disable ordinary compatibility repairs", () => {
  const schema = { type: "array", prefixItems: [{ type: "string" }], default: { $ref: "#/prefixItems/0", $schema: "old" } };
  assert.deepEqual(normalizeGeminiSchema(schema), { type: "array", items: {}, default: schema.default });
});

test("deep JSON-round-trippable schemas pass through without overflowing", () => {
  let nested: unknown = { type: "string" };
  for (let i = 0; i < 3000; i++) nested = { type: "object", properties: { x: nested } };
  const serialized = JSON.stringify(nested);
  const parsed: unknown = JSON.parse(serialized);
  assert.equal(normalizeGeminiSchema(parsed), parsed);
  assert.equal(JSON.stringify(normalizeGeminiSchema(parsed)), serialized);
  const mapped = mapRequest({ model: "gemini-test", messages: [], tools: [{ name: "deep", input_schema: parsed }] });
  assert.equal(mapped.tools![0].function.parameters, parsed);
  assert.doesNotThrow(() => JSON.stringify(mapped));
});

test("depth-budget fallback preserves the entire schema, not partially normalized siblings", () => {
  let nested: unknown = { type: "string" };
  for (let i = 0; i < 110; i++) nested = { items: nested };
  const schema = { properties: { tuple: { type: "array", prefixItems: [{ type: "string" }] }, nested } };
  assert.equal(normalizeGeminiSchema(schema), schema);
});

test("contentSchema references trigger preservation of their tuple targets", () => {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    properties: {
      tuple: { type: "array", prefixItems: [{ type: "string" }] },
      encoded: { type: "string", contentMediaType: "application/json", contentSchema: { $ref: "#/properties/tuple/prefixItems/0" } },
    },
  };
  assert.equal(normalizeGeminiSchema(schema), schema);
});

test("legacy dependencies and tuple items preserve separately referenced schemas", () => {
  const strict = { type: "object", required: ["name"], anyOf: [{ properties: { name: { type: "string" } } }] };
  const schemas = [
    { properties: { strict }, dependencies: { trigger: { $ref: "#/properties/strict/anyOf/0" } } },
    { properties: { strict, legacy: { type: "array", items: [{ $ref: "#/properties/strict/anyOf/0" }] } } },
    { properties: { strict }, dependencies: { trigger: ["other"] } },
  ];
  for (const schema of schemas) assert.equal(normalizeGeminiSchema(schema), schema);
  // Keyword-named instance properties must not be mistaken for legacy syntax.
  const schema = { properties: { dependencies: { type: "array", prefixItems: [{ type: "string" }] } } };
  assert.deepEqual(normalizeGeminiSchema(schema), { properties: { dependencies: { type: "array", items: {} } } });
});

test("mapRequest normalizes Gemini tools only and preserves tool metadata", () => {
  const schema = { type: "object", properties: { tuple: { type: "array", prefixItems: [{ type: "string" }] } } };
  const tool = { name: "sample", description: "Sample", input_schema: schema, cache_control: { type: "ephemeral" as const } };
  for (const model of ["gemini-4-neon", "GEMINI-test"]) {
    const mapped = mapRequest({ model, messages: [], tools: [tool] }).tools![0].function;
    assert.deepEqual(mapped.parameters, { type: "object", properties: { tuple: { type: "array", items: {} } } });
    assert.equal(mapped.name, tool.name);
    assert.equal(mapped.description, tool.description);
    assert.deepEqual(mapped.cache_control, tool.cache_control);
  }
  for (const model of ["gpt-5.5", "claude-opus-4.8", "auto"]) {
    assert.deepEqual(mapRequest({ model, messages: [], tools: [tool] }).tools![0].function.parameters, schema);
  }
});
