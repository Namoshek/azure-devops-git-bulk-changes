import {
  BulkChangeError,
  EngineLimits,
  JsonPatchEdit,
  JsonPatchFormat,
  JsonPatchOperation,
  OpResult,
} from "../types";
import { extension, normalizeGitPath } from "./pathUtils";
import { VirtualWorkspace } from "./workspace";
import {
  JsonPatchConflictError,
  JsonPatchUnsupportedError,
  applyJsonPatchEditToValue,
  jsonValuesEqual,
} from "./jsonPatchCore";
import { jsonPatchEditor } from "./jsonPatchJsonText";
import { detectEol, lineEndIndex } from "./jsonPatchText";
import { normalizeYamlOutput, yamlPatchEditor } from "./jsonPatchYamlText";

type ResolvedFormat = "json" | "yaml";

function resolveFormat(format: JsonPatchFormat, path: string): ResolvedFormat | null {
  if (format === "json" || format === "yaml") {
    return format;
  }
  const ext = extension(path);
  if (ext === "json") {
    return "json";
  }
  if (ext === "yaml" || ext === "yml") {
    return "yaml";
  }
  return null;
}

function editorFor(format: ResolvedFormat) {
  return format === "json" ? jsonPatchEditor : yamlPatchEditor;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Apply ordered RFC 6902 operations to a JSON or YAML document string.
 *
 * The operations are first validated against the parsed value model and applied to the document
 * text through source-range edits. The final text is parsed again and compared with the expected
 * value so an inconsistent edit can never be returned.
 */
export function applyJsonPatchesToText(
  text: string,
  format: ResolvedFormat,
  documentIndex: number | null,
  patches: JsonPatchEdit[],
): string {
  const editor = editorFor(format);
  const originalEol = detectEol(text);
  let current = text;
  let expected = editor.parseValue(current, documentIndex);

  for (let index = 0; index < patches.length; index += 1) {
    const edit = patches[index];
    const label = `Patch ${index + 1} (${edit.op} ${edit.path === "" ? "root" : edit.path})`;
    try {
      expected = applyJsonPatchEditToValue(expected, edit);
      current =
        format === "yaml"
          ? yamlPatchEditor.applyOperation(current, documentIndex, edit, originalEol)
          : jsonPatchEditor.applyOperation(current, documentIndex, edit);
    } catch (error) {
      if (error instanceof JsonPatchConflictError) {
        throw new JsonPatchConflictError(`${label} failed: ${error.message}`);
      }
      if (error instanceof JsonPatchUnsupportedError) {
        throw new JsonPatchUnsupportedError(`${label} failed: ${error.message}`);
      }
      if (error instanceof BulkChangeError) {
        throw new BulkChangeError(error.code, `${label} failed: ${error.message}`);
      }
      throw new BulkChangeError("json_patch_failed", `${label} failed: ${errorMessage(error)}`);
    }
  }

  if (format === "yaml" && current !== text && (documentIndex ?? 0) === 0) {
    const originalFirstLine = text
      .slice(0, lineEndIndex(text, 0))
      .replace(/\r$/, "");
    const currentFirstLine = current
      .slice(0, lineEndIndex(current, 0))
      .replace(/\r$/, "");
    if (currentFirstLine !== originalFirstLine) {
      current = normalizeYamlOutput(current, originalEol);
    }
  }

  let actual: unknown;
  try {
    actual = editor.parseValue(current, documentIndex);
  } catch (error) {
    throw new BulkChangeError(
      "json_patch_internal",
      `The JSON patch engine produced a document that cannot be read back: ${errorMessage(error)}`,
    );
  }
  if (!jsonValuesEqual(actual, expected)) {
    throw new BulkChangeError(
      "json_patch_internal",
      "The JSON patch engine produced a result that does not match the expected document; no change was applied.",
    );
  }
  return current;
}

/**
 * Apply a `jsonPatch` operation to one repository file in the virtual workspace.
 *
 * Nothing is written to the workspace unless every patch operation succeeds and the resulting text
 * passes the final semantic check. `onNoMatch: skip` leaves the file untouched on document
 * mismatches; malformed documents remain errors.
 */
export function applyJsonPatchToFile(
  workspace: VirtualWorkspace,
  operation: JsonPatchOperation,
  index: number,
  path: string,
  limits: EngineLimits,
): OpResult {
  const normalizedPath = normalizeGitPath(path);
  const existing = workspace.get(normalizedPath);

  if (!existing) {
    if (operation.onNoMatch === "skip") {
      return {
        index,
        kind: "jsonPatch",
        path: normalizedPath,
        severity: "noop",
        message: `${normalizedPath} does not exist — JSON patch skipped.`,
      };
    }
    return {
      index,
      kind: "jsonPatch",
      path: normalizedPath,
      severity: "error",
      message: `${normalizedPath} does not exist in this repository.`,
    };
  }

  if (existing.content === null) {
    const detail = existing.skipReason ?? "its content is not readable as text";
    if (operation.onNoMatch === "skip") {
      return {
        index,
        kind: "jsonPatch",
        path: normalizedPath,
        severity: "noop",
        message: `${normalizedPath} cannot be patched because ${detail} — JSON patch skipped.`,
      };
    }
    return {
      index,
      kind: "jsonPatch",
      path: normalizedPath,
      severity: "error",
      message: `${normalizedPath} cannot be patched because ${detail}.`,
    };
  }

  const format = resolveFormat(operation.format, normalizedPath);
  if (!format) {
    const message = `Cannot determine the file format of ${normalizedPath}; use format 'json' or 'yaml'.`;
    if (operation.onNoMatch === "skip") {
      return { index, kind: "jsonPatch", path: normalizedPath, severity: "noop", message: `${message} Skipped.` };
    }
    return { index, kind: "jsonPatch", path: normalizedPath, severity: "error", message };
  }

  try {
    const next = applyJsonPatchesToText(
      existing.content,
      format,
      operation.documentIndex,
      operation.patches,
    );

    if (next === existing.content) {
      return {
        index,
        kind: "jsonPatch",
        path: normalizedPath,
        severity: "noop",
        message: `${normalizedPath}: every patch operation is already satisfied.`,
      };
    }

    if (next.length > limits.maxFileChars) {
      return {
        index,
        kind: "jsonPatch",
        path: normalizedPath,
        severity: "error",
        message: `${normalizedPath} would grow to ${next.length} characters, above the ${limits.maxFileChars} character limit.`,
      };
    }

    workspace.set(normalizedPath, next);
    return {
      index,
      kind: "jsonPatch",
      path: normalizedPath,
      severity: "applied",
      message: `${normalizedPath}: ${operation.patches.length} JSON patch operation(s) applied.`,
    };
  } catch (error) {
    if (error instanceof JsonPatchUnsupportedError) {
      return {
        index,
        kind: "jsonPatch",
        path: normalizedPath,
        severity: "error",
        message: `${normalizedPath}: ${error.message}`,
      };
    }
    if (error instanceof JsonPatchConflictError) {
      if (operation.onNoMatch === "skip") {
        return {
          index,
          kind: "jsonPatch",
          path: normalizedPath,
          severity: "noop",
          message: `${normalizedPath}: ${error.message} — JSON patch skipped.`,
        };
      }
      return {
        index,
        kind: "jsonPatch",
        path: normalizedPath,
        severity: "error",
        message: `${normalizedPath}: ${error.message}`,
      };
    }
    return {
      index,
      kind: "jsonPatch",
      path: normalizedPath,
      severity: "error",
      message: `${normalizedPath}: ${errorMessage(error)}`,
    };
  }
}
