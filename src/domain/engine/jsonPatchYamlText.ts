import { Alias, Parser, Scalar, YAMLMap, YAMLSeq, parseAllDocuments, parseDocument } from "yaml";
import type { Document, Node, Pair } from "yaml";
import { BulkChangeError, JsonPatchEdit } from "../types";
import {
  JsonPatchConflictError,
  JsonPatchUnsupportedError,
  cloneJsonValue,
  defineOwnProperty,
  formatJsonPointer,
  getValueAtPointer,
  hasOwnProperty,
  isJsonCompatibleValue,
  isNumberTokenExactlyRepresentable,
  isPlainObject,
  numberTokenEqualsValue,
  orderedJsonPropertyNames,
  parseArrayIndex,
  parseJsonPointer,
  setJsonPropertyOrder,
} from "./jsonPatchCore";
import {
  detectEol,
  isOnOwnLine,
  isWhitespaceOnly,
  leadingIndentAt,
  lineEndIncludingNewline,
  lineEndIndex,
  lineStartIndex,
  stringifyJsonCompact,
} from "./jsonPatchText";

interface YamlResolution {
  root: Node;
  node: Node;
  parent: YAMLMap | YAMLSeq | null;
  parentPair: Pair<unknown, unknown> | null;
  parentSeq: YAMLSeq | null;
  parentIndex: number | null;
  parentKey: string | null;
  segments: string[];
}

interface YamlDocumentSelection {
  doc: Document.Parsed;
  root: Node;
  documents: Document.Parsed[];
}

function shiftYamlNodeRanges(node: Node, offset: number, seen: Set<Node> = new Set()): void {
  if (offset === 0 || seen.has(node)) {
    return;
  }
  seen.add(node);
  const mutable = node as unknown as { range?: [number, number, number] };
  if (mutable.range) {
    mutable.range = [
      mutable.range[0] + offset,
      mutable.range[1] + offset,
      mutable.range[2] + offset,
    ];
  }
  if (node instanceof YAMLMap) {
    for (const item of node.items as Pair<unknown, unknown>[]) {
      if (item.key) {
        shiftYamlNodeRanges(item.key as Node, offset, seen);
      }
      if (item.value) {
        shiftYamlNodeRanges(item.value as Node, offset, seen);
      }
    }
    return;
  }
  if (node instanceof YAMLSeq) {
    for (const item of node.items as Node[]) {
      shiftYamlNodeRanges(item, offset, seen);
    }
  }
}

function parseYamlDocuments(text: string): Document.Parsed[] {
  const bomOffset = text.startsWith("\uFEFF") ? 1 : 0;
  const sourceText = bomOffset === 1 ? text.slice(1) : text;
  let documents: Document.Parsed[];
  try {
    documents = parseAllDocuments(sourceText, {
      prettyErrors: true,
      uniqueKeys: true,
    });
  } catch (error) {
    throw new BulkChangeError(
      "invalid_yaml",
      `Invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (documents.length === 0) {
    throw new BulkChangeError("invalid_yaml", "Invalid YAML: the file does not contain a document.");
  }
  for (const doc of documents) {
    if (doc.errors.length > 0) {
      throw new BulkChangeError("invalid_yaml", `Invalid YAML: ${doc.errors[0].message}`);
    }
  }
  if (bomOffset === 1) {
    for (const doc of documents) {
      if (doc.contents) {
        shiftYamlNodeRanges(doc.contents as Node, bomOffset);
      }
    }
  }
  return documents;
}

function yamlDocumentVersion(doc: Document.Parsed): string {
  const directives = doc.directives as { yaml?: { version?: string } } | undefined;
  return directives?.yaml?.version ?? "1.2";
}

function selectYamlDocument(text: string, documentIndex: number | null): YamlDocumentSelection {
  const documents = parseYamlDocuments(text);
  let index = documentIndex;
  if (index === null) {
    if (documents.length > 1) {
      throw new JsonPatchConflictError(
        `The YAML file contains ${documents.length} documents; set documentIndex to choose one.`,
      );
    }
    index = 0;
  }
  if (index < 0 || index >= documents.length) {
    throw new JsonPatchConflictError(
      `documentIndex ${index} is out of range: the YAML file contains ${documents.length} document(s).`,
    );
  }
  const doc = documents[index];
  const root = doc.contents as Node | null;
  if (!root) {
    throw new BulkChangeError(
      "invalid_yaml",
      `Invalid YAML: document ${index + 1} is empty.`,
    );
  }
  validateYamlJsonModel(root);
  return { doc, root, documents };
}

function validateYamlJsonModel(node: Node): void {
  if (node instanceof YAMLMap) {
    const seen = new Set<string>();
    for (const item of node.items as Pair<unknown, unknown>[]) {
      const key = item.key as Node;
      if (!(key instanceof Scalar)) {
        throw new BulkChangeError(
          "unsupported_yaml",
          "YAML mappings with non-scalar keys are not supported by jsonPatch.",
        );
      }
      const keyName = String(key.value);
      if (seen.has(keyName)) {
        throw new BulkChangeError(
          "unsupported_yaml",
          `YAML mapping contains distinct keys that both map to "${keyName}".`,
        );
      }
      seen.add(keyName);
      if (item.value) {
        validateYamlJsonModel(item.value as Node);
      }
    }
    return;
  }
  if (node instanceof YAMLSeq) {
    for (const item of node.items as Node[]) {
      validateYamlJsonModel(item);
    }
  }
}

function yamlNodeToReadValue(
  node: Node,
  doc: Document.Parsed,
  active: Set<Node> = new Set(),
  aliasBudget: { remaining: number } = { remaining: 100 },
): unknown {
  if (active.has(node)) {
    throw new BulkChangeError("invalid_yaml", "Invalid YAML: cyclic alias structure.");
  }
  if (node instanceof Alias) {
    if (aliasBudget.remaining <= 0) {
      throw new BulkChangeError("invalid_yaml", "Invalid YAML: excessive alias expansion.");
    }
    aliasBudget.remaining -= 1;
    active.add(node);
    const resolved = node.resolve(doc);
    if (!resolved) {
      throw new BulkChangeError("invalid_yaml", "Invalid YAML: an alias could not be resolved.");
    }
    const value = yamlNodeToReadValue(resolved, doc, active, aliasBudget);
    active.delete(node);
    return value;
  }
  if (node instanceof YAMLSeq) {
    active.add(node);
    const result = (node.items as Node[]).map((item) =>
      yamlNodeToReadValue(item, doc, active, aliasBudget),
    );
    active.delete(node);
    return result;
  }
  if (node instanceof YAMLMap) {
    active.add(node);
    const result: Record<string, unknown> = {};
    const keys: string[] = [];
    for (const item of node.items as Pair<unknown, unknown>[]) {
      const keyNode = item.key as Node;
      if (!(keyNode instanceof Scalar)) {
        throw new BulkChangeError(
          "unsupported_yaml",
          "YAML mappings with non-scalar keys are not supported by jsonPatch.",
        );
      }
      const key = String(keyNode.value);
      keys.push(key);
      defineOwnProperty(
        result,
        key,
        item.value ? yamlNodeToReadValue(item.value as Node, doc, active, aliasBudget) : null,
      );
    }
    active.delete(node);
    setJsonPropertyOrder(result, keys);
    return result;
  }
  if (node instanceof Scalar) {
    return node.value ?? null;
  }
  throw new BulkChangeError("unsupported_yaml", "This YAML node cannot be converted to a JSON value.");
}

function documentValue(selection: YamlDocumentSelection): unknown {
  let value: unknown;
  try {
    value = yamlNodeToReadValue(selection.root, selection.doc);
  } catch (error) {
    if (error instanceof BulkChangeError) {
      throw error;
    }
    throw new BulkChangeError(
      "invalid_yaml",
      `Invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isJsonCompatibleValue(value)) {
    throw new BulkChangeError(
      "unsupported_yaml_value",
      "The YAML document contains values outside the JSON data model.",
    );
  }
  return cloneJsonValue(value);
}

function rangeOf(node: Node): [number, number, number] {
  if (!node.range) {
    throw new BulkChangeError("unsupported_yaml", "The YAML parser did not provide a source range for this node.");
  }
  return node.range as [number, number, number];
}

function assertEditableNode(node: Node): void {
  if (node instanceof Alias) {
    throw new JsonPatchUnsupportedError("YAML aliases cannot be modified by a patch.");
  }
  if ((node as { anchor?: string | null }).anchor) {
    throw new JsonPatchUnsupportedError("YAML anchors cannot be modified by a patch.");
  }
  if ((node as { tag?: string | null }).tag) {
    throw new JsonPatchUnsupportedError("Explicitly tagged YAML values cannot be modified by a patch.");
  }
}

function assertSubtreeEditable(node: Node): void {
  assertEditableNode(node);
  if (node instanceof YAMLMap) {
    for (const item of node.items as Pair<unknown, unknown>[]) {
      assertSubtreeEditable(item.key as Node);
      if (item.value) {
        assertSubtreeEditable(item.value as Node);
      }
    }
    return;
  }
  if (node instanceof YAMLSeq) {
    for (const item of node.items as Node[]) {
      assertSubtreeEditable(item);
    }
  }
}

function isBlockCollection(node: Node): boolean {
  return (node instanceof YAMLMap || node instanceof YAMLSeq) && node.flow !== true;
}

function stripTrailingCarriageReturn(value: string): string {
  return value.endsWith("\r") ? value.slice(0, -1) : value;
}

const collectYamlCommentOffsets = (text: string): number[] => {
  const offsets: number[] = [];
  const bomOffset = text.startsWith("\uFEFF") ? 1 : 0;
  const source = bomOffset === 1 ? text.slice(1) : text;
  const visited = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (!value || typeof value !== "object" || visited.has(value)) {
      return;
    }
    visited.add(value);
    const token = value as { type?: unknown; offset?: unknown };
    if (token.type === "comment" && typeof token.offset === "number") {
      offsets.push(token.offset + bomOffset);
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "source") {
        continue;
      }
      visit(child);
    }
  };
  try {
    for (const token of new Parser().parse(source)) {
      visit(token);
    }
  } catch {
    return offsets;
  }
  return offsets;
};

function extractYamlComment(text: string, start: number, end: number): string {
  const offset = collectYamlCommentOffsets(text).find((candidate) => candidate >= start && candidate < end);
  if (offset === undefined) {
    return "";
  }
  return stripTrailingCarriageReturn(text.slice(offset, lineEndIndex(text, offset)));
}

function yamlCommentOffsetsInSpan(text: string, start: number, end: number): number[] {
  return collectYamlCommentOffsets(text).filter((offset) => offset >= start && offset < end);
}

function spanContainsYamlComment(text: string, start: number, end: number): boolean {
  return collectYamlCommentOffsets(text).some((offset) => offset >= start && offset < end);
}

function assertNoYamlCommentInSpan(
  text: string,
  start: number,
  end: number,
  action: string,
): void {
  if (spanContainsYamlComment(text, start, end)) {
    throw new JsonPatchUnsupportedError(
      `Cannot ${action} because the affected range contains a YAML comment.`,
    );
  }
}

