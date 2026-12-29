import { getNodeValue, parseTree, printParseErrorCode } from "jsonc-parser";
import type { Node, ParseError } from "jsonc-parser";
import { BulkChangeError, JsonPatchEdit } from "../types";
import {
  JsonPatchConflictError,
  JsonPatchUnsupportedError,
  cloneJsonValue,
  defineOwnProperty,
  formatJsonPointer,
  hasOwnProperty,
  isJsonCompatibleValue,
  isNumberTokenExactlyRepresentable,
  isPlainObject,
  numberTokenEqualsValue,
  parseArrayIndex,
  parseJsonPointer,
  setJsonPropertyOrder,
} from "./jsonPatchCore";
import {
  detectEol,
  detectIndentUnit,
  formatJsonPretty,
  isOnOwnLine,
  leadingIndentAt,
  lineEndIncludingNewline,
  lineEndIndex,
  lineStartIndex,
  stringifyJsonCompact,
} from "./jsonPatchText";

interface JsonResolution {
  node: Node;
  parent: Node | null;
  parentProperty: Node | null;
  parentIndex: number | null;
  key: string | null;
}

function findDuplicateKey(node: Node): string | null {
  if (node.type === "object") {
    const seen = new Set<string>();
    for (const property of node.children ?? []) {
      const keyNode = property.children?.[0];
      const valueNode = property.children?.[1];
      if (keyNode) {
        const key = String(getNodeValue(keyNode));
        if (seen.has(key)) {
          return key;
        }
        seen.add(key);
      }
      if (valueNode) {
        const nested = findDuplicateKey(valueNode);
        if (nested !== null) {
          return nested;
        }
      }
    }
    return null;
  }
  if (node.type === "array") {
    for (const child of node.children ?? []) {
      const nested = findDuplicateKey(child);
      if (nested !== null) {
        return nested;
      }
    }
  }
  return null;
}

function parseJsonDocument(text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    disallowComments: true,
    allowTrailingComma: false,
  });

  if (!root || errors.length > 0) {
    const error = errors[0];
    const reason = error
      ? `${printParseErrorCode(error.error)} at offset ${error.offset}`
      : "the document is empty";
    throw new BulkChangeError("invalid_json", `Invalid JSON: ${reason}.`);
  }

  const duplicateKey = findDuplicateKey(root);
  if (duplicateKey !== null) {
    throw new BulkChangeError("invalid_json", `Invalid JSON: duplicate object key "${duplicateKey}".`);
  }
  return root;
}

function assertJsonDocumentIndex(documentIndex: number | null): void {
  if (documentIndex !== null && documentIndex !== 0) {
    throw new JsonPatchConflictError(
      `documentIndex ${documentIndex} is out of range: a JSON file contains one document.`,
    );
  }
}

function findProperty(objectNode: Node, key: string): Node | undefined {
  return (objectNode.children ?? []).find(
    (child) =>
      child.type === "property" &&
      child.children !== undefined &&
      child.children.length >= 2 &&
      String(getNodeValue(child.children[0])) === key,
  );
}

function resolveJsonPath(root: Node, segments: string[]): JsonResolution {
  let current = root;
  let parent: Node | null = null;
  let parentProperty: Node | null = null;
  let parentIndex: number | null = null;
  let key: string | null = null;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (current.type === "object") {
      const property = findProperty(current, segment);
      if (!property || !property.children || property.children.length < 2) {
        throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
      }
      parent = current;
      parentProperty = property;
      parentIndex = null;
      key = segment;
      current = property.children[1];
      continue;
    }
    if (current.type === "array") {
      const arrayIndex = parseArrayIndex(segment, (current.children ?? []).length, false);
      parent = current;
      parentProperty = null;
      parentIndex = arrayIndex;
      key = null;
      current = (current.children ?? [])[arrayIndex];
      continue;
    }
    throw new JsonPatchConflictError(
      `Path ${formatJsonPointer(segments)} cannot be resolved because ${formatJsonPointer(
        segments.slice(0, index),
      )} is not an object or array.`,
    );
  }

  return { node: current, parent, parentProperty, parentIndex, key };
}

