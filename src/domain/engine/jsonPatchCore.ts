import { JsonPatchEdit } from "../types";

/** A JSON Patch operation could not be applied because the document did not match it. */
export class JsonPatchConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonPatchConflictError";
  }
}

/** A JSON Patch operation is invalid or unsupported for this document, independent of missing data. */
export class JsonPatchUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonPatchUnsupportedError";
  }
}

const JSON_PROPERTY_ORDER: unique symbol = Symbol("jsonPatchPropertyOrder");
type OrderedJsonObject = Record<string, unknown> & { [JSON_PROPERTY_ORDER]?: string[] };

/**
 * Record the source property order of an object whose keys came from a parsed document. JavaScript
 * enumerates integer-like object keys before string keys regardless of insertion order, so the
 * order is kept out-of-band and used by the format-preserving serializers.
 */
export function setJsonPropertyOrder(target: object, keys: string[]): void {
  Object.defineProperty(target, JSON_PROPERTY_ORDER, {
    value: keys.slice(),
    enumerable: false,
    configurable: false,
  });
}

export function getJsonPropertyOrder(target: object): string[] | undefined {
  return (target as OrderedJsonObject)[JSON_PROPERTY_ORDER];
}

export function orderedJsonPropertyNames(value: Record<string, unknown>): string[] {
  const order = getJsonPropertyOrder(value);
  if (!order) {
    return Object.keys(value);
  }
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const key of order) {
    if (hasOwnProperty(value, key) && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  for (const key of Object.keys(value)) {
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

function normalizeDecimalToken(token: string): { sign: string; digits: string; exponent: number } | null {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token.trim());
  if (!match) {
    return null;
  }
  let digits = `${match[2]}${match[3] ?? ""}`;
  let exponent = Number(match[4] ?? "0") - (match[3]?.length ?? 0);
  digits = digits.replace(/^0+/, "");
  if (digits.length === 0) {
    return { sign: "", digits: "0", exponent: 0 };
  }
  while (digits.endsWith("0")) {
    digits = digits.slice(0, -1);
    exponent += 1;
  }
  if (!Number.isSafeInteger(exponent)) {
    return null;
  }
  return { sign: match[1] === "-" ? "-" : "", digits, exponent };
}

function convertBaseDigitsToDecimal(digits: string, base: number): string | null {
  if (digits.length === 0) {
    return null;
  }
  const valueDigits: number[] = [0];
  for (const character of digits) {
    const digit = Number.parseInt(character, base);
    if (!Number.isInteger(digit) || digit < 0 || digit >= base) {
      return null;
    }
    let carry = digit;
    for (let index = 0; index < valueDigits.length; index += 1) {
      const current = valueDigits[index] * base + carry;
      valueDigits[index] = current % 10;
      carry = Math.floor(current / 10);
    }
    while (carry > 0) {
      valueDigits.push(carry % 10);
      carry = Math.floor(carry / 10);
    }
  }
  return valueDigits.reverse().join("").replace(/^0+/, "") || "0";
}

function multiplyAddDecimalSmall(value: string, multiplier: number, addend: number): string {
  const digits = (value.replace(/^0+/, "") || "0").split("").reverse().map(Number);
  let carry = addend;
  for (let index = 0; index < digits.length; index += 1) {
    const current = digits[index] * multiplier + carry;
    digits[index] = current % 10;
    carry = Math.floor(current / 10);
  }
  while (carry > 0) {
    digits.push(carry % 10);
    carry = Math.floor(carry / 10);
  }
  return digits.reverse().join("").replace(/^0+/, "") || "0";
}

export interface NumberTokenOptions {
  yamlVersion?: string;
}

function normalizeNumberToken(
  token: string,
  options: NumberTokenOptions = {},
): { sign: string; digits: string; exponent: number } | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const signPrefix = /^[+-]/.test(trimmed) ? trimmed[0] : "";
  const unsigned = trimmed.replace(/^[+-]/, "");
  const radixMatch = /^0([xobXOB])([0-9a-fA-F_]+)$/.exec(unsigned);
  if (radixMatch) {
    const base = radixMatch[1].toLowerCase() === "x" ? 16 : radixMatch[1].toLowerCase() === "o" ? 8 : 2;
    const decimal = convertBaseDigitsToDecimal(radixMatch[2].replace(/_/g, ""), base);
    if (decimal === null) {
      return null;
    }
    return normalizeDecimalToken(`${signPrefix === "-" ? "-" : ""}${decimal}`);
  }
  if (options.yamlVersion === "1.1") {
    const unsignedClean = unsigned.replace(/_/g, "");
    if (unsignedClean.length > 1 && /^0[0-7]+$/.test(unsignedClean)) {
      const decimal = convertBaseDigitsToDecimal(unsignedClean.slice(1), 8);
      if (decimal === null) {
        return null;
      }
      return normalizeDecimalToken(`${signPrefix === "-" ? "-" : ""}${decimal}`);
    }
    const cleaned = trimmed.replace(/_/g, "");
    const sexagesimal = /^([+-]?)(\d+)((?::[0-5]?\d)+)(?:\.(\d*))?$/.exec(cleaned);
    if (sexagesimal) {
      let accumulator = sexagesimal[2].replace(/^0+/, "") || "0";
      for (const group of sexagesimal[3].slice(1).split(":")) {
        accumulator = multiplyAddDecimalSmall(accumulator, 60, Number(group));
      }
      const fraction = sexagesimal[4] ?? "";
      const decimal = fraction.length > 0 ? `${accumulator}.${fraction}` : accumulator;
      return normalizeDecimalToken(`${sexagesimal[1] === "-" ? "-" : ""}${decimal}`);
    }
  }
  if (!/^[+-]?(?:(?:\d[\d_]*(?:\.[\d_]*)?)|(?:\.\d[\d_]*))(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return null;
  }
  let cleaned = trimmed.replace(/_/g, "");
  cleaned = cleaned.replace(/^([+-]?)\./, "$10.");
  cleaned = cleaned.replace(/\.(?=[eE]|$)/, "");
  return normalizeDecimalToken(cleaned);
}

/** True when a numeric source token maps to exactly the same decimal value as the JS number. */
export function isNumberTokenExactlyRepresentable(
  token: string,
  value: unknown,
  options: NumberTokenOptions = {},
): boolean {
  return numberTokenEqualsValue(token, value, options);
}

/** Compare a source numeric token (JSON or YAML syntax) with a JS number without losing precision. */
export function numberTokenEqualsValue(
  token: string,
  value: unknown,
  options: NumberTokenOptions = {},
): boolean {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return false;
  }
  const fromToken = normalizeNumberToken(token, options);
  const fromValue = normalizeDecimalToken(String(value));
  if (!fromToken || !fromValue) {
    return false;
  }
  if (fromToken.digits === "0" || fromValue.digits === "0") {
    return fromToken.digits === fromValue.digits;
  }
  return (
    fromToken.digits === fromValue.digits &&
    fromToken.exponent === fromValue.exponent &&
    fromToken.sign === fromValue.sign
  );
}

export function isJsonCompatibleValue(value: unknown, seen: WeakSet<object> = new WeakSet()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);

  let compatible: boolean;
  if (Array.isArray(value)) {
    compatible = value.every((item) => isJsonCompatibleValue(item, seen));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      compatible = false;
    } else {
      compatible = Object.keys(value).every((key) =>
        isJsonCompatibleValue((value as Record<string, unknown>)[key], seen),
      );
    }
  }

  seen.delete(value);
  return compatible;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function hasOwnProperty(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function defineOwnProperty(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function cloneJsonValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    const keys = orderedJsonPropertyNames(value);
    for (const key of keys) {
      defineOwnProperty(copy, key, cloneJsonValue(value[key]));
    }
    setJsonPropertyOrder(copy, keys);
    return copy as T;
  }
  return value;
}