function isSafeYamlPlainString(value: string): boolean {
  if (value.length === 0 || value !== value.trim()) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(value)) {
    return false;
  }
  if (value.includes(": ") || value.endsWith(":") || value.includes(" #")) {
    return false;
  }
  if (/^(?:y|n|true|false|null|~|yes|no|on|off)$/i.test(value)) {
    return false;
  }
  if (value === "=" || value === "<<") {
    return false;
  }
  if (/^[+-]?\.(?:inf|nan)$/i.test(value)) {
    return false;
  }
  const normalizedDigits = value.replace(/_/g, "");
  if (/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(normalizedDigits)) {
    return false;
  }
  if (
    /^[-+]?0x[0-9a-f]+$/i.test(normalizedDigits) ||
    /^[-+]?0o[0-7]+$/i.test(normalizedDigits) ||
    /^[-+]?0b[01]+$/i.test(normalizedDigits)
  ) {
    return false;
  }
  if (/^[-+]?\d[\d_]*(?::[0-5]?\d)+(?:\.\d*)?$/.test(value)) {
    return false;
  }
  if (/^\d{4}-\d{1,2}-\d{1,2}(?:$|[Tt\s])/.test(value)) {
    return false;
  }
  if (/^(?:---|\.\.\.)(?:\s|$)/.test(value)) {
    return false;
  }
  for (const version of ["1.1", "1.2"]) {
    try {
      const document = parseDocument(value, {
        version: version as "1.1" | "1.2",
        prettyErrors: false,
      });
      if (document.errors.length > 0 || !(document.contents instanceof Scalar)) {
        return false;
      }
      if (document.contents.value !== value) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function formatYamlKey(key: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(key) && isSafeYamlPlainString(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function containsUnsafeYamlControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function isNonEmptyPlainObject(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && orderedJsonPropertyNames(value).length > 0;
}

function isBlockYamlValue(value: unknown): boolean {
  return isNonEmptyPlainObject(value);
}

function detectYamlIndentUnit(text: string, root: Node): string {
  let indentUnit: string | null = null;
  const consider = (parentOffset: number, childOffset: number): void => {
    if (indentUnit !== null) {
      return;
    }
    const parentLineStart = lineStartIndex(text, parentOffset);
    const childLineStart = lineStartIndex(text, childOffset);
    const childPrefix = text.slice(childLineStart, childOffset);
    if (!/^ +$/.test(childPrefix)) {
      return;
    }
    const parentColumn =
      parentOffset -
      parentLineStart -
      (parentLineStart === 0 && text.startsWith("\uFEFF") ? 1 : 0);
    const childColumn =
      childOffset -
      childLineStart -
      (childLineStart === 0 && text.startsWith("\uFEFF") ? 1 : 0);
    const delta = childColumn - parentColumn;
    if (delta > 0 && delta <= 16) {
      indentUnit = " ".repeat(delta);
    }
  };
  const visit = (node: Node): void => {
    if (indentUnit !== null) {
      return;
    }
    if (node instanceof YAMLMap) {
      if (node.flow === true) {
        return;
      }
      for (const pair of node.items as Pair<unknown, unknown>[]) {
        const key = pair.key;
        if (!(key instanceof Scalar)) {
          continue;
        }
        const keyOffset = rangeOf(key)[0];
        const value = pair.value;
        if (value instanceof YAMLMap) {
          if (value.flow !== true) {
            const firstKey = value.items[0]?.key;
            if (firstKey instanceof Scalar) {
              consider(keyOffset, rangeOf(firstKey)[0]);
            }
          }
          visit(value);
        } else if (value instanceof YAMLSeq) {
          if (value.flow !== true && value.items.length > 0) {
            consider(keyOffset, rangeOf(value)[0]);
          }
          visit(value);
        }
        if (indentUnit !== null) {
          return;
        }
      }
      return;
    }
    if (node instanceof YAMLSeq) {
      if (node.flow === true) {
        return;
      }
      for (const item of node.items as unknown[]) {
        if (item instanceof YAMLMap || item instanceof YAMLSeq) {
          visit(item);
          if (indentUnit !== null) {
            return;
          }
        }
      }
    }
  };
  visit(root);
  return indentUnit ?? "  ";
}

function renderYamlMapEntryLines(
  key: string,
  value: unknown,
  keyPrefix: string,
  continuationIndent: string,
  indentUnit: string,
): string[] {
  const keyText = formatYamlKey(key);
  if (isNonEmptyPlainObject(value)) {
    const lines = [`${keyPrefix}${keyText}:`];
    const childIndent = continuationIndent + indentUnit;
    for (const childKey of orderedJsonPropertyNames(value)) {
      lines.push(
        ...renderYamlMapEntryLines(
          childKey,
          value[childKey],
          childIndent,
          childIndent,
          indentUnit,
        ),
      );
    }
    return lines;
  }
  if (Array.isArray(value) && value.length > 0) {
    const lines = [`${keyPrefix}${keyText}:`];
    const childIndent = continuationIndent + indentUnit;
    for (const item of value) {
      lines.push(...renderYamlSeqItemLines(item, childIndent, indentUnit));
    }
    return lines;
  }
  return [`${keyPrefix}${keyText}: ${renderYamlInline(value)}`];
}

function renderYamlSeqItemLines(
  value: unknown,
  indent: string,
  indentUnit: string,
): string[] {
  const prefix = `${indent}- `;
  if (isNonEmptyPlainObject(value)) {
    const continuation = prefix.replace("-", " ");
    const lines: string[] = [];
    const keys = orderedJsonPropertyNames(value);
    keys.forEach((key, index) => {
      const keyPrefix = index === 0 ? prefix : continuation;
      lines.push(
        ...renderYamlMapEntryLines(
          key,
          value[key],
          keyPrefix,
          continuation,
          indentUnit,
        ),
      );
    });
    return lines;
  }
  if (Array.isArray(value) && value.length > 0) {
    const childIndent = indent + indentUnit;
    return [
      prefix.trimEnd(),
      ...value.flatMap((item) => renderYamlSeqItemLines(item, childIndent, indentUnit)),
    ];
  }
  return [`${prefix}${renderYamlInline(value)}`];
}

function renderYamlBlockValueLines(
  value: unknown,
  indent: string,
  indentUnit: string,
): string[] | null {
  if (isNonEmptyPlainObject(value)) {
    const lines: string[] = [];
    for (const key of orderedJsonPropertyNames(value)) {
      lines.push(
        ...renderYamlMapEntryLines(key, value[key], indent, indent, indentUnit),
      );
    }
    return lines;
  }
  if (Array.isArray(value) && value.length > 0) {
    const lines: string[] = [];
    for (const item of value) {
      lines.push(...renderYamlSeqItemLines(item, indent, indentUnit));
    }
    return lines;
  }
  return null;
}

function renderYamlInline(value: unknown, options: { style?: string; flow?: boolean } = {}): string {
  if (options.flow) {
    return stringifyJsonCompact(value);
  }
  if (typeof value === "string") {
    if (options.style === "PLAIN" && isSafeYamlPlainString(value)) {
      return value;
    }
    if (options.style === "QUOTE_SINGLE" && !containsUnsafeYamlControl(value)) {
      return `'${value.replace(/'/g, "''")}'`;
    }
    if (options.style === undefined && isSafeYamlPlainString(value)) {
      return value;
    }
    return JSON.stringify(value);
  }
  return stringifyJsonCompact(value);
}

function emptyNullScalarAt(offset: number): Scalar {
  const node = new Scalar(null);
  (node as unknown as { range: [number, number, number] }).range = [offset, offset, offset];
  return node;
}

function setYamlNullPairValue(
  text: string,
  map: YAMLMap,
  pair: Pair<unknown, unknown>,
  value: unknown,
  eolFallback: string | null | undefined,
  indentUnit: string,
): string {
  const key = pair.key as Node;
  assertEditableNode(key);
  const keyRange = rangeOf(key);
  if (map.flow === true) {
    const rendered = renderYamlInline(value, { flow: true });
    return `${text.slice(0, keyRange[1])}: ${rendered}${text.slice(keyRange[1])}`;
  }
  const keyPrefix = keyOnLinePrefix(text, key);
  const questionIndex = keyPrefix.lastIndexOf("?");
  const beforeQuestion = questionIndex === -1 ? keyPrefix : keyPrefix.slice(0, questionIndex);
  const colonIndent = beforeQuestion.replace(/[^\s]/g, " ");
  const eol = resolveEol(text, eolFallback);
  const keyLineEnd = lineEndIndex(text, keyRange[1]);
  const lineEndWithNewline = lineEndIncludingNewline(text, keyRange[1]);
  const hasNewline = lineEndWithNewline > keyLineEnd;
  const blockLines = renderYamlBlockValueLines(
    value,
    `${colonIndent}${indentUnit}`,
    indentUnit,
  );
  if (blockLines) {
    if (hasNewline) {
      return `${text.slice(0, lineEndWithNewline)}${colonIndent}:${eol}${blockLines.join(eol)}${eol}${text.slice(lineEndWithNewline)}`;
    }
    return `${text}${eol}${colonIndent}:${eol}${blockLines.join(eol)}`;
  }
  const rendered = renderYamlInline(value);
  const colonLine = `${colonIndent}: ${rendered}`;
  if (hasNewline) {
    return `${text.slice(0, lineEndWithNewline)}${colonLine}${eol}${text.slice(lineEndWithNewline)}`;
  }
  return `${text}${eol}${colonLine}`;
}

function findYamlPair(map: YAMLMap, key: string): Pair<unknown, unknown> | undefined {
  const pair = map.items.find(
    (item) => item.key instanceof Scalar && String(item.key.value) === key,
  ) as Pair<unknown, unknown> | undefined;
  if (pair) {
    assertEditableNode(pair.key as Node);
  }
  return pair;
}

function resolveYamlPath(root: Node, segments: string[]): YamlResolution {
  let current = root;
  let parent: YAMLMap | YAMLSeq | null = null;
  let parentPair: Pair<unknown, unknown> | null = null;
  let parentSeq: YAMLSeq | null = null;
  let parentIndex: number | null = null;
  let parentKey: string | null = null;

  for (let index = 0; index < segments.length; index += 1) {
    assertEditableNode(current);
    const segment = segments[index];
    if (current instanceof YAMLMap) {
      const pair = findYamlPair(current, segment);
      if (!pair) {
        throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
      }
      parent = current;
      parentPair = pair;
      parentSeq = null;
      parentIndex = null;
      parentKey = segment;
      current = pair.value
        ? (pair.value as Node)
        : emptyNullScalarAt(rangeOf(pair.key as Node)[1]);
      continue;
    }
    if (current instanceof YAMLSeq) {
      const arrayIndex = parseArrayIndex(segment, current.items.length, false);
      const item = current.items[arrayIndex] as Node | undefined;
      if (!item) {
        throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
      }
      parent = current;
      parentPair = null;
      parentSeq = current;
      parentIndex = arrayIndex;
      parentKey = null;
      current = item;
      continue;
    }
    throw new JsonPatchConflictError(
      `Path ${formatJsonPointer(segments)} cannot be resolved because ${formatJsonPointer(
        segments.slice(0, index),
      )} is not an object or array.`,
    );
  }

  assertEditableNode(current);

  return {
    root,
    node: current,
    parent,
    parentPair,
    parentSeq,
    parentIndex,
    parentKey,
    segments,
  };
}

function keyOnLinePrefix(text: string, key: Node): string {
  const range = rangeOf(key);
  return text.slice(lineStartIndex(text, range[0]), range[0]);
}

function findMappingColon(text: string, key: Node): number {
  const keyRange = rangeOf(key);
  const colon = text.indexOf(":", keyRange[1]);
  const lineEnd = lineEndIndex(text, keyRange[1]);
  if (colon === -1 || colon > lineEnd) {
    throw new BulkChangeError(
      "unsupported_yaml",
      "Only simple 'key: value' YAML mappings can be patched; an explicit-key mapping was found.",
    );
  }
  return colon;
}

function pairEntryEnd(text: string, pair: Pair<unknown, unknown>): number {
  const key = pair.key as Node;
  const keyRange = rangeOf(key);
  const keyLineEnd = lineEndIncludingNewline(text, keyRange[1]);
  const value = pair.value as Node | null;
  if (!value) {
    return keyLineEnd;
  }
  const valueRange = rangeOf(value);
  return Math.max(valueRange[2], keyLineEnd);
}

function mapEntryEnd(text: string, map: YAMLMap): number {
  if (map.items.length === 0) {
    return rangeOf(map)[2];
  }
  return pairEntryEnd(text, map.items[map.items.length - 1] as Pair<unknown, unknown>);
}

function explicitKeyIndent(text: string, pair: Pair<unknown, unknown>): string | null {
  const value = pair.value as Node | null;
  if (value) {
    const valueRange = rangeOf(value);
    const valueLineStart = lineStartIndex(text, valueRange[0]);
    const beforeValue = text.slice(valueLineStart, valueRange[0]);
    const valueLineMatch = beforeValue.match(/^([ \t]*):[ \t]*$/);
    if (valueLineMatch) {
      return valueLineMatch[1];
    }
  }
  const key = pair.key as Node;
  const keyRange = rangeOf(key);
  const keyPrefix = text.slice(lineStartIndex(text, keyRange[0]), keyRange[0]);
  const keyPrefixMatch = keyPrefix.match(/^([ \t]*)\?[ \t]*$/);
  return keyPrefixMatch ? keyPrefixMatch[1] : null;
}

function mapIndent(text: string, map: YAMLMap): string {
  const items = map.items as Pair<unknown, unknown>[];
  for (const item of items) {
    const explicitIndent = explicitKeyIndent(text, item);
    if (explicitIndent !== null) {
      return explicitIndent;
    }
  }
  if (items.length >= 2) {
    const secondPrefix = keyOnLinePrefix(text, items[1].key as Node);
    if (isWhitespaceOnly(secondPrefix)) {
      return secondPrefix;
    }
  }
  if (items.length >= 1) {
    const prefix = keyOnLinePrefix(text, items[0].key as Node);
    if (isWhitespaceOnly(prefix)) {
      return prefix;
    }
    const lastDash = prefix.lastIndexOf("-");
    if (lastDash !== -1) {
      return `${prefix.slice(0, lastDash).replace(/[^\s]/g, " ")}  `;
    }
    return prefix.match(/^[ \t]*/)?.[0] ?? "";
  }
  return leadingIndentAt(text, rangeOf(map)[0]);
}

function sequenceItemPrefix(text: string, seq: YAMLSeq): string {
  const items = seq.items as Node[];
  if (items.length >= 2) {
    const secondRange = rangeOf(items[1]);
    const secondPrefix = text.slice(lineStartIndex(text, secondRange[0]), secondRange[0]);
    if (/^[ \t]*-[ \t]+$/.test(secondPrefix)) {
      return secondPrefix;
    }
  }
  const seqRange = rangeOf(seq);
  const lineStart = lineStartIndex(text, seqRange[0]);
  let prefixSlice = text.slice(lineStart, seqRange[0]);
  if (lineStart === 0 && prefixSlice.startsWith("\uFEFF")) {
    prefixSlice = prefixSlice.slice(1);
  }
  const indent = prefixSlice.replace(/[^\s]/g, " ");
  return `${indent}- `;
}

function resolveEol(text: string, fallback?: string | null): string {
  if (!text.includes("\n") && fallback) {
    return fallback;
  }
  return detectEol(text);
}

function replaceYamlScalarWithBlockValue(
  text: string,
  resolution: YamlResolution,
  value: unknown,
  eolFallback: string | null | undefined,
): string | null {
  const node = resolution.node;
  if (!(node instanceof Scalar)) {
    return null;
  }
  const range = rangeOf(node);
  const eol = resolveEol(text, eolFallback);
  const indentUnit = detectYamlIndentUnit(text, resolution.root);

  if (!resolution.parent) {
    const lines = renderYamlBlockValueLines(value, "", indentUnit);
    if (!lines) {
      return null;
    }
    const rootLineEnd = lineEndIndex(text, range[0]);
    const rootLineEndWithNewline = lineEndIncludingNewline(text, range[0]);
    const hadEol = rootLineEndWithNewline > rootLineEnd;
    const comment = extractYamlComment(text, range[1], rootLineEnd);
    if (comment) {
      const replacement = `${comment}${eol}${lines.join(eol)}`;
      return `${text.slice(0, range[0])}${replacement}${hadEol ? eol : ""}${text.slice(rootLineEndWithNewline)}`;
    }
    const oldText = text.slice(range[0], range[1]);
    const trailingEol = oldText.endsWith("\r\n")
      ? "\r\n"
      : oldText.endsWith("\n")
        ? "\n"
        : "";
    return `${text.slice(0, range[0])}${lines.join(eol)}${trailingEol}${text.slice(range[1])}`;
  }

  if (resolution.parent instanceof YAMLMap) {
    if (resolution.parent.flow === true) {
      return null;
    }
    const pair = resolution.parentPair;
    const key = pair?.key;
    if (!pair || !(key instanceof Scalar)) {
      return null;
    }
    const keyRange = rangeOf(key);
    const keyLineStart = lineStartIndex(text, keyRange[0]);
    const keyPrefix = text.slice(keyLineStart, keyRange[0]);
    if (/^[ \t]*(?:-[ \t]+)*\?[ \t]*$/.test(keyPrefix)) {
      const colon = findExplicitValueColon(text, key, node);
      const colonLineStart = lineStartIndex(text, colon);
      const beforeColon = text.slice(colonLineStart, colon);
      if (!isWhitespaceOnly(beforeColon)) {
        return null;
      }
      const blockLines = renderYamlBlockValueLines(
        value,
        `${beforeColon}${indentUnit}`,
        indentUnit,
      );
      if (!blockLines) {
        return null;
      }
      const spanStart = colonLineStart;
      const spanEnd = Math.max(range[2], lineEndIncludingNewline(text, colon));
      const commentOffsets = yamlCommentOffsetsInSpan(text, spanStart, spanEnd);
      const allowedCommentLines = new Set([
        colonLineStart,
        lineStartIndex(text, range[0]),
      ]);
      if (
        commentOffsets.length > 1 ||
        commentOffsets.some(
          (offset) => !allowedCommentLines.has(lineStartIndex(text, offset)),
        )
      ) {
        throw new JsonPatchUnsupportedError(
          "Cannot replace this YAML scalar because the affected range contains a YAML comment.",
        );
      }
      const comment =
        commentOffsets.length === 0
          ? ""
          : stripTrailingCarriageReturn(
              text.slice(commentOffsets[0], lineEndIndex(text, commentOffsets[0])),
            );
      const hadEol = text.slice(spanStart, spanEnd).endsWith("\n");
      const colonLine = `${beforeColon}:${comment ? ` ${comment}` : ""}`;
      return `${text.slice(0, spanStart)}${colonLine}${eol}${blockLines.join(eol)}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
    }
    const keySource = text.slice(keyRange[0], keyRange[1]);
    const keyColumn = keyPrefix.replace(/^\uFEFF/, "").length;
    const childIndent = `${" ".repeat(keyColumn)}${indentUnit}`;
    const blockLines = renderYamlBlockValueLines(value, childIndent, indentUnit);
    if (!blockLines) {
      return null;
    }
    const spanStart = keyLineStart;
    const spanEnd = Math.max(range[2], lineEndIncludingNewline(text, keyRange[1]));
    const commentOffsets = yamlCommentOffsetsInSpan(text, spanStart, spanEnd);
    const allowedCommentLines = new Set([
      keyLineStart,
      lineStartIndex(text, range[0]),
    ]);
    if (
      commentOffsets.length > 1 ||
      commentOffsets.some(
        (offset) => !allowedCommentLines.has(lineStartIndex(text, offset)),
      )
    ) {
      throw new JsonPatchUnsupportedError(
        "Cannot replace this YAML scalar because the affected range contains a YAML comment.",
      );
    }
    const comment =
      commentOffsets.length === 0
        ? ""
        : stripTrailingCarriageReturn(
            text.slice(commentOffsets[0], lineEndIndex(text, commentOffsets[0])),
          );
    const hadEol = text.slice(spanStart, spanEnd).endsWith("\n");
    const keyLine = `${keyPrefix}${keySource}:${comment ? ` ${comment}` : ""}`;
    return `${text.slice(0, spanStart)}${keyLine}${eol}${blockLines.join(eol)}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
  }

  if (resolution.parent instanceof YAMLSeq) {
    if (resolution.parent.flow === true || !isNonEmptyPlainObject(value)) {
      return null;
    }
    const itemLineStart = lineStartIndex(text, range[0]);
    const prefix = text.slice(itemLineStart, range[0]);
    if (!/^[ \t]*-[ \t]+$/.test(prefix)) {
      return null;
    }
    const itemIndent = prefix.replace(/-[ \t]*$/, "");
    const lines = renderYamlSeqItemLines(value, itemIndent, indentUnit);
    const firstLine = lines[0].startsWith(prefix)
      ? lines[0].slice(prefix.length)
      : lines[0].trimStart();
    const rest = lines.slice(1);
    const lineEnd = lineEndIndex(text, range[0]);
    const lineEndWithNewline = lineEndIncludingNewline(text, range[0]);
    const hadEol = lineEndWithNewline > lineEnd;
    const comment = extractYamlComment(text, range[1], lineEnd);
    if (comment) {
      const replacement = rest.length > 0 ? `${firstLine} ${comment}${eol}${rest.join(eol)}` : `${firstLine} ${comment}`;
      return `${text.slice(0, range[0])}${replacement}${hadEol ? eol : ""}${text.slice(lineEndWithNewline)}`;
    }
    const oldText = text.slice(range[0], range[1]);
    const replacement = rest.length > 0 ? `${firstLine}${eol}${rest.join(eol)}` : firstLine;
    const trailingEol = oldText.endsWith("\r\n")
      ? "\r\n"
      : oldText.endsWith("\n")
        ? "\n"
        : "";
    return `${text.slice(0, range[0])}${replacement}${trailingEol}${text.slice(range[1])}`;
  }

  return null;
}

function replaceYamlNodeValue(
  text: string,
  resolution: YamlResolution,
  value: unknown,
  eolFallback?: string | null,
): string {
  const node = resolution.node;
  assertSubtreeEditable(node);
  if (
    resolution.parent instanceof YAMLMap &&
    resolution.parentPair &&
    resolution.parentPair.value === null
  ) {
    return setYamlNullPairValue(
      text,
      resolution.parent,
      resolution.parentPair,
      value,
      eolFallback,
      detectYamlIndentUnit(text, resolution.root),
    );
  }

  if (isBlockCollection(node)) {
    return replaceYamlBlockCollection(text, resolution, value, eolFallback);
  }

  const range = rangeOf(node);
  const isBlockScalar =
    node instanceof Scalar && (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED");
  const commentsInside = collectYamlCommentOffsets(text).filter(
    (offset) => offset >= range[0] && offset < range[1],
  );
  if (!(node instanceof Scalar) && commentsInside.length > 0) {
    throw new JsonPatchUnsupportedError(
      "Cannot replace this YAML collection because the affected range contains a YAML comment.",
    );
  }
  const flowParent = resolution.parent instanceof YAMLMap || resolution.parent instanceof YAMLSeq
    ? resolution.parent.flow === true
    : false;
  if (
    commentsInside.length === 0 &&
    !(node instanceof Scalar) &&
    (node instanceof YAMLMap || node instanceof YAMLSeq) &&
    (isNonEmptyPlainObject(value) || (Array.isArray(value) && value.length > 0))
  ) {
    const nodeRange = rangeOf(node);
    const nodeText = text.slice(nodeRange[0], nodeRange[1]);
    let container: YAMLMap | YAMLSeq = node;
    if (resolution.parent instanceof YAMLMap || resolution.parent instanceof YAMLSeq) {
      const parentRange = rangeOf(resolution.parent);
      if (
        resolution.parent.flow === true &&
        text.slice(parentRange[0], parentRange[1]).includes("\n")
      ) {
        container = resolution.parent;
      }
    }
    if (nodeText.includes("\n") || container !== node) {
      const rendered = stringifyJsonFlowValue(
        value,
        flowValueBaseIndent(
          text,
          nodeRange[0],
          flowParent && (resolution.parent instanceof YAMLMap || resolution.parent instanceof YAMLSeq)
            ? resolution.parent
            : null,
        ),
        detectFlowIndentUnit(text, container),
        resolveEol(text, eolFallback),
      );
      const oldText = text.slice(nodeRange[0], nodeRange[1]);
      const trailingEol = oldText.endsWith("\r\n")
        ? "\r\n"
        : oldText.endsWith("\n")
          ? "\n"
          : "";
      return `${text.slice(0, nodeRange[0])}${rendered}${trailingEol}${text.slice(nodeRange[1])}`;
    }
  }
  if (commentsInside.length === 0 && node instanceof Scalar && flowParent) {
    const container = resolution.parent as YAMLMap | YAMLSeq;
    const containerRange = rangeOf(container);
    const containerText = text.slice(containerRange[0], containerRange[1]);
    const multilineValue = isNonEmptyPlainObject(value) || (Array.isArray(value) && value.length > 0);
    if (multilineValue && containerText.includes("\n")) {
      const rendered = stringifyJsonFlowValue(
        value,
        flowValueBaseIndent(text, range[0], container),
        detectFlowIndentUnit(text, container),
        resolveEol(text, eolFallback),
      );
      const oldText = text.slice(range[0], range[1]);
      const trailingEol = oldText.endsWith("\r\n")
        ? "\r\n"
        : oldText.endsWith("\n")
          ? "\n"
          : "";
      return `${text.slice(0, range[0])}${rendered}${trailingEol}${text.slice(range[1])}`;
    }
  }
  if (!flowParent && commentsInside.length === 0) {
    const blockReplacement = replaceYamlScalarWithBlockValue(
      text,
      resolution,
      value,
      eolFallback,
    );
    if (blockReplacement !== null) {
      return blockReplacement;
    }
  }
  let rendered: string;
  if (node instanceof Scalar) {
    rendered = renderYamlInline(value, { style: String(node.type), flow: flowParent });
  } else {
    rendered = renderYamlInline(value, { flow: true });
  }
  if (rendered === undefined) {
    throw new BulkChangeError("unsupported_yaml", "The replacement value cannot be serialized as YAML.");
  }

  if (commentsInside.length > 0) {
    const headerLineStart = lineStartIndex(text, range[0]);
    const headerLineEnd = lineEndIndex(text, range[0]);
    const onlyHeaderComments =
      isBlockScalar &&
      commentsInside.every((offset) => offset >= headerLineStart && offset < headerLineEnd);
    if (!onlyHeaderComments) {
      throw new JsonPatchUnsupportedError(
        "Cannot replace this YAML scalar because the affected range contains a YAML comment.",
      );
    }
    const suffix = stripTrailingCarriageReturn(
      text.slice(commentsInside[0], lineEndIndex(text, commentsInside[0])),
    );
    rendered = `${rendered} ${suffix}`;
  }

  if (node instanceof Scalar && range[0] === range[1]) {
    const before = text.slice(Math.max(0, range[0] - 1), range[0]);
    if (before === ":" || before === "-" || before === "?") {
      rendered = ` ${rendered}`;
    }
    if (text.slice(range[1], range[1] + 1) === "#") {
      rendered = `${rendered} `;
    }
  }

  const oldText = text.slice(range[0], range[1]);
  if (oldText.endsWith("\r\n") && !rendered.endsWith("\n")) {
    rendered += "\r\n";
  } else if (oldText.endsWith("\n") && !rendered.endsWith("\n")) {
    rendered += "\n";
  }

  return `${text.slice(0, range[0])}${rendered}${text.slice(range[1])}`;
}

function findExplicitValueColon(text: string, key: Node, value: Node): number {
  const keyRange = rangeOf(key);
  const valueStart = rangeOf(value)[0];
  let cursor = lineEndIncludingNewline(text, keyRange[1]);
  while (cursor <= valueStart) {
    const lineEnd = lineEndIndex(text, cursor);
    const line = text.slice(cursor, lineEnd);
    const leading = line.match(/^[ \t]*/)?.[0].length ?? 0;
    if (line[leading] === ":") {
      return cursor + leading;
    }
    if (line.trim() !== "" && !line.trim().startsWith("#")) {
      break;
    }
    const next = lineEndIncludingNewline(text, cursor);
    if (next <= cursor) {
      break;
    }
    cursor = next;
  }
  throw new BulkChangeError(
    "unsupported_yaml",
    "Could not find the explicit YAML value indicator for this mapping key.",
  );
}

function replaceYamlBlockCollection(
  text: string,
  resolution: YamlResolution,
  value: unknown,
  eolFallback?: string | null,
): string {
  const node = resolution.node;
  const range = rangeOf(node);
  const [commentSpanStart, commentSpanEnd] = replacementSpanForComments(text, resolution);
  assertNoYamlCommentInSpan(text, commentSpanStart, commentSpanEnd, "replace this YAML collection");
  const inline = renderYamlInline(value);
  const eol = resolveEol(text, eolFallback);
  const indentUnit = detectYamlIndentUnit(text, resolution.root);

  if (!resolution.parent) {
    const span = text.slice(range[0], range[2]);
    const trailingEol = span.endsWith("\r\n") ? "\r\n" : span.endsWith("\n") ? "\n" : "";
    const blockLines = renderYamlBlockValueLines(value, "", indentUnit);
    const rendered = blockLines ? blockLines.join(eol) : inline;
    return `${text.slice(0, range[0])}${rendered}${trailingEol}${text.slice(range[2])}`;
  }

  if (resolution.parent instanceof YAMLMap && resolution.parentPair) {
    const pair = resolution.parentPair;
    const key = pair.key as Node;
    const keyRange = rangeOf(key);
    const keyLineStart = lineStartIndex(text, keyRange[0]);
    const keyLineEnd = lineEndIndex(text, keyRange[1]);
    const keySource = text.slice(keyRange[0], keyRange[1]);
    const keyPrefix = text.slice(keyLineStart, keyRange[0]);
    if (/^[ \t]*(?:-[ \t]+)*\?[ \t]*$/.test(keyPrefix)) {
      const colon = findExplicitValueColon(text, key, node);
      const colonLineStart = lineStartIndex(text, colon);
      const beforeColon = text.slice(colonLineStart, colon);
      if (!isWhitespaceOnly(beforeColon)) {
        throw new BulkChangeError(
          "unsupported_yaml",
          "Cannot replace this explicit-key YAML collection in place.",
        );
      }
      const comment = extractYamlComment(text, colon + 1, lineEndIndex(text, colon));
      const spanStart = colonLineStart;
      const spanEnd = Math.max(range[2], lineEndIncludingNewline(text, colon));
      const span = text.slice(spanStart, spanEnd);
      const hadEol = span.endsWith("\n");
      const blockLines = renderYamlBlockValueLines(
        value,
        `${beforeColon}${indentUnit}`,
        indentUnit,
      );
      if (blockLines) {
        const colonLine = `${beforeColon}:${comment ? ` ${comment}` : ""}`;
        return `${text.slice(0, spanStart)}${colonLine}${eol}${blockLines.join(eol)}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
      }
      const nextLine = `${beforeColon}: ${inline}${comment ? ` ${comment}` : ""}`;
      return `${text.slice(0, spanStart)}${nextLine}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
    }
    const colon = findMappingColon(text, key);
    const comment = extractYamlComment(text, colon + 1, keyLineEnd);

    const spanStart = keyLineStart;
    const spanEnd = Math.max(range[2], lineEndIncludingNewline(text, keyRange[1]));
    const span = text.slice(spanStart, spanEnd);
    const hadEol = span.endsWith("\n");
    const keyColumn = keyPrefix.replace(/^\uFEFF/, "").length;
    const blockLines = renderYamlBlockValueLines(
      value,
      `${" ".repeat(keyColumn)}${indentUnit}`,
      indentUnit,
    );
    if (blockLines) {
      const keyLine = `${keyPrefix}${keySource}:${comment ? ` ${comment}` : ""}`;
      return `${text.slice(0, spanStart)}${keyLine}${eol}${blockLines.join(eol)}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
    }
    const nextLine = `${keyPrefix}${keySource}: ${inline}${comment ? ` ${comment}` : ""}`;
    return `${text.slice(0, spanStart)}${nextLine}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
  }

  if (resolution.parent instanceof YAMLSeq) {
    const itemLineStart = lineStartIndex(text, range[0]);
    const prefix = text.slice(itemLineStart, range[0]);
    const spanEnd = range[2];
    const span = text.slice(itemLineStart, spanEnd);
    const hadEol = span.endsWith("\n");
    if (
      isNonEmptyPlainObject(value) &&
      (prefix.match(/-/g)?.length ?? 0) === 1
    ) {
      const itemIndent = prefix.replace(/-[ \t]*$/, "");
      const lines = renderYamlSeqItemLines(value, itemIndent, indentUnit);
      const firstLine = lines[0].startsWith(prefix)
        ? lines[0]
        : `${prefix}${lines[0].trimStart()}`;
      const replacement = [firstLine, ...lines.slice(1)].join(eol);
      return `${text.slice(0, itemLineStart)}${replacement}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
    }
    const nextLine = `${prefix}${inline}`;
    return `${text.slice(0, itemLineStart)}${nextLine}${hadEol ? eol : ""}${text.slice(spanEnd)}`;
  }

  throw new BulkChangeError("unsupported_yaml", "Cannot replace this YAML collection in place.");
}

function detectFlowIndentUnit(text: string, node: YAMLMap | YAMLSeq): string {
  const range = rangeOf(node);
  const lineStart = lineStartIndex(text, range[0]);
  const lineIndent = text.slice(lineStart, range[0]).match(/^[ \t]*/)?.[0] ?? "";
  let entryIndent = "";
  if (node instanceof YAMLMap && node.items.length > 0) {
    const lastPair = node.items[node.items.length - 1] as Pair<unknown, unknown>;
    entryIndent = leadingIndentAt(text, rangeOf(lastPair.key as Node)[0]);
  } else if (node instanceof YAMLSeq && node.items.length > 0) {
    entryIndent = leadingIndentAt(text, rangeOf(node.items[node.items.length - 1] as Node)[0]);
  }
  const delta = entryIndent.length - lineIndent.length;
  return /^ +$/.test(entryIndent) && delta > 0 && delta <= 8
    ? " ".repeat(delta)
    : "  ";
}

function lastColonOutsideQuotes(value: string): number {
  let quote: "\"" | "'" | null = null;
  let escaped = false;
  let colon = -1;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote === "\"") {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (char === "'") {
        if (value[index + 1] === "'") {
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
    } else if (char === ":") {
      colon = index;
    }
  }
  return colon;
}

function lineStructuralColumn(prefix: string): number {
  const source = prefix.startsWith("\uFEFF") ? prefix.slice(1) : prefix;
  if (isWhitespaceOnly(source)) {
    return source.length;
  }
  const lastFlowOpen = Math.max(source.lastIndexOf("{"), source.lastIndexOf("["));
  if (lastFlowOpen !== -1) {
    const tail = source.slice(lastFlowOpen + 1);
    const tailColon = lastColonOutsideQuotes(tail);
    if (tailColon !== -1) {
      const before = tail.slice(0, tailColon);
      const head = before.match(/^[ \t]*(?:-[ \t]+)*/)?.[0] ?? "";
      return lastFlowOpen + 1 + head.length;
    }
  }
  const colon = lastColonOutsideQuotes(source);
  if (colon !== -1) {
    const before = source.slice(0, colon);
    const head = before.match(/^[ \t]*(?:-[ \t]+)*/)?.[0] ?? "";
    return head.length;
  }
  const lastDash = source.lastIndexOf("-");
  if (lastDash !== -1 && /-[ \t]*$/.test(source)) {
    return lastDash;
  }
  return source.match(/^[ \t]*/)?.[0]?.length ?? 0;
}

function flowEntryIndent(text: string, node: YAMLMap | YAMLSeq): string {
  const range = rangeOf(node);
  let lastOffset: number | null = null;
  if (node instanceof YAMLMap && node.items.length > 0) {
    const lastPair = node.items[node.items.length - 1] as Pair<unknown, unknown>;
    lastOffset = rangeOf(lastPair.key as Node)[0];
  } else if (node instanceof YAMLSeq && node.items.length > 0) {
    lastOffset = rangeOf(node.items[node.items.length - 1] as Node)[0];
  }
  if (lastOffset !== null) {
    const lastLineStart = lineStartIndex(text, lastOffset);
    const lastPrefix = text.slice(lastLineStart, lastOffset);
    if (/^[ \t]+$/.test(lastPrefix)) {
      return lastPrefix;
    }
  }
  const lineStart = lineStartIndex(text, range[0]);
  const prefix = text.slice(lineStart, range[0]);
  const base = " ".repeat(lineStructuralColumn(prefix));
  return `${base}${detectFlowIndentUnit(text, node)}`;
}

function flowValueBaseIndent(
  text: string,
  offset: number,
  flowContainer: YAMLMap | YAMLSeq | null,
): string {
  const lineStart = lineStartIndex(text, offset);
  const prefix = text.slice(lineStart, offset);
  if (isWhitespaceOnly(prefix)) {
    return prefix;
  }
  if (flowContainer) {
    return flowEntryIndent(text, flowContainer);
  }
  return " ".repeat(lineStructuralColumn(prefix));
}

function stringifyJsonFlowValue(
  value: unknown,
  indent: string,
  indentUnit: string,
  eol: string,
): string {
  if (isNonEmptyPlainObject(value)) {
    const childIndent = `${indent}${indentUnit}`;
    const entries = orderedJsonPropertyNames(value).map(
      (key) =>
        `${childIndent}${JSON.stringify(key)}: ${stringifyJsonFlowValue(value[key], childIndent, indentUnit, eol)}`,
    );
    return `{${eol}${entries.join(`,${eol}`)}${eol}${indent}}`;
  }
  if (Array.isArray(value) && value.length > 0) {
    const childIndent = `${indent}${indentUnit}`;
    const items = value.map(
      (item) => `${childIndent}${stringifyJsonFlowValue(item, childIndent, indentUnit, eol)}`,
    );
    return `[${eol}${items.join(`,${eol}`)}${eol}${indent}]`;
  }
  return stringifyJsonCompact(value);
}

function flowMapAdd(text: string, map: YAMLMap, key: string, value: unknown): string {
  const range = rangeOf(map);
  const keyText = JSON.stringify(key);
  const closeIndex = range[1] - 1;
  const containerText = text.slice(range[0], range[1]);
  const multiline = containerText.includes("\n");
  const eol = detectEol(text);
  const renderEntry = (indent: string): string =>
    `${indent}${keyText}: ${stringifyJsonFlowValue(value, indent, detectFlowIndentUnit(text, map), eol)}`;

  if (map.items.length === 0) {
    if (multiline) {
      const closeLineStart = lineStartIndex(text, closeIndex);
      const entryIndent = flowEntryIndent(text, map);
      return `${text.slice(0, closeLineStart)}${renderEntry(entryIndent)}${eol}${text.slice(closeLineStart)}`;
    }
    const valueText = stringifyJsonCompact(value);
    return `${text.slice(0, closeIndex)}${keyText}: ${valueText}${text.slice(closeIndex)}`;
  }

  const lastPair = map.items[map.items.length - 1] as Pair<unknown, unknown>;
  const lastValue = (lastPair.value as Node | null) ?? (lastPair.key as Node);
  const lastEnd = rangeOf(lastValue)[1];
  let scan = lastEnd;
  while (scan < closeIndex && /[ \t\r\n]/.test(text[scan])) {
    scan += 1;
  }
  if (text[scan] === ",") {
    if (multiline) {
      const lineEnd = lineEndIncludingNewline(text, scan + 1);
      if (lineEnd <= closeIndex) {
        const entryIndent = flowEntryIndent(text, map);
        return `${text.slice(0, lineEnd)}${renderEntry(entryIndent)}${eol}${text.slice(lineEnd)}`;
      }
    }
    const valueText = stringifyJsonCompact(value);
    return `${text.slice(0, scan + 1)} ${keyText}: ${valueText}${text.slice(scan + 1)}`;
  }

  const lineEnd = lineEndIncludingNewline(text, lastEnd);
  if (multiline && text.slice(lastEnd, lineEnd).includes("\n") && lineEnd <= closeIndex) {
    const entryIndent = flowEntryIndent(text, map);
    const comma = text[lastEnd] === "#" ? ", " : ",";
    return `${text.slice(0, lastEnd)}${comma}${text.slice(lastEnd, lineEnd)}${renderEntry(entryIndent)}${eol}${text.slice(lineEnd)}`;
  }

  const valueText = stringifyJsonCompact(value);
  const separator = text.slice(0, lastEnd).endsWith(":") ? " , " : ", ";
  return `${text.slice(0, lastEnd)}${separator}${keyText}: ${valueText}${text.slice(lastEnd)}`;
}

function flowSeqAdd(text: string, seq: YAMLSeq, index: number, value: unknown): string {
  const range = rangeOf(seq);
  const closeIndex = range[1] - 1;
  const children = seq.items as Node[];
  const containerText = text.slice(range[0], range[1]);
  const multiline = containerText.includes("\n");
  const eol = detectEol(text);
  if (children.length === 0) {
    if (multiline) {
      const closeLineStart = lineStartIndex(text, closeIndex);
      const entryIndent = flowEntryIndent(text, seq);
      const valueText = stringifyJsonFlowValue(value, entryIndent, detectFlowIndentUnit(text, seq), eol);
      return `${text.slice(0, closeLineStart)}${entryIndent}${valueText}${eol}${text.slice(closeLineStart)}`;
    }
    const valueText = stringifyJsonCompact(value);
    return `${text.slice(0, closeIndex)}${valueText}${text.slice(closeIndex)}`;
  }
  if (index === children.length) {
    const lastEnd = rangeOf(children[children.length - 1])[1];
    let scan = lastEnd;
    while (scan < closeIndex && /[ \t\r\n]/.test(text[scan])) {
      scan += 1;
    }
    if (text[scan] === ",") {
      if (multiline) {
        const lineEnd = lineEndIncludingNewline(text, scan + 1);
        if (lineEnd <= closeIndex) {
          const entryIndent = flowEntryIndent(text, seq);
          const valueText = stringifyJsonFlowValue(value, entryIndent, detectFlowIndentUnit(text, seq), eol);
          return `${text.slice(0, lineEnd)}${entryIndent}${valueText}${eol}${text.slice(lineEnd)}`;
        }
      }
      const valueText = stringifyJsonCompact(value);
      return `${text.slice(0, scan + 1)} ${valueText}${text.slice(scan + 1)}`;
    }
    const lineEnd = lineEndIncludingNewline(text, lastEnd);
    if (multiline && text.slice(lastEnd, lineEnd).includes("\n") && lineEnd <= closeIndex) {
      const entryIndent = flowEntryIndent(text, seq);
      const valueText = stringifyJsonFlowValue(value, entryIndent, detectFlowIndentUnit(text, seq), eol);
      const comma = text[lastEnd] === "#" ? ", " : ",";
      return `${text.slice(0, lastEnd)}${comma}${text.slice(lastEnd, lineEnd)}${entryIndent}${valueText}${eol}${text.slice(lineEnd)}`;
    }
    const valueText = stringifyJsonCompact(value);
    const separator = text.slice(0, lastEnd).endsWith(":") ? " , " : ", ";
    return `${text.slice(0, lastEnd)}${separator}${valueText}${text.slice(lastEnd)}`;
  }
  const target = children[index];
  const targetRange = rangeOf(target);
  if (multiline && isOnOwnLine(text, targetRange[0])) {
    const lineStart = lineStartIndex(text, targetRange[0]);
    const indent = text.slice(lineStart, targetRange[0]);
    const indentUnit = detectFlowIndentUnit(text, seq);
    const valueText = stringifyJsonFlowValue(value, indent, indentUnit, eol);
    return `${text.slice(0, lineStart)}${indent}${valueText},${eol}${text.slice(lineStart)}`;
  }
  assertEditableNode(target);
  const valueText = stringifyJsonCompact(value);
  return `${text.slice(0, targetRange[0])}${valueText}, ${text.slice(targetRange[0])}`;
}

function flowMapRemove(text: string, map: YAMLMap, index: number): string {
  const range = rangeOf(map);
  if (map.items.length === 1) {
    return `${text.slice(0, range[0])}{}${text.slice(range[1])}`;
  }
  const pairs = map.items as Pair<unknown, unknown>[];
  const current = pairs[index];
  const currentKeyRange = rangeOf(current.key as Node);
  if (index < pairs.length - 1) {
    const next = pairs[index + 1];
    assertEditableNode(next.key as Node);
    const nextKeyRange = rangeOf(next.key as Node);
    assertNoYamlCommentInSpan(text, currentKeyRange[0], nextKeyRange[0], "remove this mapping entry");
    return `${text.slice(0, currentKeyRange[0])}${text.slice(nextKeyRange[0])}`;
  }
  const previous = pairs[index - 1];
  const previousValue = previous.value as Node | null;
  const previousEnd = previousValue ? rangeOf(previousValue)[1] : rangeOf(previous.key as Node)[1];
  const currentValue = current.value as Node | null;
  const currentEnd = currentValue ? rangeOf(currentValue)[1] : currentKeyRange[1];
  assertNoYamlCommentInSpan(text, previousEnd, currentEnd, "remove this mapping entry");
  return `${text.slice(0, previousEnd)}${text.slice(currentEnd)}`;
}

function flowSeqRemove(text: string, seq: YAMLSeq, index: number): string {
  const range = rangeOf(seq);
  if (seq.items.length === 1) {
    return `${text.slice(0, range[0])}[]${text.slice(range[1])}`;
  }
  const items = seq.items as Node[];
  const current = items[index];
  const currentRange = rangeOf(current);
  if (index < items.length - 1) {
    const next = items[index + 1];
    assertEditableNode(next);
    const nextRange = rangeOf(next);
    assertNoYamlCommentInSpan(text, currentRange[0], nextRange[0], "remove this sequence item");
    return `${text.slice(0, currentRange[0])}${text.slice(nextRange[0])}`;
  }
  const previousRange = rangeOf(items[index - 1]);
  assertNoYamlCommentInSpan(text, previousRange[1], currentRange[1], "remove this sequence item");
  return `${text.slice(0, previousRange[1])}${text.slice(currentRange[1])}`;
}

function addYamlMapMember(
  text: string,
  map: YAMLMap,
  key: string,
  value: unknown,
  eolFallback: string | null | undefined,
  indentUnit: string,
): string {
  if (map.flow === true) {
    return flowMapAdd(text, map, key, value);
  }
  const indent = mapIndent(text, map);
  const eol = resolveEol(text, eolFallback);
  const lines = renderYamlMapEntryLines(key, value, indent, indent, indentUnit);
  return insertYamlBlockLine(text, mapEntryEnd(text, map), lines.join(eol), eolFallback);
}

function insertYamlBlockLine(
  text: string,
  offset: number,
  line: string,
  eolFallback?: string | null,
): string {
  const eol = resolveEol(text, eolFallback);
  if (offset >= text.length) {
    if (text.length === 0) {
      return `${line}${eol}`;
    }
    return text.endsWith("\n") ? `${text}${line}${eol}` : `${text}${eol}${line}`;
  }
  const before = text.slice(0, offset);
  const after = text.slice(offset);
  if (before.length === 0 || before.endsWith("\n")) {
    return `${before}${line}${eol}${after}`;
  }
  const newline = text.indexOf("\n", offset);
  if (newline === -1) {
    return `${text}${eol}${line}`;
  }
  return `${text.slice(0, newline + 1)}${line}${eol}${text.slice(newline + 1)}`;
}

function spliceRemovalSpan(text: string, start: number, end: number): string {
  let adjustedStart = start;
  const clampedEnd = Math.min(end, text.length);
  if (adjustedStart === 0 && text.startsWith("\uFEFF")) {
    adjustedStart = 1;
  }
  const removed = text.slice(adjustedStart, clampedEnd);
  if (clampedEnd >= text.length && !removed.endsWith("\n") && adjustedStart > 0) {
    if (text.slice(adjustedStart - 2, adjustedStart) === "\r\n") {
      adjustedStart -= 2;
    } else if (text[adjustedStart - 1] === "\n") {
      adjustedStart -= 1;
    }
  }
  return `${text.slice(0, adjustedStart)}${text.slice(clampedEnd)}`;
}

function standaloneDashLineStart(
  text: string,
  seq: YAMLSeq,
  index: number,
  item: Node,
): number | null {
  const itemRange = rangeOf(item);
  const itemLineStart = lineStartIndex(text, itemRange[0]);
  const itemLinePrefix = text.slice(itemLineStart, itemRange[0]);
  if (!isWhitespaceOnly(itemLinePrefix)) {
    return null;
  }
  if (index === 0) {
    const seqDashOffset = rangeOf(seq)[0];
    const firstLineStart = lineStartIndex(text, seqDashOffset);
    const dashSegment = stripTrailingCarriageReturn(
      text.slice(seqDashOffset, lineEndIndex(text, firstLineStart)),
    );
    if (/^-[ \t]*(?:#.*)?$/.test(dashSegment)) {
      return firstLineStart;
    }
  }
  let cursor = itemLineStart;
  while (cursor > 0) {
    const previousStart = lineStartIndex(text, cursor - 1);
    const previousLine = stripTrailingCarriageReturn(
      text.slice(previousStart, lineEndIndex(text, previousStart)),
    );
    if (/^[ \t]*(?:-[ \t]+)*-[ \t]*(?:#.*)?$/.test(previousLine)) {
      return previousStart;
    }
    if (previousLine.trim() !== "" && !/^[ \t]*#/.test(previousLine)) {
      break;
    }
    if (previousStart === 0) {
      break;
    }
    cursor = previousStart;
  }
  return null;
}

function addYamlSeqItem(
  text: string,
  seq: YAMLSeq,
  index: number,
  value: unknown,
  eolFallback: string | null | undefined,
  indentUnit: string,
): string {
  if (seq.flow === true) {
    return flowSeqAdd(text, seq, index, value);
  }
  const eol = resolveEol(text, eolFallback);
  const inline = renderYamlInline(value);
  const prefix = sequenceItemPrefix(text, seq);
  const itemIndent = prefix.replace(/-[ \t]*$/, "");
  const blockLines = isBlockYamlValue(value)
    ? renderYamlSeqItemLines(value, itemIndent, indentUnit)
    : null;
  const itemText = blockLines ? blockLines.join(eol) : `${prefix}${inline}`;
  const items = seq.items as Node[];
  if (index === items.length) {
    const last = items[items.length - 1];
    const end = rangeOf(last)[2];
    return insertYamlBlockLine(text, end, itemText, eolFallback);
  }
  const targetRange = rangeOf(items[index]);
  const targetContentLineStart = lineStartIndex(text, targetRange[0]);
  const targetLinePrefix = text.slice(targetContentLineStart, targetRange[0]);
  const nestedOuterPrefix = index === 0 && (targetLinePrefix.match(/-/g)?.length ?? 0) > 1;
  if (nestedOuterPrefix) {
    const targetNode = items[index];
    assertEditableNode(targetNode);
    if (
      targetNode instanceof Scalar &&
      targetNode.value === null &&
      targetRange[0] === targetRange[1]
    ) {
      throw new JsonPatchUnsupportedError(
        "Cannot insert before an empty nested YAML sequence item.",
      );
    }
    if (targetContentLineStart === 0 && text.startsWith("\uFEFF")) {
      const outerDashLine = text.slice(0, rangeOf(seq)[0]).trimEnd();
      const contentEnd = Math.max(targetRange[1], targetRange[2]);
      const originalContent = text.slice(targetRange[0], contentEnd);
      return `${outerDashLine}${eol}${itemText}${eol}${prefix}${originalContent}${text.slice(contentEnd)}`;
    }
    if (blockLines) {
      const firstLine = blockLines[0].startsWith(prefix)
        ? blockLines[0].slice(prefix.length)
        : blockLines[0].trimStart();
      const lines = [firstLine, ...blockLines.slice(1)];
      return `${text.slice(0, targetRange[0])}${lines.join(eol)}${eol}${prefix}${text.slice(targetRange[0])}`;
    }
    return `${text.slice(0, targetRange[0])}${inline}${eol}${prefix}${text.slice(targetRange[0])}`;
  }
  const targetDashLineStart = standaloneDashLineStart(text, seq, index, items[index]);
  if (targetDashLineStart !== null && index === 0) {
    const seqDashOffset = rangeOf(seq)[0];
    const seqLineStart = lineStartIndex(text, seqDashOffset);
    const beforeSeqDash = text.slice(seqLineStart, seqDashOffset);
    if (beforeSeqDash.includes("-")) {
      const contentEnd = Math.max(targetRange[1], targetRange[2]);
      const sharedLineEnd = lineEndIncludingNewline(text, targetDashLineStart);
      const sharedLineHasNewline = text
        .slice(targetDashLineStart, sharedLineEnd)
        .endsWith("\n");
      const sharedLine = stripTrailingCarriageReturn(
        text.slice(targetDashLineStart, lineEndIndex(text, targetDashLineStart)),
      );
      const relativeDash = seqDashOffset - targetDashLineStart;
      const remainder = sharedLine.slice(relativeDash + 1);
      const outerPrefix = text.slice(targetDashLineStart, seqDashOffset);
      const innerPrefix = sequenceItemPrefix(text, seq);
      const middle = text.slice(sharedLineEnd, targetContentLineStart);
      const originalContent = text.slice(targetRange[0], contentEnd);
      if (targetDashLineStart === 0 && text.startsWith("\uFEFF")) {
        const outerDashLine = `${outerPrefix.trimEnd()}${remainder}`;
        const inserted = blockLines ? blockLines.join(eol) : `${innerPrefix}${inline}`;
        return `${text.slice(0, targetDashLineStart)}${outerDashLine}${eol}${inserted}${eol}${middle}${innerPrefix}${originalContent}${text.slice(contentEnd)}`;
      }
      if (blockLines) {
        const firstLine = blockLines[0].startsWith(innerPrefix)
          ? blockLines[0].slice(innerPrefix.length)
          : blockLines[0].trimStart();
        const continuation = blockLines.slice(1);
        const newSharedLine = `${outerPrefix}- ${firstLine}${remainder}${sharedLineHasNewline || continuation.length > 0 ? eol : ""}`;
        const continuationText =
          continuation.length > 0 ? `${continuation.join(eol)}${eol}` : "";
        return `${text.slice(0, targetDashLineStart)}${newSharedLine}${continuationText}${middle}${innerPrefix}${originalContent}${text.slice(contentEnd)}`;
      }
      const newSharedLine = `${outerPrefix}- ${inline}${remainder}${sharedLineHasNewline ? eol : ""}`;
      return `${text.slice(0, targetDashLineStart)}${newSharedLine}${middle}${innerPrefix}${originalContent}${text.slice(contentEnd)}`;
    }
  }
  let targetLineStart = targetDashLineStart ?? targetContentLineStart;
  if (targetLineStart === 0 && text.startsWith("\uFEFF")) {
    targetLineStart = 1;
  }
  return `${text.slice(0, targetLineStart)}${itemText}${eol}${text.slice(targetLineStart)}`;
}

function replaceYamlRootValue(
  text: string,
  resolution: YamlResolution,
  value: unknown,
  eolFallback?: string | null,
): string {
  return replaceYamlNodeValue(text, resolution, value, eolFallback);
}

function addYamlValue(
  text: string,
  root: Node,
  segments: string[],
  value: unknown,
  eolFallback?: string | null,
): string {
  if (segments.length === 0) {
    return replaceYamlRootValue(text, resolveYamlPath(root, []), value, eolFallback);
  }
  const parentSegments = segments.slice(0, -1);
  const last = segments[segments.length - 1];
  const parentResolution = resolveYamlPath(root, parentSegments);
  const parent = parentResolution.node;

  if (parent instanceof YAMLMap) {
    const pair = findYamlPair(parent, last);
    if (pair) {
      const targetResolution: YamlResolution = {
        root,
        node: pair.value
          ? (pair.value as Node)
          : emptyNullScalarAt(rangeOf(pair.key as Node)[1]),
        parent,
        parentPair: pair,
        parentSeq: null,
        parentIndex: null,
        parentKey: last,
        segments,
      };
      return replaceYamlNodeValue(text, targetResolution, value, eolFallback);
    }
    return addYamlMapMember(
      text,
      parent,
      last,
      value,
      eolFallback,
      detectYamlIndentUnit(text, root),
    );
  }
  if (parent instanceof YAMLSeq) {
    const index = parseArrayIndex(last, parent.items.length, true);
    return addYamlSeqItem(
      text,
      parent,
      index,
      value,
      eolFallback,
      detectYamlIndentUnit(text, root),
    );
  }
  throw new JsonPatchUnsupportedError(
    `Cannot add ${formatJsonPointer(segments)} because its parent is not an object or array.`,
  );
}

function replacementSpanForComments(text: string, resolution: YamlResolution): [number, number] {
  const node = resolution.node;
  const range = rangeOf(node);
  if (!isBlockCollection(node)) {
    return [range[0], range[1]];
  }
  if (!resolution.parent) {
    return [range[0], range[2]];
  }
  if (resolution.parent instanceof YAMLMap && resolution.parentPair) {
    const key = resolution.parentPair.key as Node;
    const keyRange = rangeOf(key);
    const keyPrefix = text.slice(lineStartIndex(text, keyRange[0]), keyRange[0]);
    if (/^[ \t]*(?:-[ \t]+)*\?[ \t]*$/.test(keyPrefix)) {
      const colon = findExplicitValueColon(text, key, node);
      const colonLineEnd = lineEndIncludingNewline(text, colon);
      return [colonLineEnd, Math.max(range[2], colonLineEnd)];
    }
    return [
      lineEndIncludingNewline(text, keyRange[1]),
      Math.max(range[2], lineEndIncludingNewline(text, keyRange[1])),
    ];
  }
  if (resolution.parent instanceof YAMLSeq) {
    return [lineStartIndex(text, range[0]), range[2]];
  }
  return [range[0], range[2]];
}

function removalSpanForComments(text: string, resolution: YamlResolution): [number, number] {
  const range = rangeOf(resolution.node);
  if (resolution.parent instanceof YAMLMap && resolution.parentPair) {
    const key = resolution.parentPair.key as Node;
    const keyRange = rangeOf(key);
    return [
      lineStartIndex(text, keyRange[0]),
      Math.max(pairEntryEnd(text, resolution.parentPair), range[1], range[2]),
    ];
  }
  if (resolution.parent instanceof YAMLSeq) {
    const parent = resolution.parent as YAMLSeq;
    const index = resolution.parentIndex ?? 0;
    const dashLineStart =
      standaloneDashLineStart(text, parent, index, resolution.node) ??
      lineStartIndex(text, range[0]);
    return [
      dashLineStart,
      Math.max(range[1], range[2], lineEndIncludingNewline(text, range[0])),
    ];
  }
  return [range[0], Math.max(range[1], range[2])];
}

function removeYamlMapEntry(
  text: string,
  resolution: YamlResolution,
  eolFallback?: string | null,
): string {
  const parent = resolution.parent as YAMLMap;
  const pair = resolution.parentPair as Pair<unknown, unknown>;
  const index = parent.items.indexOf(pair);

  if (parent.items.length === 1) {
    const mapResolution = resolveYamlPath(resolution.root, resolution.segments.slice(0, -1));
    const [spanStart, spanEnd] = replacementSpanForComments(text, mapResolution);
    assertNoYamlCommentInSpan(text, spanStart, spanEnd, "remove the last mapping entry");
    return replaceYamlNodeValue(text, mapResolution, {}, eolFallback);
  }
  if (parent.flow === true) {
    return flowMapRemove(text, parent, index);
  }

  const key = pair.key as Node;
  const keyRange = rangeOf(key);
  const keyPrefix = keyOnLinePrefix(text, key);
  if (index === 0 && keyPrefix.includes("-")) {
    const nextKey = parent.items[index + 1].key as Node;
    assertEditableNode(nextKey);
    const nextRange = rangeOf(nextKey);
    const explicitDashMatch = keyPrefix.match(/^([ \t]*(?:-[ \t]+)*)\?[ \t]*$/);
    if (explicitDashMatch) {
      const keyLineStart = lineStartIndex(text, keyRange[0]);
      const nextLineStart = lineStartIndex(text, nextRange[0]);
      const nextLinePrefix = text.slice(nextLineStart, nextRange[0]);
      const entryEnd = pairEntryEnd(text, pair);
      assertNoYamlCommentInSpan(text, entryEnd, nextLineStart, "remove this explicit-key mapping entry");
      const between = text.slice(entryEnd, nextLineStart);
      const dashPrefix = explicitDashMatch[1];
      if (isWhitespaceOnly(nextLinePrefix)) {
        return `${text.slice(0, keyLineStart)}${between}${dashPrefix}${text.slice(nextRange[0])}`;
      }
      if (/^[ \t]*\?[ \t]*$/.test(nextLinePrefix)) {
        return `${text.slice(0, keyLineStart)}${between}${dashPrefix}${nextLinePrefix.replace(
          /^[ \t]*/,
          "",
        )}${text.slice(nextRange[0])}`;
      }
      throw new BulkChangeError(
        "unsupported_yaml",
        "Cannot remove this explicit-key YAML entry without disturbing the next key.",
      );
    }
    assertNoYamlCommentInSpan(text, keyRange[0], nextRange[0], "remove this mapping entry");
    const nextLineStart = lineStartIndex(text, nextRange[0]);
    const nextLinePrefix = text.slice(nextLineStart, nextRange[0]);
    const nextExplicitMatch = nextLinePrefix.match(/^[ \t]*(\?[ \t]*)$/);
    if (nextExplicitMatch) {
      return `${text.slice(0, keyRange[0])}${nextExplicitMatch[1]}${text.slice(nextRange[0])}`;
    }
    return `${text.slice(0, keyRange[0])}${text.slice(nextRange[0])}`;
  }

  const start = lineStartIndex(text, keyRange[0]);
  const end = pairEntryEnd(text, pair);
  return spliceRemovalSpan(text, start, end);
}

function removeYamlSeqItem(
  text: string,
  resolution: YamlResolution,
  eolFallback?: string | null,
): string {
  const parent = resolution.parent as YAMLSeq;
  const index = resolution.parentIndex;
  if (index === null) {
    throw new JsonPatchConflictError("Cannot determine the sequence item to remove.");
  }
  if (parent.items.length === 1) {
    const seqResolution = resolveYamlPath(resolution.root, resolution.segments.slice(0, -1));
    const [spanStart, spanEnd] = replacementSpanForComments(text, seqResolution);
    assertNoYamlCommentInSpan(text, spanStart, spanEnd, "remove the last sequence item");
    return replaceYamlNodeValue(text, seqResolution, [], eolFallback);
  }
  if (parent.flow === true) {
    return flowSeqRemove(text, parent, index);
  }
  const itemRange = rangeOf(resolution.node);
  const itemLineStart = lineStartIndex(text, itemRange[0]);
  const itemLinePrefix = text.slice(itemLineStart, itemRange[0]);
  if (index === 0 && (itemLinePrefix.match(/-/g)?.length ?? 0) > 1) {
    const next = parent.items[1] as Node;
    assertEditableNode(next);
    const nextRange = rangeOf(next);
    assertNoYamlCommentInSpan(text, itemRange[0], nextRange[0], "remove this sequence item");
    const itemContentEnd = Math.max(itemRange[1], itemRange[2]);
    const nextLineStart = lineStartIndex(text, nextRange[0]);
    if (
      resolution.node instanceof Scalar &&
      resolution.node.value === null &&
      itemRange[0] === itemRange[1]
    ) {
      const seqDashOffset = rangeOf(parent)[0];
      const seqLineStart = lineStartIndex(text, seqDashOffset);
      const beforeSeqDash = text.slice(seqLineStart, seqDashOffset);
      const sharedLineEnd = lineEndIncludingNewline(text, seqLineStart);
      assertNoYamlCommentInSpan(text, seqLineStart, nextLineStart, "remove this sequence item");
      if (nextLineStart > sharedLineEnd) {
        throw new JsonPatchUnsupportedError(
          "Cannot remove this YAML sequence item without dropping lines before the next item.",
        );
      }
      if (!text.slice(nextLineStart, nextRange[0]).includes("-")) {
        throw new JsonPatchUnsupportedError(
          "Cannot remove this YAML sequence item without dropping the next item's dash line.",
        );
      }
      if (seqLineStart === 0 && text.startsWith("\uFEFF")) {
        const eol = resolveEol(text, eolFallback);
        const outerDashLine = text.slice(0, seqDashOffset).trimEnd();
        return `${outerDashLine}${eol}${text.slice(nextLineStart)}`;
      }
      return `${text.slice(0, seqLineStart)}${beforeSeqDash}- ${text.slice(nextRange[0])}`;
    }
    if (nextLineStart > itemContentEnd) {
      throw new JsonPatchUnsupportedError(
        "Cannot remove this YAML sequence item without dropping lines before the next item.",
      );
    }
    if (itemLineStart === 0 && text.startsWith("\uFEFF")) {
      const eol = resolveEol(text, eolFallback);
      const outerDashLine = text.slice(0, rangeOf(parent)[0]).trimEnd();
      return `${outerDashLine}${eol}${text.slice(nextLineStart)}`;
    }
    return `${text.slice(0, itemRange[0])}${text.slice(nextRange[0])}`;
  }
  const dashLineStart =
    standaloneDashLineStart(text, parent, index, resolution.node) ?? itemLineStart;
  if (dashLineStart !== null && index === 0 && isWhitespaceOnly(itemLinePrefix)) {
    const seqDashOffset = rangeOf(parent)[0];
    const seqLineStart = lineStartIndex(text, seqDashOffset);
    const beforeSeqDash = text.slice(seqLineStart, seqDashOffset);
    if (beforeSeqDash.includes("-")) {
      const sharedLineEnd = lineEndIncludingNewline(text, dashLineStart);
      if (spanContainsYamlComment(text, dashLineStart, sharedLineEnd)) {
        throw new JsonPatchUnsupportedError(
          "Cannot remove this YAML sequence item because its dash line contains a comment.",
        );
      }
      assertNoYamlCommentInSpan(
        text,
        sharedLineEnd,
        itemLineStart,
        "remove this sequence item",
      );
      if (itemLineStart > sharedLineEnd) {
        throw new JsonPatchUnsupportedError(
          "Cannot remove this YAML sequence item without dropping lines between its dash and value.",
        );
      }
      const next = parent.items[1] as Node;
      assertEditableNode(next);
      const nextRange = rangeOf(next);
      assertNoYamlCommentInSpan(text, itemRange[0], nextRange[0], "remove this sequence item");
      const itemContentEnd = Math.max(itemRange[1], itemRange[2]);
      const nextLineStart = lineStartIndex(text, nextRange[0]);
      if (nextLineStart > itemContentEnd) {
        throw new JsonPatchUnsupportedError(
          "Cannot remove this YAML sequence item without dropping lines before the next item.",
        );
      }
      const outerPrefix = text.slice(seqLineStart, seqDashOffset);
      if (dashLineStart === 0 && text.startsWith("\uFEFF")) {
        const eol = resolveEol(text, eolFallback);
        const outerDashLine = outerPrefix.trimEnd();
        return `${text.slice(0, seqLineStart)}${outerDashLine}${eol}${text.slice(nextLineStart)}`;
      }
      return `${text.slice(0, seqLineStart)}${outerPrefix}- ${text.slice(nextRange[0])}`;
    }
  }
  if (dashLineStart < itemLineStart) {
    const dashLineEnd = lineEndIncludingNewline(text, dashLineStart);
    assertNoYamlCommentInSpan(text, dashLineEnd, itemLineStart, "remove this sequence item");
    const middle = text.slice(dashLineEnd, itemLineStart);
    if (middle.trim() !== "") {
      throw new JsonPatchUnsupportedError(
        "Cannot remove this YAML sequence item without dropping lines between its dash and value.",
      );
    }
    if (middle.length > 0) {
      const contentEnd = Math.max(itemRange[1], itemRange[2]);
      let prefix = `${text.slice(0, dashLineStart)}${dashLineStart === 0 && text.startsWith("\uFEFF") ? "\uFEFF" : ""}${middle}`;
      if (contentEnd >= text.length && !text.slice(itemLineStart, contentEnd).endsWith("\n")) {
        if (prefix.endsWith("\r\n")) {
          prefix = prefix.slice(0, -2);
        } else if (prefix.endsWith("\n")) {
          prefix = prefix.slice(0, -1);
        }
        return prefix;
      }
      return `${prefix}${text.slice(contentEnd)}`;
    }
  }
  if (
    resolution.node instanceof Scalar &&
    resolution.node.value === null &&
    itemRange[0] === itemRange[1]
  ) {
    const end = lineEndIncludingNewline(text, dashLineStart);
    return spliceRemovalSpan(text, dashLineStart, end);
  }
  const start = dashLineStart;
  let end = itemRange[2];
  if (end < itemRange[1]) {
    end = itemRange[1];
  }
  return spliceRemovalSpan(text, start, end);
}

function removeYamlValue(
  text: string,
  resolution: YamlResolution,
  eolFallback?: string | null,
): string {
  if (!resolution.parent) {
    throw new JsonPatchUnsupportedError("Cannot remove the document root.");
  }
  assertSubtreeEditable(resolution.node);
  if (resolution.parent instanceof YAMLMap) {
    return removeYamlMapEntry(text, resolution, eolFallback);
  }
  if (resolution.parent instanceof YAMLSeq) {
    return removeYamlSeqItem(text, resolution, eolFallback);
  }
  throw new JsonPatchUnsupportedError("Cannot remove a value from this YAML container.");
}

function isProperPrefix(prefix: string[], path: string[]): boolean {
  return prefix.length < path.length && prefix.every((segment, index) => segment === path[index]);
}

function resolveYamlAliasNode(node: Node, doc: Document.Parsed, seen: Set<Node>): Node {
  let current = node;
  while (current instanceof Alias) {
    if (seen.has(current)) {
      throw new JsonPatchUnsupportedError("YAML alias cycle cannot be resolved.");
    }
    seen.add(current);
    const resolved = current.resolve(doc);
    if (!resolved) {
      throw new JsonPatchUnsupportedError("YAML alias could not be resolved.");
    }
    current = resolved;
  }
  return current;
}

function resolveYamlPathForRead(root: Node, segments: string[], doc: Document.Parsed): Node {
  let current = root;
  const aliasSeen = new Set<Node>();
  for (let index = 0; index < segments.length; index += 1) {
    current = resolveYamlAliasNode(current, doc, aliasSeen);
    const segment = segments[index];
    if (current instanceof YAMLMap) {
      const pair = current.items.find(
        (item) => item.key instanceof Scalar && String(item.key.value) === segment,
      ) as Pair<unknown, unknown> | undefined;
      if (!pair) {
        throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
      }
      current = pair.value
        ? (pair.value as Node)
        : emptyNullScalarAt(rangeOf(pair.key as Node)[1]);
      continue;
    }
    if (current instanceof YAMLSeq) {
      const arrayIndex = parseArrayIndex(segment, current.items.length, false);
      const item = current.items[arrayIndex] as Node | undefined;
      if (!item) {
        throw new JsonPatchConflictError(`Path ${formatJsonPointer(segments)} does not exist.`);
      }
      current = item;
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

function yamlNodeMatchesExpected(
  text: string,
  node: Node,
  expected: unknown,
  doc: Document.Parsed,
  seen: Set<Node> = new Set(),
): boolean {
  if (node instanceof Alias) {
    if (seen.has(node)) {
      return false;
    }
    const resolved = node.resolve(doc);
    if (!resolved || seen.has(resolved)) {
      return false;
    }
    seen.add(node);
    seen.add(resolved);
    const matches = yamlNodeMatchesExpected(text, resolved, expected, doc, seen);
    seen.delete(node);
    seen.delete(resolved);
    return matches;
  }
  if (node instanceof YAMLSeq) {
    if (!Array.isArray(expected)) {
      return false;
    }
    const items = node.items as Node[];
    return (
      items.length === expected.length &&
      items.every((item, index) => yamlNodeMatchesExpected(text, item, expected[index], doc, seen))
    );
  }
  if (node instanceof YAMLMap) {
    if (!isPlainObject(expected)) {
      return false;
    }
    const items = node.items as Pair<unknown, unknown>[];
    const expectedKeys = Object.keys(expected);
    if (items.length !== expectedKeys.length) {
      return false;
    }
    const mapSeen = new Set<string>();
    for (const item of items) {
      const keyNode = item.key as Node;
      if (!(keyNode instanceof Scalar)) {
        return false;
      }
      const key = String(keyNode.value);
      if (!hasOwnProperty(expected, key) || mapSeen.has(key)) {
        return false;
      }
      mapSeen.add(key);
      if (!item.value) {
        if (expected[key] !== null) {
          return false;
        }
        continue;
      }
      if (!yamlNodeMatchesExpected(text, item.value as Node, expected[key], doc, seen)) {
        return false;
      }
    }
    return mapSeen.size === expectedKeys.length;
  }
  if (node instanceof Scalar) {
    if (node.value === null) {
      return expected === null;
    }
    if (typeof node.value === "number") {
      const range = rangeOf(node);
      return numberTokenEqualsValue(text.slice(range[0], range[1]), expected, {
        yamlVersion: yamlDocumentVersion(doc),
      });
    }
    if (typeof node.value === "string" || typeof node.value === "boolean") {
      return node.value === expected;
    }
  }
  return false;
}

function yamlNodeToOrderedValue(text: string, node: Node, yamlVersion = "1.2"): unknown {
  assertEditableNode(node);
  if (node instanceof YAMLSeq) {
    return (node.items as Node[]).map((item) => yamlNodeToOrderedValue(text, item, yamlVersion));
  }
  if (node instanceof YAMLMap) {
    const result: Record<string, unknown> = {};
    const keys: string[] = [];
    for (const item of node.items as Pair<unknown, unknown>[]) {
      const keyNode = item.key as Node;
      if (!(keyNode instanceof Scalar)) {
        throw new BulkChangeError(
          "unsupported_yaml",
          "YAML mappings with non-scalar keys are not supported by jsonPatch.",
        );
      }
      assertEditableNode(keyNode);
      const key = String(keyNode.value);
      keys.push(key);
      defineOwnProperty(
        result,
        key,
        item.value ? yamlNodeToOrderedValue(text, item.value as Node, yamlVersion) : null,
      );
    }
    setJsonPropertyOrder(result, keys);
    return result;
  }
  if (node instanceof Scalar) {
    if (node.value === null) {
      return null;
    }
    if (typeof node.value === "number") {
      const range = rangeOf(node);
      const token = text.slice(range[0], range[1]);
      if (!isNumberTokenExactlyRepresentable(token, node.value, { yamlVersion })) {
        throw new JsonPatchUnsupportedError(
          `Cannot copy or move number ${token} because it cannot be represented exactly.`,
        );
      }
      return node.value;
    }
    if (typeof node.value === "string" || typeof node.value === "boolean") {
      return node.value;
    }
  }
  throw new BulkChangeError(
    "unsupported_yaml",
    "This YAML value cannot be copied or moved by jsonPatch.",
  );
}

export function normalizeYamlOutput(
  text: string,
  eolFallback?: string | null,
): string {
  if (!/^\uFEFF- -(?=[ \t\r\n]|$)/.test(text)) {
    return text;
  }
  const lineEnd = lineEndIndex(text, 0);
  const remainder = stripTrailingCarriageReturn(text.slice(0, lineEnd)).slice(3);
  const lineEndWithNewline = lineEndIncludingNewline(text, 0);
  const hadNewline = lineEndWithNewline > lineEnd;
  const eol = text.includes("\n") ? detectEol(text) : eolFallback ?? detectEol(text);
  const after = text.slice(lineEndWithNewline);
  if (!hadNewline) {
    return `\uFEFF-${eol}  ${remainder}`;
  }
  return `\uFEFF-${eol}  ${remainder}${eol}${after}`;
}

export const yamlPatchEditor = {
  parseValue(text: string, documentIndex: number | null): unknown {
    const selection = selectYamlDocument(text, documentIndex);
    return documentValue(selection);
  },

  applyOperation(
    text: string,
    documentIndex: number | null,
    edit: JsonPatchEdit,
    eolFallback?: string | null,
  ): string {
    const selection = selectYamlDocument(text, documentIndex);
    const root = selection.root;
    const segments = parseJsonPointer(edit.path);
    const effectiveEol = eolFallback ?? resolveEol(text);
    const yamlVersion = yamlDocumentVersion(selection.doc);

    switch (edit.op) {
      case "add":
        return addYamlValue(text, root, segments, edit.value, effectiveEol);
      case "remove":
        return removeYamlValue(text, resolveYamlPath(root, segments), effectiveEol);
      case "replace": {
        if (segments.length === 0) {
          return replaceYamlRootValue(text, resolveYamlPath(root, []), edit.value, effectiveEol);
        }
        return replaceYamlNodeValue(text, resolveYamlPath(root, segments), edit.value, effectiveEol);
      }
      case "test": {
        const target = resolveYamlPathForRead(root, segments, selection.doc);
        if (!yamlNodeMatchesExpected(text, target, edit.value, selection.doc)) {
          throw new JsonPatchConflictError(`test failed at ${formatJsonPointer(segments)}.`);
        }
        return text;
      }
      case "copy": {
        if (edit.from === undefined) {
          throw new JsonPatchUnsupportedError("copy requires a from pointer.");
        }
        const from = parseJsonPointer(edit.from);
        if (from.length === segments.length && from.every((segment, index) => segment === segments[index])) {
          const value = documentValue(selection);
          getValueAtPointer(value, from);
          if (segments.length === 0) {
            return text;
          }
          const parentValue = getValueAtPointer(value, segments.slice(0, -1));
          if (!Array.isArray(parentValue)) {
            return text;
          }
        }
        const sourceResolution = resolveYamlPath(root, from);
        const value = yamlNodeToOrderedValue(text, sourceResolution.node, yamlVersion);
        return addYamlValue(text, root, segments, value, effectiveEol);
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
        if (from.length === segments.length && from.every((segment, index) => segment === segments[index])) {
          getValueAtPointer(documentValue(selection), from);
          return text;
        }
        const sourceResolution = resolveYamlPath(root, from);
        const [removeStart, removeEnd] = removalSpanForComments(text, sourceResolution);
        assertNoYamlCommentInSpan(
          text,
          removeStart,
          removeEnd,
          "move a YAML value whose source range contains comments",
        );
        const value = yamlNodeToOrderedValue(text, sourceResolution.node, yamlVersion);
        const removed = removeYamlValue(text, sourceResolution, effectiveEol);
        const nextSelection = selectYamlDocument(removed, documentIndex);
        return addYamlValue(removed, nextSelection.root, segments, value, effectiveEol);
      }
      default:
        throw new JsonPatchUnsupportedError(
          `Unsupported JSON Patch operation "${String((edit as { op: unknown }).op)}".`,
        );
    }
  },
};