function replaceJsonNode(
  text: string,
  node: Node,
  value: unknown,
  multilineContext = false,
): string {
  const oldText = text.slice(node.offset, node.offset + node.length);
  const rendered =
    oldText.includes("\n") || multilineContext
      ? formatJsonPretty(
          value,
          leadingIndentAt(text, node.offset),
          detectIndentUnit(text),
          detectEol(text),
        )
      : stringifyJsonCompact(value);
  return `${text.slice(0, node.offset)}${rendered}${text.slice(node.offset + node.length)}`;
}

function replaceJsonRoot(text: string, root: Node, value: unknown): string {
  return replaceJsonNode(text, root, value);
}

function insertJsonObjectMember(text: string, objectNode: Node, key: string, value: unknown): string {
  const children = objectNode.children ?? [];
  const keyText = JSON.stringify(key);
  const containerText = text.slice(objectNode.offset, objectNode.offset + objectNode.length);
  const multiline = containerText.includes("\n");
  const baseIndent = leadingIndentAt(text, objectNode.offset);
  const indentUnit = detectIndentUnit(text);
  const eol = detectEol(text);

  if (children.length === 0) {
    if (multiline) {
      const closeIndex = objectNode.offset + objectNode.length - 1;
      const closeLineStart = lineStartIndex(text, closeIndex);
      const childIndent = `${baseIndent}${indentUnit}`;
      const valueText = formatJsonPretty(value, childIndent, indentUnit, eol);
      return (
        text.slice(0, closeLineStart) +
        `${childIndent}${keyText}: ${valueText}${eol}` +
        text.slice(closeLineStart)
      );
    }
    const insertAt = objectNode.offset + 1;
    const valueText = stringifyJsonCompact(value);
    return `${text.slice(0, insertAt)}${keyText}: ${valueText}${text.slice(insertAt)}`;
  }

  const lastChild = children[children.length - 1];
  const lastEnd = lastChild.offset + lastChild.length;
  if (multiline) {
    const childIndent = isOnOwnLine(text, lastChild.offset)
      ? leadingIndentAt(text, lastChild.offset)
      : `${baseIndent}${indentUnit}`;
    const valueText = formatJsonPretty(value, childIndent, indentUnit, eol);
    return (
      text.slice(0, lastEnd) +
      `,${eol}${childIndent}${keyText}: ${valueText}` +
      text.slice(lastEnd)
    );
  }
  const valueText = stringifyJsonCompact(value);
  return `${text.slice(0, lastEnd)}, ${keyText}: ${valueText}${text.slice(lastEnd)}`;
}

