/**
 * Minimal JSON Schema validator for the discovered MCP `inputSchema` shapes of Realm's
 * tools/list descriptors. Supports the keywords those descriptors use (type, enum, const,
 * required, properties, additionalProperties, items, length/size/number bounds, pattern,
 * oneOf/anyOf/allOf). Unknown keywords are ignored; a schema that cannot be interpreted
 * fails open to the per-tool shape rules in the Realm wrapper.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeOk(value: unknown, expected: string): boolean {
  switch (expected) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

export function validateJsonSchema(
  value: unknown,
  schema: unknown,
  path = "$",
  depth = 0,
): string[] {
  if (depth > 16) return [`${path}: schema nesting too deep`];
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${path}: refused by schema`];
  if (!isRecord(schema)) return [];

  const errors: string[] = [];
  const expected = schema["type"];
  if (typeof expected === "string") {
    if (!typeOk(value, expected)) return [`${path}: expected ${expected}`];
  } else if (Array.isArray(expected)) {
    const allowed = expected.filter((entry): entry is string => typeof entry === "string");
    if (allowed.length > 0 && !allowed.some((entry) => typeOk(value, entry))) {
      return [`${path}: expected one of ${allowed.join("|")}`];
    }
  }

  if (Array.isArray(schema["enum"])) {
    const allowed = schema["enum"] as unknown[];
    if (!allowed.some((entry) => entry === value)) errors.push(`${path}: value not in enum`);
  }
  if ("const" in schema && schema["const"] !== value) {
    errors.push(`${path}: must equal const`);
  }

  if (typeof value === "string") {
    const minLength = schema["minLength"];
    const maxLength = schema["maxLength"];
    if (typeof minLength === "number" && value.length < minLength) {
      errors.push(`${path}: shorter than ${minLength}`);
    }
    if (typeof maxLength === "number" && value.length > maxLength) {
      errors.push(`${path}: longer than ${maxLength}`);
    }
    const pattern = schema["pattern"];
    if (typeof pattern === "string") {
      try {
        if (!new RegExp(pattern).test(value)) errors.push(`${path}: does not match pattern`);
      } catch {
        // an uninterpretable pattern is left to the per-tool rules
      }
    }
  }

  if (typeof value === "number") {
    const min = schema["minimum"];
    const max = schema["maximum"];
    if (typeof min === "number" && value < min) errors.push(`${path}: below minimum ${min}`);
    if (typeof max === "number" && value > max) errors.push(`${path}: above maximum ${max}`);
  }

  if (Array.isArray(value)) {
    const minItems = schema["minItems"];
    const maxItems = schema["maxItems"];
    if (typeof minItems === "number" && value.length < minItems) {
      errors.push(`${path}: fewer than ${minItems} items`);
    }
    if (typeof maxItems === "number" && value.length > maxItems) {
      errors.push(`${path}: more than ${maxItems} items`);
    }
    const items = schema["items"];
    if (items !== undefined) {
      for (const [index, entry] of value.entries()) {
        errors.push(...validateJsonSchema(entry, items, `${path}[${index}]`, depth + 1));
      }
    }
  }

  if (isRecord(value)) {
    const required = schema["required"];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !(key in value))
          errors.push(`${path}: missing required "${key}"`);
      }
    }
    const properties = isRecord(schema["properties"])
      ? (schema["properties"] as Record<string, unknown>)
      : {};
    const additional = schema["additionalProperties"];
    for (const [key, entry] of Object.entries(value)) {
      if (key in properties) {
        errors.push(...validateJsonSchema(entry, properties[key], `${path}.${key}`, depth + 1));
      } else if (additional === false) {
        errors.push(`${path}: unknown property "${key}"`);
      } else if (isRecord(additional)) {
        errors.push(...validateJsonSchema(entry, additional, `${path}.${key}`, depth + 1));
      }
    }
  }

  const oneOf = schema["oneOf"];
  if (Array.isArray(oneOf)) {
    const passing = oneOf.filter(
      (option) => validateJsonSchema(value, option, path, depth + 1).length === 0,
    );
    if (passing.length !== 1) errors.push(`${path}: must match exactly one oneOf branch`);
  }
  const anyOf = schema["anyOf"];
  if (Array.isArray(anyOf)) {
    const passing = anyOf.some(
      (option) => validateJsonSchema(value, option, path, depth + 1).length === 0,
    );
    if (!passing) errors.push(`${path}: must match at least one anyOf branch`);
  }
  const allOf = schema["allOf"];
  if (Array.isArray(allOf)) {
    for (const option of allOf) {
      errors.push(...validateJsonSchema(value, option, path, depth + 1));
    }
  }
  return errors;
}
