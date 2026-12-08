export type DatabaseJsonPrimitive = string | number | boolean | null;

export type DatabaseJsonValue =
  | DatabaseJsonPrimitive
  | readonly DatabaseJsonValue[]
  | { readonly [key: string]: DatabaseJsonValue };

export function compareCodePoints(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function serialize(value: DatabaseJsonValue): string {
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Database JSON numbers must be finite.");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => serialize(entry)).join(",")}]`;
  }

  const record = value as Readonly<Record<string, DatabaseJsonValue>>;
  const entries = Object.keys(record)
    .sort(compareCodePoints)
    .map((key) => {
      const entry = record[key];
      if (entry === undefined) {
        throw new TypeError(`Database JSON property ${key} is undefined.`);
      }
      return `${JSON.stringify(key)}:${serialize(entry)}`;
    });
  return `{${entries.join(",")}}`;
}

export function canonicalDatabaseJson(value: DatabaseJsonValue): string {
  return serialize(value);
}

export function freezeDatabaseValue<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    value.forEach((entry) => freezeDatabaseValue(entry));
  } else {
    Object.values(value).forEach((entry) => freezeDatabaseValue(entry));
  }
  return Object.freeze(value);
}