function insertJsonArrayItem(text: string, arrayNode: Node, index: number, value: unknown): string {
  const children = arrayNode.children ?? [];
  const containerText = text.slice(arrayNode.offset, arrayNode.offset + arrayNode.length);
  const multiline = containerText.includes("\n");
  const baseIndent = leadingIndentAt(text, arrayNode.offset);
  const indentUnit = detectIndentUnit(text);
  const eol = detectEol(text);

  if (children.length === 0) {
    if (multiline) {
      const closeIndex = arrayNode.offset + arrayNode.length - 1;
      const closeLineStart = lineStartIndex(text, closeIndex);
      const childIndent = `${baseIndent}${indentUnit}`;
      const valueText = formatJsonPretty(value, childIndent, indentUnit, eol);
      return (
        text.slice(0, closeLineStart) +
        `${childIndent}${valueText}${eol}` +
        text.slice(closeLineStart)
      );
    }
    const insertAt = arrayNode.offset + 1;
    const valueText = stringifyJsonCompact(value);
    return `${text.slice(0, insertAt)}${valueText}${text.slice(insertAt)}`;
  }

  if (index === children.length) {
    const lastChild = children[children.length - 1];
    const lastEnd = lastChild.offset + lastChild.length;
    if (multiline) {
      const childIndent = isOnOwnLine(text, lastChild.offset)
        ? leadingIndentAt(text, lastChild.offset)
        : `${baseIndent}${indentUnit}`;
      const valueText = formatJsonPretty(value, childIndent, indentUnit, eol);
      return `${text.slice(0, lastEnd)},${eol}${childIndent}${valueText}${text.slice(lastEnd)}`;
    }
    const valueText = stringifyJsonCompact(value);
    return `${text.slice(0, lastEnd)}, ${valueText}${text.slice(lastEnd)}`;
  }

  const target = children[index];
  if (multiline && isOnOwnLine(text, target.offset)) {
    const lineStart = lineStartIndex(text, target.offset);
    const indent = text.slice(lineStart, target.offset);
    const valueText = formatJsonPretty(value, indent, indentUnit, eol);
    return `${text.slice(0, lineStart)}${indent}${valueText},${eol}${text.slice(lineStart)}`;
  }
  const valueText = stringifyJsonCompact(value);
  return `${text.slice(0, target.offset)}${valueText}, ${text.slice(target.offset)}`;
}

function isAloneOnLine(text: string, node: Node): boolean {
  if (!isOnOwnLine(text, node.offset)) {
    return false;
  }
  const end = node.offset + node.length;
  const lineEnd = lineEndIndex(text, end);
  return /^[ \t\r]*,?[ \t\r]*$/.test(text.slice(end, lineEnd));
}

function removeJsonChild(text: string, parent: Node, child: Node, index: number): string {
  const children = parent.children ?? [];
  const isObject = parent.type === "object";

  if (children.length === 1) {
    if (text.slice(parent.offset, parent.offset + parent.length).includes("\n") && isAloneOnLine(text, child)) {
      const start = lineStartIndex(text, child.offset);
      const end = lineEndIncludingNewline(text, child.offset + child.length);
      return `${text.slice(0, start)}${text.slice(end)}`;
    }
    const empty = isObject ? "{}" : "[]";
    return `${text.slice(0, parent.offset)}${empty}${text.slice(parent.offset + parent.length)}`;
  }

  if (isAloneOnLine(text, child)) {
    const start = lineStartIndex(text, child.offset);
    const end = lineEndIncludingNewline(text, child.offset + child.length);
    if (index === children.length - 1 && index > 0) {
      const previous = children[index - 1];
      const previousEnd = previous.offset + previous.length;
      const commaIndex = text.indexOf(",", previousEnd);
      if (commaIndex >= 0 && commaIndex < start) {
        return `${text.slice(0, commaIndex)}${text.slice(commaIndex + 1, start)}${text.slice(end)}`;
      }
    }
    return `${text.slice(0, start)}${text.slice(end)}`;
  }

  if (index < children.length - 1) {
    const next = children[index + 1];
    return `${text.slice(0, child.offset)}${text.slice(next.offset)}`;
  }
  const previous = children[index - 1];
  const previousEnd = previous.offset + previous.length;
  const childEnd = child.offset + child.length;
  return `${text.slice(0, previousEnd)}${text.slice(childEnd)}`;
}

