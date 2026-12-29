import { parseDocument, YAMLSeq } from "yaml";
import { appendOperation, BLANK_DEFINITION, countOperations } from "../src/domain/definitionOps";
import { parseDefinition } from "../src/domain/schema";

describe("appendOperation", () => {
  it("appends an operation to an existing list", () => {
    const base = "writeMode: directCommit\noperations:\n  - add:\n      path: /a.txt\n      content: hi\n";
    const next = appendOperation(base, "delete");
    expect(next).not.toBeNull();
    const doc = parseDocument(next as string);
    const seq = doc.get("operations");
    expect(seq instanceof YAMLSeq).toBe(true);
    expect((seq as YAMLSeq).items.length).toBe(2);
    expect(doc.get("writeMode")).toBe("directCommit");
  });

  it("creates the operations key when missing", () => {
    const next = appendOperation("writeMode: directCommit\n", "rename");
    expect(next).not.toBeNull();
    const doc = parseDocument(next as string);
    const seq = doc.get("operations");
    expect(seq instanceof YAMLSeq).toBe(true);
    expect((seq as YAMLSeq).items.length).toBe(1);
  });

  it("adds the default recursive setting to a rename template", () => {
    const next = appendOperation(BLANK_DEFINITION, "rename") as string;
    expect(next).toMatch(/^\s+recursive: false$/m);
  });

  it("produces a definition that still validates", () => {
    const next = appendOperation(BLANK_DEFINITION, "replace");
    expect(next).not.toBeNull();
    const result = parseDefinition(next as string);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.definition.operations.length).toBe(1);
    }
  });

  it("returns null for a non-mapping document", () => {
    expect(appendOperation("- just\n- a list\n", "add")).toBeNull();
  });

  it("returns null for unparseable YAML", () => {
    expect(appendOperation("name: [unclosed", "add")).toBeNull();
  });

  it.each(["add", "addContent", "applyPatch", "delete", "jsonPatch", "rename", "replace"] as const)(
    "appends a %s operation that validates",
    (kind) => {
      const next = appendOperation(BLANK_DEFINITION, kind);
      expect(next).not.toBeNull();
      const result = parseDefinition(next as string);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.definition.operations[0].kind).toBe(kind);
      }
    },
  );

  it("emits no explanatory comments, since the schema now provides hover metadata", () => {
    const addContent = appendOperation(BLANK_DEFINITION, "addContent") as string;
    expect(addContent).not.toContain("#");
    expect(addContent).toMatch(/^\s+position: end$/m);
    expect(addContent).toMatch(/^\s+onFileMissing: skip$/m);
  });

  it("declares the write mode without an obsolete comment in the blank definition", () => {
    expect(BLANK_DEFINITION).toContain("writeMode: pullRequest");
    expect(BLANK_DEFINITION).not.toContain("# directCommit");
    expect(BLANK_DEFINITION).toContain("autoMerge: false");
  });
});

describe("countOperations", () => {
  it("counts items in the operations list", () => {
    expect(countOperations("operations:\n  - add: { path: /a }\n  - delete: { path: /b }\n")).toBe(2);
  });

  it("returns 0 when there is no operations list", () => {
    expect(countOperations("writeMode: directCommit\n")).toBe(0);
  });

  it("returns 0 for invalid YAML", () => {
    expect(countOperations("writeMode: [unclosed")).toBe(0);
  });
});

describe("BLANK_DEFINITION", () => {
  it("is a mapping that becomes valid once an operation is added", () => {
    // Empty on purpose: it is a scaffold, so it needs an operation before it validates.
    expect(parseDefinition(BLANK_DEFINITION).ok).toBe(false);
    const next = appendOperation(BLANK_DEFINITION, "add");
    expect(next).not.toBeNull();
    expect(parseDefinition(next as string).ok).toBe(true);
  });
});