export function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (typeof left !== typeof right || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => jsonValuesEqual(item, right[index]));
  }
  if (Array.isArray(right) || typeof left !== "object") {
    return false;
  }

  const leftObject = left as Record<string, unknown>;
  const rightObject = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObject);
  const rightKeys = Object.keys(rightObject);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every(
    (key) => hasOwnProperty(rightObject, key) && jsonValuesEqual(leftObject[key], rightObject[key]),
  );
}

export function parseJsonPointer(pointer: string): string[] {
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    throw new JsonPatchUnsupportedError(`Invalid JSON Pointer "${pointer}": it must start with "/" or be empty.`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((segment) => {
      if (/~(?![01])/.test(segment)) {
        throw new JsonPatchUnsupportedError(
          `Invalid JSON Pointer "${pointer}": "~" must be followed by "0" or "1".`,
        );
      }
      return segment.replace(/~1/g, "/").replace(/~0/g, "~");
    });
}

export function formatJsonPointer(segments: string[]): string {
  if (segments.length === 0) {
    return '""';
  }
  return segments
    .map((segment) => `/${segment.replace(/~/g, "~0").replace(/\//g, "~1")}`)
    .join("");
}

export function parseArrayIndex(segment: string, length: number, allowAppend: boolean): number {
  if (segment === "-") {
    if (allowAppend) {
      return length;
    }
    throw new JsonPatchUnsupportedError('"-" is only valid when adding an array item.');
  }
  if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
    throw new JsonPatchUnsupportedError(`"${segment}" is not a valid array index.`);
  }
  const index = Number(segment);
  if (!Number.isSafeInteger(index)) {
    throw new JsonPatchConflictError(
      `Array index ${segment} is out of bounds for an array with ${length} item(s).`,
    );
  }
  const maximum = allowAppend ? length : length - 1;
  if (index > maximum) {
    throw new JsonPatchConflictError(
      `Array index ${index} is out of bounds for an array with ${length} item(s).`,
    );
  }
  return index;
}