function jsonNodeMatchesExpected(text: string, node: Node, expected: unknown): boolean {
  if (node.type === "number") {
    return numberTokenEqualsValue(text.slice(node.offset, node.offset + node.length), expected);
  }
  if (node.type === "string" || node.type === "boolean" || node.type === "null") {
    return getNodeValue(node) === expected;
  }
  if (node.type === "array") {
    if (!Array.isArray(expected)) {
      return false;
    }
    const children = node.children ?? [];
    return (
      children.length === expected.length &&
      children.every((child, index) => jsonNodeMatchesExpected(text, child, expected[index]))
    );
  }
  if (node.type === "object") {
    if (!isPlainObject(expected)) {
      return false;
    }
    const children = node.children ?? [];
    const expectedKeys = Object.keys(expected);
    if (children.length !== expectedKeys.length) {
      return false;
    }
    const seen = new Set<string>();
    for (const property of children) {
      const keyNode = property.children?.[0];
      const valueNode = property.children?.[1];
      if (!keyNode || !valueNode) {
        return false;
      }
      const key = String(getNodeValue(keyNode));
      if (!hasOwnProperty(expected, key) || seen.has(key)) {
        return false;
      }
      seen.add(key);
      if (!jsonNodeMatchesExpected(text, valueNode, expected[key])) {
        return false;
      }
    }
    return seen.size === expectedKeys.length;
  }
  return false;
}

function isProperPrefix(prefix: string[], path: string[]): boolean {
  return prefix.length < path.length && prefix.every((segment, index) => segment === path[index]);
}

function addJsonValue(text: string, root: Node, segments: string[], value: unknown): string {
  if (segments.length === 0) {
    return replaceJsonRoot(text, root, value);
  }

  const parentSegments = segments.slice(0, -1);
  const last = segments[segments.length - 1];
  const parent = resolveJsonPath(root, parentSegments).node;

  if (parent.type === "object") {
    const property = findProperty(parent, last);
    if (property && property.children && property.children.length >= 2) {
      const parentText = text.slice(parent.offset, parent.offset + parent.length);
      return replaceJsonNode(text, property.children[1], value, parentText.includes("\n"));
    }
    return insertJsonObjectMember(text, parent, last, value);
  }
  if (parent.type === "array") {
    const index = parseArrayIndex(last, (parent.children ?? []).length, true);
    return insertJsonArrayItem(text, parent, index, value);
  }
  throw new JsonPatchUnsupportedError(
    `Cannot add ${formatJsonPointer(segments)} because its parent is not an object or array.`,
  );
}

