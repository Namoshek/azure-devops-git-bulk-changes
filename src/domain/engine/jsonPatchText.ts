/** Small line-oriented helpers used by the format-preserving JSON and YAML editors. */

import { isPlainObject, orderedJsonPropertyNames } from "./jsonPatchCore";

export function detectEol(text: string): string {
  const crlf = text.indexOf("\r\n");
  const lf = text.indexOf("\n");
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
    return "\r\n";
  }
  return "\n";
}

export function detectIndentUnit(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let index = 1; index < lines.length; index += 1) {
    const match = lines[index].match(/^([ \t]+)\S/);
    if (!match) {
      continue;
    }
    const whitespace = match[1];
    if (whitespace.startsWith("\t")) {
      return "\t";
    }
    return whitespace;
  }
  return "  ";
}

export function lineStartIndex(text: string, offset: number): number {
  if (offset <= 0) {
    return 0;
  }
  return text.lastIndexOf("\n", offset - 1) + 1;
}

export function lineEndIndex(text: string, offset: number): number {
  const newline = text.indexOf("\n", offset);
  return newline === -1 ? text.length : newline;
}

export function lineEndIncludingNewline(text: string, offset: number): number {
  const newline = text.indexOf("\n", offset);
  return newline === -1 ? text.length : newline + 1;
}

export function leadingIndentAt(text: string, offset: number): string {
  const start = lineStartIndex(text, offset);
  let slice = text.slice(start, offset);
  if (start === 0 && slice.startsWith("\uFEFF")) {
    slice = slice.slice(1);
  }
  const match = slice.match(/^[ \t]*/);
  return match ? match[0] : "";
}

export function isWhitespaceOnly(value: string): boolean {
  return /^[ \t]*$/.test(value);
}

export function isOnOwnLine(text: string, offset: number): boolean {
  const start = lineStartIndex(text, offset);
  return isWhitespaceOnly(text.slice(start, offset));
}

/**
 * Insert a complete block line at a line boundary. Preserves whether the file ends with a line
 * ending; if the insertion point is in the middle of a line, the line is placed after it.
 */
export function insertBlockLine(text: string, offset: number, line: string, eol: string): string {
  const before = text.slice(0, offset);
  const after = text.slice(offset);

  if (offset >= text.length) {
    if (text.length === 0) {
      return line;
    }
    return text.endsWith("\n") ? `${text}${line}${eol}` : `${text}${eol}${line}`;
  }
  if (before.length === 0 || before.endsWith("\n")) {
    return `${before}${line}${eol}${after}`;
  }
  const newline = text.indexOf("\n", offset);
  if (newline === -1) {
    return `${before}${eol}${line}${after}`;
  }
  return `${text.slice(0, newline + 1)}${line}${eol}${text.slice(newline + 1)}`;
}

/** Compact JSON serialization that keeps the recorded source property order. */
export function stringifyJsonCompact(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringifyJsonCompact(item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = orderedJsonPropertyNames(value);
    const fields = keys.map((key) => `${JSON.stringify(key)}:${stringifyJsonCompact(value[key])}`);
    return `{${fields.join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error("Value cannot be serialized as JSON.");
  }
  return serialized;
}

function stringifyJsonPretty(value: unknown, indentUnit: string): string {
  const step = (depth: number) => indentUnit.repeat(depth);
  const render = (current: unknown, depth: number): string => {
    if (Array.isArray(current)) {
      if (current.length === 0) {
        return "[]";
      }
      const items = current.map((item) => `${step(depth + 1)}${render(item, depth + 1)}`);
      return `[\n${items.join(",\n")}\n${step(depth)}]`;
    }
    if (isPlainObject(current)) {
      const keys = orderedJsonPropertyNames(current);
      if (keys.length === 0) {
        return "{}";
      }
      const fields = keys.map(
        (key) => `${step(depth + 1)}${JSON.stringify(key)}: ${render(current[key], depth + 1)}`,
      );
      return `{\n${fields.join(",\n")}\n${step(depth)}}`;
    }
    return stringifyJsonCompact(current);
  };
  return render(value, 0);
}

export function formatJsonPretty(value: unknown, baseIndent: string, indentUnit: string, eol: string): string {
  return stringifyJsonPretty(value, indentUnit)
    .split("\n")
    .map((line, index) => (index === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}
