/**
 * Checks arguments against the small JSON Schema subset this server writes for its own tools: an
 * object with typed properties, enums, string length bounds, required keys and no extra keys.
 * Substrate tools are not checked here; substrate validates its own arguments.
 */
export type ObjectSchema = {
  readonly type: "object";
  readonly properties: Readonly<Record<string, Record<string, unknown>>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
};

function typeOk(expected: unknown, value: unknown): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    default:
      return true;
  }
}

/** Returns the first problem as a message, or undefined when the input is acceptable. */
export function validateInput(
  schema: ObjectSchema,
  input: Record<string, unknown>,
): string | undefined {
  for (const key of schema.required ?? []) {
    if (input[key] === undefined) return `missing required argument: ${key}`;
  }
  for (const [key, value] of Object.entries(input)) {
    const spec = schema.properties[key];
    if (spec === undefined) {
      if (schema.additionalProperties === false) return `unknown argument: ${key}`;
      continue;
    }
    if (value === undefined) continue;
    if (!typeOk(spec.type, value)) return `argument ${key} must be ${String(spec.type)}`;
    if (Array.isArray(spec.enum) && !spec.enum.includes(value as never)) {
      return `argument ${key} must be one of: ${spec.enum.map(String).join(", ")}`;
    }
    if (typeof value === "string") {
      if (typeof spec.minLength === "number" && value.length < spec.minLength) {
        return `argument ${key} is shorter than ${spec.minLength} characters`;
      }
      if (typeof spec.maxLength === "number" && value.length > spec.maxLength) {
        return `argument ${key} is longer than ${spec.maxLength} characters`;
      }
    }
  }
  return undefined;
}