function removeJsonValue(text: string, root: Node, segments: string[]): string {
  if (segments.length === 0) {
    throw new JsonPatchUnsupportedError("Cannot remove the document root.");
  }
  const resolved = resolveJsonPath(root, segments);
  if (!resolved.parent) {
    throw new JsonPatchUnsupportedError("Cannot remove the document root.");
  }
  if (resolved.parent.type === "object") {
    if (!resolved.parentProperty || resolved.parentIndex !== null) {
      throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
    }
    const index = (resolved.parent.children ?? []).indexOf(resolved.parentProperty);
    return removeJsonChild(text, resolved.parent, resolved.parentProperty, index);
  }
  if (resolved.parent.type === "array" && resolved.parentIndex !== null) {
    return removeJsonChild(text, resolved.parent, resolved.node, resolved.parentIndex);
  }
  throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} cannot be removed.`);
}

function jsonNodeToOrderedValue(text: string, node: Node): unknown {
  if (node.type === "number") {
    const value = getNodeValue(node);
    const token = text.slice(node.offset, node.offset + node.length);
    if (!isNumberTokenExactlyRepresentable(token, value)) {
      throw new JsonPatchUnsupportedError(
        `Cannot copy or move number ${token} because it cannot be represented exactly.`,
      );
    }
    return value;
  }
  if (node.type === "array") {
    return (node.children ?? []).map((child) => jsonNodeToOrderedValue(text, child));
  }
  if (node.type === "object") {
    const result: Record<string, unknown> = {};
    const keys: string[] = [];
    for (const property of node.children ?? []) {
      const keyNode = property.children?.[0];
      const valueNode = property.children?.[1];
      if (!keyNode || !valueNode) {
        continue;
      }
      const key = String(getNodeValue(keyNode));
      keys.push(key);
      defineOwnProperty(result, key, jsonNodeToOrderedValue(text, valueNode));
    }
    setJsonPropertyOrder(result, keys);
    return result;
  }
  return getNodeValue(node);
}

function applyJsonOperation(text: string, documentIndex: number | null, edit: JsonPatchEdit): string {
  assertJsonDocumentIndex(documentIndex);
  const segments = parseJsonPointer(edit.path);

  switch (edit.op) {
    case "add": {
      const root = parseJsonDocument(text);
      return addJsonValue(text, root, segments, edit.value);
    }
    case "remove": {
      const root = parseJsonDocument(text);
      return removeJsonValue(text, root, segments);
    }
    case "replace": {
      const root = parseJsonDocument(text);
      if (segments.length === 0) {
        return replaceJsonRoot(text, root, edit.value);
      }
      const resolved = resolveJsonPath(root, segments);
      const parentText = resolved.parent
        ? text.slice(resolved.parent.offset, resolved.parent.offset + resolved.parent.length)
        : "";
      return replaceJsonNode(text, resolved.node, edit.value, parentText.includes("\n"));
    }
    case "test": {
      const root = parseJsonDocument(text);
      const target = resolveJsonPath(root, segments).node;
      if (!jsonNodeMatchesExpected(text, target, edit.value)) {
        throw new JsonPatchConflictError(`test failed at ${formatJsonPointer(segments)}.`);
      }
      return text;
    }
    case "copy": {
      if (edit.from === undefined) {
        throw new JsonPatchUnsupportedError("copy requires a from pointer.");
      }
      const from = parseJsonPointer(edit.from);
      const root = parseJsonDocument(text);
      const source = resolveJsonPath(root, from).node;
      if (from.length === segments.length && from.every((segment, index) => segment === segments[index])) {
        if (segments.length === 0) {
          return text;
        }
        const destinationParent = resolveJsonPath(root, segments.slice(0, -1)).node;
        if (destinationParent.type === "object") {
          return text;
        }
      }
      const value = jsonNodeToOrderedValue(text, source);
      return addJsonValue(text, root, segments, value);
    }
    case "move": {
      if (edit.from === undefined) {
        throw new JsonPatchUnsupportedError("move requires a from pointer.");
      }
      const from = parseJsonPointer(edit.from);
      if (isProperPrefix(from, segments)) {
        throw new JsonPatchUnsupportedError(
          `Cannot move ${formatJsonPointer(from)} into its own child ${formatJsonPointer(segments)}.`,
        );
      }
      const root = parseJsonDocument(text);
      const source = resolveJsonPath(root, from).node;
      if (from.length === segments.length && from.every((segment, index) => segment === segments[index])) {
        return text;
      }
      const value = jsonNodeToOrderedValue(text, source);
      const removed = removeJsonValue(text, root, from);
      const nextRoot = parseJsonDocument(removed);
      return addJsonValue(removed, nextRoot, segments, value);
    }
    default:
      throw new JsonPatchUnsupportedError(
        `Unsupported JSON Patch operation "${String((edit as { op: unknown }).op)}".`,
      );
  }
}

function withoutBom(text: string): { bom: string; body: string } {
  return text.startsWith("\uFEFF") ? { bom: "\uFEFF", body: text.slice(1) } : { bom: "", body: text };
}

export const jsonPatchEditor = {
  parseValue(text: string, documentIndex: number | null): unknown {
    assertJsonDocumentIndex(documentIndex);
    const { body } = withoutBom(text);
    const root = parseJsonDocument(body);
    const value = getNodeValue(root);
    if (!isJsonCompatibleValue(value)) {
      throw new BulkChangeError("unsupported_json_value", "The JSON document contains a value outside the JSON data model.");
    }
    return cloneJsonValue(value);
  },

  applyOperation(text: string, documentIndex: number | null, edit: JsonPatchEdit): string {
    const { bom, body } = withoutBom(text);
    return `${bom}${applyJsonOperation(body, documentIndex, edit)}`;
  },
};