export function getValueAtPointer(root: unknown, segments: string[]): unknown {
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (Array.isArray(current)) {
      const arrayIndex = parseArrayIndex(segment, current.length, false);
      current = current[arrayIndex];
      continue;
    }
    if (isPlainObject(current)) {
      if (!hasOwnProperty(current, segment)) {
        throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
      }
      current = current[segment];
      continue;
    }
    throw new JsonPatchConflictError(
      `Path ${formatJsonPointer(segments)} cannot be resolved because ${formatJsonPointer(
        segments.slice(0, index),
      )} is not an object or array.`,
    );
  }
  return current;
}

function getParentValue(root: unknown, segments: string[], action: string): { parent: unknown; last: string } {
  if (segments.length === 0) {
    throw new JsonPatchUnsupportedError(`Cannot ${action} the document root.`);
  }
  const parent = getValueAtPointer(root, segments.slice(0, -1));
  if (!Array.isArray(parent) && !isPlainObject(parent)) {
    throw new JsonPatchConflictError(
      `Cannot ${action} ${formatJsonPointer(segments)} because its parent is not an object or array.`,
    );
  }
  return { parent, last: segments[segments.length - 1] };
}

function addValue(root: unknown, segments: string[], value: unknown): unknown {
  if (segments.length === 0) {
    return cloneJsonValue(value);
  }
  const { parent, last } = getParentValue(root, segments, "add");
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(last, parent.length, true);
    parent.splice(index, 0, cloneJsonValue(value));
    return root;
  }
  defineOwnProperty(parent as Record<string, unknown>, last, cloneJsonValue(value));
  return root;
}

function removeValue(root: unknown, segments: string[]): unknown {
  if (segments.length === 0) {
    throw new JsonPatchUnsupportedError("Cannot remove the document root.");
  }
  const { parent, last } = getParentValue(root, segments, "remove");
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(last, parent.length, false);
    parent.splice(index, 1);
    return root;
  }
  const objectParent = parent as Record<string, unknown>;
  if (!hasOwnProperty(objectParent, last)) {
    throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
  }
  delete objectParent[last];
  return root;
}

function replaceValue(root: unknown, segments: string[], value: unknown): unknown {
  if (segments.length === 0) {
    return cloneJsonValue(value);
  }
  const { parent, last } = getParentValue(root, segments, "replace");
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(last, parent.length, false);
    parent[index] = cloneJsonValue(value);
    return root;
  }
  const objectParent = parent as Record<string, unknown>;
  if (!hasOwnProperty(objectParent, last)) {
    throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
  }
  defineOwnProperty(objectParent, last, cloneJsonValue(value));
  return root;
}

function isProperPrefix(prefix: string[], path: string[]): boolean {
  return prefix.length < path.length && prefix.every((segment, index) => segment === path[index]);
}

function summarizeValue(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return String(value);
    }
    return serialized.length > 80 ? `${serialized.slice(0, 77)}...` : serialized;
  } catch {
    return String(value);
  }
}

/**
 * Apply one RFC 6902 operation to a JSON-compatible value and return the resulting root.
 *
 * The input value may be mutated for non-root operations; callers that need to preserve it should
 * clone before calling. `add` replaces an existing object member, array indices shift as specified,
 * and `move` removes the source before resolving the destination path.
 */
export function applyJsonPatchEditToValue(root: unknown, edit: JsonPatchEdit): unknown {
  const path = parseJsonPointer(edit.path);

  switch (edit.op) {
    case "add":
      return addValue(root, path, edit.value);
    case "remove":
      return removeValue(root, path);
    case "replace":
      return replaceValue(root, path, edit.value);
    case "test": {
      const actual = getValueAtPointer(root, path);
      if (!jsonValuesEqual(actual, edit.value)) {
        throw new JsonPatchConflictError(
          `test failed at ${formatJsonPointer(path)}: expected ${summarizeValue(edit.value)}, found ${summarizeValue(actual)}.`,
        );
      }
      return root;
    }
    case "move": {
      if (edit.from === undefined) {
        throw new JsonPatchUnsupportedError("move requires a from pointer.");
      }
      const from = parseJsonPointer(edit.from);
      if (isProperPrefix(from, path)) {
        throw new JsonPatchUnsupportedError(
          `Cannot move ${formatJsonPointer(from)} into its own child ${formatJsonPointer(path)}.`,
        );
      }
      if (from.length === path.length && from.every((segment, index) => segment === path[index])) {
        getValueAtPointer(root, from);
        return root;
      }
      const value = cloneJsonValue(getValueAtPointer(root, from));
      const afterRemove = removeValue(root, from);
      return addValue(afterRemove, path, value);
    }
    case "copy": {
      if (edit.from === undefined) {
        throw new JsonPatchUnsupportedError("copy requires a from pointer.");
      }
      const from = parseJsonPointer(edit.from);
      const value = cloneJsonValue(getValueAtPointer(root, from));
      return addValue(root, path, value);
    }
    default:
      throw new JsonPatchUnsupportedError(`Unsupported JSON Patch operation "${String((edit as { op: unknown }).op)}".`);
  }
}
