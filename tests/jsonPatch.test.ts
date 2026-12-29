import { parseDocument } from "yaml";
import {
  BaseFile,
  BulkChangeDefinition,
  BulkOperation,
  DEFAULT_LIMITS,
  JsonPatchEdit,
  JsonPatchFormat,
  JsonPatchNoMatchBehavior,
  RepoTarget,
} from "../src/domain/types";
import { applyOperation } from "../src/domain/engine/operations";
import { planRepository } from "../src/domain/engine/planEngine";
import { VirtualWorkspace } from "../src/domain/engine/workspace";
import { parseDefinition } from "../src/domain/schema";

function file(path: string, content: string, objectId = `sha-${path}`): BaseFile {
  return { path, content, objectId, isBinary: false };
}

function binaryFile(path: string, skipReason = "the file is binary"): BaseFile {
  return { path, content: null, objectId: `sha-${path}`, isBinary: true, skipReason };
}

const context = { limits: DEFAULT_LIMITS };

function patchOperation(
  path: string | null,
  patches: JsonPatchEdit[],
  overrides: Partial<{
    pathPattern: string | null;
    format: JsonPatchFormat;
    documentIndex: number | null;
    onNoMatch: JsonPatchNoMatchBehavior;
    patternNoMatch: "error" | "skip";
  }> = {},
): BulkOperation {
  return {
    kind: "jsonPatch",
    path,
    pathPattern: overrides.pathPattern ?? null,
    format: overrides.format ?? "auto",
    documentIndex: overrides.documentIndex ?? null,
    patches,
    onNoMatch: overrides.onNoMatch ?? "error",
    patternNoMatch: overrides.patternNoMatch ?? "skip",
  };
}

function applyTo(
  files: BaseFile[],
  path: string,
  patches: JsonPatchEdit[],
  overrides: Parameters<typeof patchOperation>[2] = {},
) {
  const ws = VirtualWorkspace.fromBaseFiles(files);
  const op = patchOperation(path, patches, overrides);
  const result = applyOperation(ws, op, 0, context);
  return { ws, result };
}

describe("jsonPatch on JSON files", () => {
  it("replaces only the addressed value and preserves the rest of the file", () => {
    const content = [
      "{",
      '  "name": "app",',
      '  "spec": {',
      '    "replicas": 3,',
      '    "tags": ["a", "b"]',
      "  }",
      "}",
      "",
    ].join("\n");

    const { ws, result } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "replace", path: "/spec/replicas", value: 5 },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.json")?.content).toBe(
      [
        "{",
        '  "name": "app",',
        '  "spec": {',
        '    "replicas": 5,',
        '    "tags": ["a", "b"]',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("adds and replaces object members in place", () => {
    const content = `{
  "name": "app",
  "spec": {
    "replicas": 3
  }
}
`;

    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "replace", path: "/name", value: "worker" },
      { op: "add", path: "/spec/paused", value: false },
      { op: "add", path: "/spec/limits", value: { cpu: "500m", memory: "256Mi" } },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{
  "name": "worker",
  "spec": {
    "replicas": 3,
    "paused": false,
    "limits": {
      "cpu": "500m",
      "memory": "256Mi"
    }
  }
}
`);
  });

  it("adds array items at an index and at the end", () => {
    const content = `{
  "items": [
    "a",
    "c"
  ]
}
`;

    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "add", path: "/items/1", value: "b" },
      { op: "add", path: "/items/-", value: "d" },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{
  "items": [
    "a",
    "b",
    "c",
    "d"
  ]
}
`);
  });

  it("removes object members and array items without touching other lines", () => {
    const content = `{
  "keep": 1,
  "drop": 2,
  "items": [
    "a",
    "b",
    "c"
  ]
}
`;

    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "remove", path: "/drop" },
      { op: "remove", path: "/items/1" },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{
  "keep": 1,
  "items": [
    "a",
    "c"
  ]
}
`);
  });

  it("turns an emptied object or array into an empty collection", () => {
    const content = `{
  "object": { "a": 1 },
  "array": [1, 2]
}
`;

    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "remove", path: "/object/a" },
      { op: "remove", path: "/array/0" },
      { op: "remove", path: "/array/0" },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{
  "object": {},
  "array": []
}
`);
  });

  it("supports move, copy and test operations in order", () => {
    const content = `{
  "old": { "a": 1 },
  "items": ["x"]
}
`;

    const { ws, result } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "test", path: "/old/a", value: 1 },
      { op: "copy", from: "/old", path: "/copy" },
      { op: "move", from: "/old", path: "/renamed" },
      { op: "add", path: "/items/-", value: "y" },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.json")?.content).toBe(`{
  "items": ["x", "y"],
  "copy": {
    "a": 1
  },
  "renamed": {
    "a": 1
  }
}
`);
  });

  it("escapes JSON Pointer segments", () => {
    const content = `{
  "a/b": {
    "m~n": 1
  }
}
`;

    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "replace", path: "/a~1b/m~0n", value: 2 },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{
  "a/b": {
    "m~n": 2
  }
}
`);
  });

  it("replaces the document root", () => {
    const { ws } = applyTo([file("/config.json", `{"a":1}\n`)], "/config.json", [
      { op: "replace", path: "", value: { b: [1, 2] } },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{"b":[1,2]}\n`);
  });

  it("preserves CRLF line endings when inserting lines", () => {
    const content = '{\r\n  "a": 1\r\n}\r\n';
    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "add", path: "/b", value: 2 },
    ]);

    expect(ws.get("/config.json")?.content).toBe('{\r\n  "a": 1,\r\n  "b": 2\r\n}\r\n');
  });

  it("is a no-op when the patch already matches the file", () => {
    const content = `{"a": 1}\n`;
    const { ws, result } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "replace", path: "/a", value: 1 },
    ]);

    expect(result.severity).toBe("noop");
    expect(ws.get("/config.json")?.content).toBe(content);
  });

  it("skips a file when onNoMatch is skip and returns an error otherwise", () => {
    const content = `{"a": 1}\n`;
    const skipped = applyTo(
      [file("/config.json", content)],
      "/config.json",
      [{ op: "remove", path: "/missing" }],
      { onNoMatch: "skip" },
    );
    expect(skipped.result.severity).toBe("noop");
    expect(skipped.ws.get("/config.json")?.content).toBe(content);

    const failed = applyTo([file("/config.json", content)], "/config.json", [
      { op: "remove", path: "/missing" },
    ]);
    expect(failed.result.severity).toBe("error");
    expect(failed.result.message).toContain("/missing");
    expect(failed.ws.get("/config.json")?.content).toBe(content);
  });

  it("fails a test operation without changing the file", () => {
    const content = `{"a": 1}\n`;
    const { ws, result } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "test", path: "/a", value: 2 },
    ]);

    expect(result.severity).toBe("error");
    expect(result.message).toContain("test");
    expect(ws.get("/config.json")?.content).toBe(content);
  });

  it("rejects malformed JSON even when onNoMatch is skip", () => {
    const content = `{"a": 1,,}\n`;
    const { ws, result } = applyTo(
      [file("/config.json", content)],
      "/config.json",
      [{ op: "replace", path: "/a", value: 2 }],
      { onNoMatch: "skip" },
    );

    expect(result.severity).toBe("error");
    expect(result.message).toContain("Invalid JSON");
    expect(ws.get("/config.json")?.content).toBe(content);
  });

  it("honours the file size limit", () => {
    const ws = VirtualWorkspace.fromBaseFiles([file("/config.json", `{"a": 1}\n`)]);
    const result = applyOperation(
      ws,
      patchOperation("/config.json", [{ op: "replace", path: "/a", value: "x".repeat(20) }]),
      0,
      { limits: { ...DEFAULT_LIMITS, maxFileChars: 15 } },
    );

    expect(result.severity).toBe("error");
    expect(result.message).toContain("character limit");
  });
});

describe("jsonPatch on YAML files", () => {
  it("replaces a scalar while preserving comments, spacing and key order", () => {
    const content = [
      "# deployment settings",
      "apiVersion: apps/v1",
      "kind: Deployment",
      "metadata:",
      "  name: api   # keep this comment",
      "spec:",
      "  replicas: 3",
      "  template:",
      "    spec:",
      "      containers:",
      "        - name: api",
      "          image: nginx:1.21 # pinned",
      "",
    ].join("\n");

    const { ws, result } = applyTo([file("/deployment.yaml", content)], "/deployment.yaml", [
      { op: "replace", path: "/spec/replicas", value: 4 },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/deployment.yaml")?.content).toBe(
      content.replace("  replicas: 3", "  replicas: 4"),
    );
  });

  it("adds a mapping key at the end and replaces an existing key in place", () => {
    const content = `spec:
  replicas: 3
  image: nginx:1.21
# a note
`;
    const { ws } = applyTo([file("/deployment.yaml", content)], "/deployment.yaml", [
      { op: "replace", path: "/spec/image", value: "nginx:1.22" },
      { op: "add", path: "/spec/paused", value: false },
      { op: "add", path: "/spec/strategy", value: { type: "RollingUpdate" } },
    ]);

    expect(ws.get("/deployment.yaml")?.content).toBe(`spec:
  replicas: 3
  image: nginx:1.22
  paused: false
  strategy:
    type: RollingUpdate
# a note
`);
  });

  it("adds and removes sequence items in block style", () => {
    const content = `items:
  - name: a
    value: 1
  - name: c
    value: 3
`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "add", path: "/items/1", value: { name: "b", value: 2 } },
      { op: "remove", path: "/items/0" },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`items:
  - name: b
    value: 2
  - name: c
    value: 3
`);
  });

  it("appends an object to a block sequence as a block mapping", () => {
    const content = `steps:
  - script: echo 'Hello, world from backend!'
    displayName: 'Hello'
  - script: echo second
    displayName: Second
`;
    for (const format of ["auto", "yaml"] as const) {
      const { ws, result } = applyTo(
        [file("/pipelines/ci.yml", content)],
        "/pipelines/ci.yml",
        [
          {
            op: "add",
            path: "/steps/-",
            value: {
              script: "echo 'Hello World!'",
              displayName: "Shoult it out loud",
            },
          },
        ],
        { format },
      );

      expect(result.severity).toBe("applied");
      expect(ws.get("/pipelines/ci.yml")?.content).toBe(
        `steps:
  - script: echo 'Hello, world from backend!'
    displayName: 'Hello'
  - script: echo second
    displayName: Second
  - script: echo 'Hello World!'
    displayName: Shoult it out loud
`,
      );
    }
  });

  it("inserts arrays before compact and shared-dash nested sequence items", () => {
    const cases = [
      {
        input: "matrix:\n  - - a\n    - b\n",
        path: "/matrix/0/0",
        expected: "matrix:\n  - - [1,2]\n    - a\n    - b\n",
        value: { matrix: [[[1, 2], "a", "b"]] },
      },
      {
        input: "matrix:\r\n  - - a\r\n    - b\r\n",
        path: "/matrix/0/0",
        expected: "matrix:\r\n  - - [1,2]\r\n    - a\r\n    - b\r\n",
        value: { matrix: [[[1, 2], "a", "b"]] },
      },
      {
        input: "- -\n    a\n  - b\n- c\n",
        path: "/0/0",
        expected: "- - [1,2]\n  - a\n  - b\n- c\n",
        value: [[[1, 2], "a", "b"], "c"],
      },
      {
        input: "\uFEFF- -\n    a\n  - b\n",
        path: "/0/0",
        expected: "\uFEFF-\n  - [1,2]\n  - a\n  - b\n",
        value: [[[1, 2], "a", "b"]],
      },
      {
        input: "\uFEFF- -\r\n    a\r\n  - b\r\n",
        path: "/0/0",
        expected: "\uFEFF-\r\n  - [1,2]\r\n  - a\r\n  - b\r\n",
        value: [[[1, 2], "a", "b"]],
      },
    ];
    for (const { input, path: pointer, expected, value } of cases) {
      const { ws, result } = applyTo(
        [file("/config.yaml", input)],
        "/config.yaml",
        [{ op: "add", path: pointer, value: [1, 2] }],
      );
      expect(result.severity).toBe("applied");
      const output = ws.get("/config.yaml")?.content ?? "";
      expect(output).toBe(expected);
      const parsed = parseDocument(output.replace(/^\uFEFF/, ""), { prettyErrors: false });
      expect(parsed.errors).toHaveLength(0);
      expect(parsed.toJS()).toEqual(value);
    }
  });

  it("renders nested objects and arrays in added block sequence items", () => {
    const content = `steps:
  - name: first
`;
    const { ws, result } = applyTo(
      [file("/config.yaml", content)],
      "/config.yaml",
      [
        {
          op: "add",
          path: "/steps/-",
          value: {
            name: "second",
            env: { APP_ENV: "production", DEBUG: "false" },
            ports: [80, 443],
            tests: [{ name: "unit", command: "npm test" }],
            emptyMap: {},
            emptyList: [],
          },
        },
      ],
    );

    expect(result.severity).toBe("applied");
    const output = ws.get("/config.yaml")?.content ?? "";
    expect(output).toBe(
      `steps:
  - name: first
  - name: second
    env:
      APP_ENV: production
      DEBUG: "false"
    ports:
      - 80
      - 443
    tests:
      - name: unit
        command: npm test
    emptyMap: {}
    emptyList: []
`,
    );
    expect(parseDocument(output, { prettyErrors: false }).errors).toHaveLength(0);
  });

  it("derives block indentation from structural YAML lines", () => {
    const cases = [
      {
        name: "tab in comment before sequence",
        input: "steps:\n\t# keep\n  - name: first\n",
        expected:
          "steps:\n\t# keep\n  - name: first\n  - name: second\n    env:\n      X: \"y\"\n",
        value: {
          steps: [
            { name: "first" },
            { name: "second", env: { X: "y" } },
          ],
        },
      },
      {
        name: "tab inside block scalar content",
        input: "script: |\n  \tfoo\nsteps:\n  - name: first\n",
        expected:
          "script: |\n  \tfoo\nsteps:\n  - name: first\n  - name: second\n    env:\n      X: \"y\"\n",
        value: {
          script: "\tfoo\n",
          steps: [
            { name: "first" },
            { name: "second", env: { X: "y" } },
          ],
        },
      },
      {
        name: "four-space indentation",
        input: "steps:\n    - name: first\n",
        expected:
          "steps:\n    - name: first\n    - name: second\n      env:\n          X: \"y\"\n",
        value: {
          steps: [
            { name: "first" },
            { name: "second", env: { X: "y" } },
          ],
        },
      },
    ];
    for (const { input, expected, value } of cases) {
      const { ws, result } = applyTo(
        [file("/config.yaml", input)],
        "/config.yaml",
        [
          {
            op: "add",
            path: "/steps/-",
            value: { name: "second", env: { X: "y" } },
          },
        ],
      );
      expect(result.severity).toBe("applied");
      expect(ws.get("/config.yaml")?.content).toBe(expected);
      const parsed = parseDocument(expected, { prettyErrors: false });
      expect(parsed.errors).toHaveLength(0);
      expect(parsed.toJS()).toEqual(value);
    }

    const compact = "matrix:\n\t# keep\n  - - a\n    - b\n";
    const added = applyTo([file("/compact.yaml", compact)], "/compact.yaml", [
      {
        op: "add",
        path: "/matrix/0/0",
        value: { name: "x", env: { X: "y" } },
      },
    ]);
    expect(added.result.severity).toBe("applied");
    const compactOutput = added.ws.get("/compact.yaml")?.content ?? "";
    expect(compactOutput).toBe(
      "matrix:\n\t# keep\n  - - name: x\n      env:\n        X: \"y\"\n    - a\n    - b\n",
    );
    const parsedCompact = parseDocument(compactOutput, { prettyErrors: false });
    expect(parsedCompact.errors).toHaveLength(0);
    expect(parsedCompact.toJS()).toEqual({
      matrix: [[{ name: "x", env: { X: "y" } }, "a", "b"]],
    });
  });

  it("renders block YAML for mapping additions and replacements", () => {
    const base = "spec:\n  replicas: 1\n";
    const addedObject = applyTo([file("/config.yaml", base)], "/config.yaml", [
      {
        op: "add",
        path: "/spec/env",
        value: { NODE_ENV: "production", DEBUG: false },
      },
    ]);
    expect(addedObject.result.severity).toBe("applied");
    expect(addedObject.ws.get("/config.yaml")?.content).toBe(
      "spec:\n  replicas: 1\n  env:\n    NODE_ENV: production\n    DEBUG: false\n",
    );

    const addedArray = applyTo([file("/config.yaml", base)], "/config.yaml", [
      { op: "add", path: "/spec/ports", value: [80, 443] },
    ]);
    expect(addedArray.result.severity).toBe("applied");
    expect(addedArray.ws.get("/config.yaml")?.content).toBe(
      "spec:\n  replicas: 1\n  ports:\n    - 80\n    - 443\n",
    );

    const replacedScalar = applyTo(
      [file("/config.yaml", "spec:\n  env: old\n")],
      "/config.yaml",
      [
        {
          op: "replace",
          path: "/spec/env",
          value: { NODE_ENV: "production" },
        },
      ],
    );
    expect(replacedScalar.result.severity).toBe("applied");
    expect(replacedScalar.ws.get("/config.yaml")?.content).toBe(
      "spec:\n  env:\n    NODE_ENV: production\n",
    );

    const replacedScalarArray = applyTo(
      [file("/config.yaml", "spec:\n  ports: none\n")],
      "/config.yaml",
      [{ op: "replace", path: "/spec/ports", value: [80, 443] }],
    );
    expect(replacedScalarArray.result.severity).toBe("applied");
    expect(replacedScalarArray.ws.get("/config.yaml")?.content).toBe(
      "spec:\n  ports:\n    - 80\n    - 443\n",
    );

    const replacedNull = applyTo(
      [file("/config.yaml", "empty:\nnext: one\n")],
      "/config.yaml",
      [{ op: "replace", path: "/empty", value: [1, 2] }],
    );
    expect(replacedNull.result.severity).toBe("applied");
    expect(replacedNull.ws.get("/config.yaml")?.content).toBe(
      "empty:\n  - 1\n  - 2\nnext: one\n",
    );

    const commented = applyTo(
      [file("/config.yaml", "a: old # keep\n")],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(commented.result.severity).toBe("applied");
    expect(commented.ws.get("/config.yaml")?.content).toBe(
      "a: # keep\n  \"y\": 2\n",
    );
  });

  it("renders block YAML when replacing sequence items and root collections", () => {
    const sequenceScalar = applyTo(
      [file("/config.yaml", "items:\n  - old\n  - keep\n")],
      "/config.yaml",
      [
        {
          op: "replace",
          path: "/items/0",
          value: { name: "x", env: { A: "b" } },
        },
      ],
    );
    expect(sequenceScalar.result.severity).toBe("applied");
    expect(sequenceScalar.ws.get("/config.yaml")?.content).toBe(
      "items:\n  - name: x\n    env:\n      A: b\n  - keep\n",
    );

    const sequenceCollection = applyTo(
      [
        file(
          "/config.yaml",
          "containers:\n  - name: api\n    image: nginx\n  - name: web\n",
        ),
      ],
      "/config.yaml",
      [
        {
          op: "replace",
          path: "/containers/0",
          value: { name: "api", image: "nginx:2", env: { MODE: "prod" } },
        },
      ],
    );
    expect(sequenceCollection.result.severity).toBe("applied");
    expect(sequenceCollection.ws.get("/config.yaml")?.content).toBe(
      "containers:\n  - name: api\n    image: nginx:2\n    env:\n      MODE: prod\n  - name: web\n",
    );

    const root = applyTo(
      [file("/config.yaml", "a: 1\nb: 2\n")],
      "/config.yaml",
      [{ op: "replace", path: "", value: { c: 3 } }],
    );
    expect(root.result.severity).toBe("applied");
    expect(root.ws.get("/config.yaml")?.content).toBe("c: 3\n");
  });

  it("formats new flow-map entries with newlines in multiline flow documents", () => {
    const content = `{\n  "Logging": {\n    "LogLevel": {\n      "Default": "Information"\n    }\n  },\n  "AllowedHosts": "*"\n}\n`;
    const { ws, result } = applyTo(
      [file("/cfg/appsettings.json", content)],
      "/cfg/appsettings.json",
      [
        {
          op: "add",
          path: "/MyNewSetting",
          value: { Username: "John Doe", Password: "s3cur3" },
        },
      ],
      { format: "yaml" },
    );
    expect(result.severity).toBe("applied");
    const output = ws.get("/cfg/appsettings.json")?.content ?? "";
    expect(output).toBe(
      `{\n  "Logging": {\n    "LogLevel": {\n      "Default": "Information"\n    }\n  },\n  "AllowedHosts": "*",\n  "MyNewSetting": {\n    "Username": "John Doe",\n    "Password": "s3cur3"\n  }\n}\n`,
    );
    expect(JSON.parse(output)).toEqual({
      Logging: { LogLevel: { Default: "Information" } },
      AllowedHosts: "*",
      MyNewSetting: { Username: "John Doe", Password: "s3cur3" },
    });
  });

  it("formats new structured values in multiline JSON and flow YAML documents", () => {
    const content = `{\n  "Logging": {\n    "LogLevel": {\n      "Default": "Information"\n    }\n  },\n  "AllowedHosts": "*"\n}\n`;
    const expected = `{\n  "Logging": {\n    "LogLevel": {\n      "Default": "Information"\n    }\n  },\n  "AllowedHosts": "*",\n  "MyNewSetting": {\n    "Username": "John Doe",\n    "Password": "s3cur3"\n  }\n}\n`;
    const jsonResult = applyTo(
      [file("/cfg/appsettings.json", content)],
      "/cfg/appsettings.json",
      [
        {
          op: "add",
          path: "/MyNewSetting",
          value: { Username: "John Doe", Password: "s3cur3" },
        },
      ],
    );
    expect(jsonResult.result.severity).toBe("applied");
    expect(jsonResult.ws.get("/cfg/appsettings.json")?.content).toBe(expected);
    expect(JSON.parse(expected)).toMatchObject({
      MyNewSetting: { Username: "John Doe", Password: "s3cur3" },
    });

    const arrayContent = `{\n  "items": [\n    1\n  ]\n}\n`;
    const arrayResult = applyTo(
      [file("/config.json", arrayContent)],
      "/config.json",
      [{ op: "add", path: "/items/-", value: { name: "x" } }],
    );
    expect(arrayResult.result.severity).toBe("applied");
    expect(arrayResult.ws.get("/config.json")?.content).toBe(
      `{\n  "items": [\n    1,\n    {\n      "name": "x"\n    }\n  ]\n}\n`,
    );
  });

  it("renders block YAML for explicit-key and valueless mappings", () => {
    const explicitScalar = applyTo(
      [file("/config.yaml", "? a\n: old\n")],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(explicitScalar.result.severity).toBe("applied");
    expect(explicitScalar.ws.get("/config.yaml")?.content).toBe(
      "? a\n:\n  \"y\": 2\n",
    );

    const valueless = applyTo(
      [file("/config.yaml", "? a\n")],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(valueless.result.severity).toBe("applied");
    expect(valueless.ws.get("/config.yaml")?.content).toBe(
      "? a\n:\n  \"y\": 2\n",
    );

    const seqValueless = applyTo(
      [file("/config.yaml", "- ? a\n")],
      "/config.yaml",
      [{ op: "replace", path: "/0/a", value: { y: 2 } }],
    );
    expect(seqValueless.result.severity).toBe("applied");
    expect(seqValueless.ws.get("/config.yaml")?.content).toBe(
      "- ? a\n  :\n    \"y\": 2\n",
    );
  });

  it("formats structured replacements in multiline flow YAML collections", () => {
    const content = `{\n  "Logging": {\n    "Level": "Info"\n  },\n  "Items": [\n    1\n  ]\n}\n`;
    const replaced = applyTo(
      [file("/cfg/appsettings.json", content)],
      "/cfg/appsettings.json",
      [
        {
          op: "replace",
          path: "/Logging",
          value: { Level: "Debug", Console: { Enabled: true } },
        },
        {
          op: "replace",
          path: "/Items/0",
          value: { name: "x" },
        },
        {
          op: "add",
          path: "/Items/-",
          value: { name: "y" },
        },
      ],
      { format: "yaml" },
    );
    expect(replaced.result.severity).toBe("applied");
    const output = replaced.ws.get("/cfg/appsettings.json")?.content ?? "";
    expect(output).toBe(
      `{\n  "Logging": {\n    "Level": "Debug",\n    "Console": {\n      "Enabled": true\n    }\n  },\n  "Items": [\n    {\n      "name": "x"\n    },\n    {\n      "name": "y"\n    }\n  ]\n}\n`,
    );
    expect(JSON.parse(output)).toEqual({
      Logging: { Level: "Debug", Console: { Enabled: true } },
      Items: [{ name: "x" }, { name: "y" }],
    });
  });

  it("formats multiline flow additions and replacements in mixed layouts", () => {
    const cases = [
      {
        name: "shared opening line map append",
        input: "a: { b: 1\n}\n",
        path: "/a/c",
        value: { x: 1, y: 2 },
        expected: "a: { b: 1,\n  \"c\": {\n    \"x\": 1,\n    \"y\": 2\n  }\n}\n",
      },
      {
        name: "empty multiline map append",
        input: "a: {\n}\n",
        path: "/a/c",
        value: { x: 1 },
        expected: "a: {\n  \"c\": {\n    \"x\": 1\n  }\n}\n",
      },
      {
        name: "root empty multiline map append",
        input: "{\n}\n",
        path: "/a",
        value: 1,
        expected: "{\n  \"a\": 1\n}\n",
      },
      {
        name: "empty multiline sequence append",
        input: "a: [\n]\n",
        path: "/a/0",
        value: { x: 1 },
        expected: "a: [\n  {\n    \"x\": 1\n  }\n]\n",
      },
      {
        name: "shared opening line sequence append",
        input: "a: [ 1\n]\n",
        path: "/a/-",
        value: { x: 1 },
        expected: "a: [ 1,\n  {\n    \"x\": 1\n  }\n]\n",
      },
      {
        name: "trailing comma map append",
        input: "{\n  \"a\": 1,\n}\n",
        path: "/b",
        value: { x: 1 },
        expected: "{\n  \"a\": 1,\n  \"b\": {\n    \"x\": 1\n  }\n}\n",
      },
      {
        name: "trailing comma sequence append",
        input: "a: [\n  1,\n]\n",
        path: "/a/-",
        value: { x: 1 },
        expected: "a: [\n  1,\n  {\n    \"x\": 1\n  }\n]\n",
      },
    ];
    for (const testCase of cases) {
      const { ws, result } = applyTo(
        [file("/config.yaml", testCase.input)],
        "/config.yaml",
        [{ op: "add", path: testCase.path, value: testCase.value }],
        { format: "yaml" },
      );
      expect(result.severity).toBe("applied");
      const output = ws.get("/config.yaml")?.content ?? "";
      expect(output).toBe(testCase.expected);
      expect(parseDocument(output, { prettyErrors: false }).errors).toHaveLength(0);
    }

    const replacements = [
      {
        input: "a: { b: old\n}\n",
        path: "/a/b",
        value: { x: 1, y: 2 },
        expected: "a: { b: {\n    \"x\": 1,\n    \"y\": 2\n  }\n}\n",
      },
      {
        input: "a: [ old\n]\n",
        path: "/a/0",
        value: { x: 1 },
        expected: "a: [ {\n    \"x\": 1\n  }\n]\n",
      },
      {
        input: "a: { b: { old: 1 }\n}\n",
        path: "/a/b",
        value: { x: 1 },
        expected: "a: { b: {\n    \"x\": 1\n  }\n}\n",
      },
    ];
    for (const testCase of replacements) {
      const { ws, result } = applyTo(
        [file("/config.yaml", testCase.input)],
        "/config.yaml",
        [{ op: "replace", path: testCase.path, value: testCase.value }],
        { format: "yaml" },
      );
      expect(result.severity).toBe("applied");
      const output = ws.get("/config.yaml")?.content ?? "";
      expect(output).toBe(testCase.expected);
      expect(parseDocument(output, { prettyErrors: false }).errors).toHaveLength(0);
    }
  });

  it("formats CRLF flow additions with trailing commas and BOM block indentation", () => {
    const crlfContent = "{\r\n  \"a\": 1,\r\n}\r\n";
    const crlf = applyTo(
      [file("/config.yaml", crlfContent)],
      "/config.yaml",
      [{ op: "add", path: "/b", value: { x: 1 } }],
      { format: "yaml" },
    );
    expect(crlf.result.severity).toBe("applied");
    const crlfOutput = crlf.ws.get("/config.yaml")?.content ?? "";
    expect(crlfOutput).toBe(
      "{\r\n  \"a\": 1,\r\n  \"b\": {\r\n    \"x\": 1\r\n  }\r\n}\r\n",
    );
    expect(parseDocument(crlfOutput, { prettyErrors: false }).errors).toHaveLength(0);

    const bom = applyTo(
      [file("/bom.yaml", "\uFEFFsteps:\n  - name: first\n")],
      "/bom.yaml",
      [
        {
          op: "add",
          path: "/steps/-",
          value: { name: "second", env: { X: "y" } },
        },
      ],
    );
    expect(bom.result.severity).toBe("applied");
    expect(bom.ws.get("/bom.yaml")?.content).toBe(
      "\uFEFFsteps:\n  - name: first\n  - name: second\n    env:\n      X: \"y\"\n",
    );
  });

  it("preserves real comments and ignores hash characters inside scalar values", () => {
    const quoted = applyTo(
      [file("/config.yaml", "a: \"old # not comment\" # keep\n")],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(quoted.result.severity).toBe("applied");
    expect(quoted.ws.get("/config.yaml")?.content).toBe(
      "a: # keep\n  \"y\": 2\n",
    );

    const plain = applyTo(
      [file("/config.yaml", "a: old#value\n")],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(plain.result.severity).toBe("applied");
    expect(plain.ws.get("/config.yaml")?.content).toBe(
      "a:\n  \"y\": 2\n",
    );

    const explicit = applyTo(
      [file("/config.yaml", "? a\n: \"old # not comment\" # keep\n")],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(explicit.result.severity).toBe("applied");
    expect(explicit.ws.get("/config.yaml")?.content).toBe(
      "? a\n: # keep\n  \"y\": 2\n",
    );
  });

  it("keeps trailing comments on the header line for root and sequence replacements", () => {
    const root = applyTo(
      [file("/root.yaml", "old # keep\n")],
      "/root.yaml",
      [{ op: "replace", path: "", value: { a: 1, b: { c: 2 } } }],
    );
    expect(root.result.severity).toBe("applied");
    expect(root.ws.get("/root.yaml")?.content).toBe(
      "# keep\na: 1\nb:\n  c: 2\n",
    );

    const sequence = applyTo(
      [file("/seq.yaml", "items:\n  - old # keep\n  - keep\n")],
      "/seq.yaml",
      [
        {
          op: "replace",
          path: "/items/0",
          value: { name: "x", env: { A: "b" } },
        },
      ],
    );
    expect(sequence.result.severity).toBe("applied");
    expect(sequence.ws.get("/seq.yaml")?.content).toBe(
      "items:\n  - name: x # keep\n    env:\n      A: b\n  - keep\n",
    );
  });

  it("handles compact-prefix flow layouts and next-line scalar comments", () => {
    const compactAdd = applyTo(
      [file("/compact.yaml", "- a: { b: 1\n    }\n")],
      "/compact.yaml",
      [{ op: "add", path: "/0/a/c", value: { x: 1, y: 2 } }],
      { format: "yaml" },
    );
    expect(compactAdd.result.severity).toBe("applied");
    const compactAddOutput = compactAdd.ws.get("/compact.yaml")?.content ?? "";
    expect(compactAddOutput).toBe(
      "- a: { b: 1,\n    \"c\": {\n      \"x\": 1,\n      \"y\": 2\n    }\n    }\n",
    );
    expect(parseDocument(compactAddOutput, { prettyErrors: false }).errors).toHaveLength(0);

    const nestedCompactAdd = applyTo(
      [file("/nested.yaml", "- - [ old\n    ]\n")],
      "/nested.yaml",
      [{ op: "add", path: "/0/0/-", value: "x" }],
      { format: "yaml" },
    );
    expect(nestedCompactAdd.result.severity).toBe("applied");
    const nestedCompactAddOutput = nestedCompactAdd.ws.get("/nested.yaml")?.content ?? "";
    expect(nestedCompactAddOutput).toBe("- - [ old,\n    \"x\"\n    ]\n");
    expect(parseDocument(nestedCompactAddOutput, { prettyErrors: false }).errors).toHaveLength(0);

    const compactReplace = applyTo(
      [file("/compact.yaml", "- a: { b: 1\n    }\n")],
      "/compact.yaml",
      [{ op: "replace", path: "/0/a", value: { x: 1 } }],
      { format: "yaml" },
    );
    expect(compactReplace.result.severity).toBe("applied");
    const compactReplaceOutput = compactReplace.ws.get("/compact.yaml")?.content ?? "";
    expect(compactReplaceOutput).toBe("- a: {\n    \"x\": 1\n  }\n");
    expect(parseDocument(compactReplaceOutput, { prettyErrors: false }).errors).toHaveLength(0);

    const nestedCompactReplace = applyTo(
      [file("/nested.yaml", "- - [ old\n    ]\n")],
      "/nested.yaml",
      [{ op: "replace", path: "/0/0", value: [1, 2] }],
      { format: "yaml" },
    );
    expect(nestedCompactReplace.result.severity).toBe("applied");
    const nestedCompactReplaceOutput = nestedCompactReplace.ws.get("/nested.yaml")?.content ?? "";
    expect(nestedCompactReplaceOutput).toBe("- - [\n    1,\n    2\n  ]\n");
    expect(parseDocument(nestedCompactReplaceOutput, { prettyErrors: false }).errors).toHaveLength(0);

    const nextLine = applyTo(
      [file("/next.yaml", "a:\n  old # keep\nb: 2\n")],
      "/next.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(nextLine.result.severity).toBe("applied");
    expect(nextLine.ws.get("/next.yaml")?.content).toBe(
      "a: # keep\n  \"y\": 2\nb: 2\n",
    );

    const nextLineQuoted = applyTo(
      [file("/next.yaml", "a:\n  \"old # not comment\" # keep\nb: 2\n")],
      "/next.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(nextLineQuoted.result.severity).toBe("applied");
    expect(nextLineQuoted.ws.get("/next.yaml")?.content).toBe(
      "a: # keep\n  \"y\": 2\nb: 2\n",
    );

    const nextLineExplicit = applyTo(
      [file("/next.yaml", "? a\n:\n  old # keep\nb: 2\n")],
      "/next.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(nextLineExplicit.result.severity).toBe("applied");
    expect(nextLineExplicit.ws.get("/next.yaml")?.content).toBe(
      "? a\n: # keep\n  \"y\": 2\nb: 2\n",
    );

    const interveningComment = applyTo(
      [file("/next.yaml", "a:\n  # keep\n  old\n")],
      "/next.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(interveningComment.result.severity).toBe("error");
    expect(interveningComment.result.message).toContain("comment");
    expect(interveningComment.ws.get("/next.yaml")?.content).toBe(
      "a:\n  # keep\n  old\n",
    );
  });

  it("appends after null flow values followed by comments", () => {
    const variants = [
      {
        input: "{a: # keep\n}\n",
        expected: "{a: , # keep\n  \"b\": 2\n}\n",
      },
      {
        input: "{a: # keep\r\n}\r\n",
        expected: "{a: , # keep\r\n  \"b\": 2\r\n}\r\n",
      },
      {
        input: "{a: # keep\n}",
        expected: "{a: , # keep\n  \"b\": 2\n}",
      },
    ];
    for (const variant of variants) {
      const result = applyTo(
        [file("/flow.yaml", variant.input)],
        "/flow.yaml",
        [{ op: "add", path: "/b", value: 2 }],
        { format: "yaml" },
      );
      expect(result.result.severity).toBe("applied");
      const output = result.ws.get("/flow.yaml")?.content ?? "";
      expect(output).toBe(variant.expected);
      expect(parseDocument(output, { prettyErrors: false }).errors).toHaveLength(0);
    }

    const compact = applyTo(
      [file("/compact.yaml", "- a: { b: # keep\n    }\n")],
      "/compact.yaml",
      [{ op: "add", path: "/0/a/c", value: 2 }],
      { format: "yaml" },
    );
    expect(compact.result.severity).toBe("applied");
    const compactOutput = compact.ws.get("/compact.yaml")?.content ?? "";
    expect(compactOutput).toBe(
      "- a: { b: , # keep\n    \"c\": 2\n    }\n",
    );
    expect(parseDocument(compactOutput, { prettyErrors: false }).errors).toHaveLength(0);
  });

  it("preserves comments on flow sequence appends and CRLF comment headers", () => {
    const seqComment = applyTo(
      [file("/seq.yaml", "a: [\n  one # keep\n]\n")],
      "/seq.yaml",
      [{ op: "add", path: "/a/-", value: "two" }],
      { format: "yaml" },
    );
    expect(seqComment.result.severity).toBe("applied");
    const seqCommentOutput = seqComment.ws.get("/seq.yaml")?.content ?? "";
    expect(seqCommentOutput).toBe("a: [\n  one, # keep\n  \"two\"\n]\n");
    expect(parseDocument(seqCommentOutput, { prettyErrors: false }).errors).toHaveLength(0);

    const rootCrlf = applyTo(
      [file("/root.yaml", "old # keep\r\n")],
      "/root.yaml",
      [{ op: "replace", path: "", value: { a: 1 } }],
    );
    expect(rootCrlf.result.severity).toBe("applied");
    expect(rootCrlf.ws.get("/root.yaml")?.content).toBe("# keep\r\na: 1\r\n");

    const rootNoEol = applyTo(
      [file("/root.yaml", "old # keep")],
      "/root.yaml",
      [{ op: "replace", path: "", value: { a: 1 } }],
    );
    expect(rootNoEol.result.severity).toBe("applied");
    expect(rootNoEol.ws.get("/root.yaml")?.content).toBe("# keep\na: 1");

    const seqCrlf = applyTo(
      [file("/seq.yaml", "items:\r\n  - old # keep\r\n  - keep\r\n")],
      "/seq.yaml",
      [
        {
          op: "replace",
          path: "/items/0",
          value: { name: "x", env: { A: "b" } },
        },
      ],
    );
    expect(seqCrlf.result.severity).toBe("applied");
    expect(seqCrlf.ws.get("/seq.yaml")?.content).toBe(
      "items:\r\n  - name: x # keep\r\n    env:\r\n      A: b\r\n  - keep\r\n",
    );

    const seqNoEol = applyTo(
      [file("/seq.yaml", "items:\r\n  - old # keep")],
      "/seq.yaml",
      [
        {
          op: "replace",
          path: "/items/0",
          value: { name: "x", env: { A: "b" } },
        },
      ],
    );
    expect(seqNoEol.result.severity).toBe("applied");
    expect(seqNoEol.ws.get("/seq.yaml")?.content).toBe(
      "items:\r\n  - name: x # keep\r\n    env:\r\n      A: b",
    );
  });

  it("keeps flow YAML collections in flow style", () => {
    const { ws, result } = applyTo(
      [file("/config.yaml", "settings: {debug: false}\n")],
      "/config.yaml",
      [{ op: "add", path: "/settings/nested", value: { x: 1 } }],
    );
    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(
      "settings: {debug: false, \"nested\": {\"x\":1}}\n",
    );
  });

  it("supports flow YAML collections", () => {
    const content = `env: [A, "B", {x: 1}]
settings: {debug: false, level: info}
`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/env/0", value: "Z" },
      { op: "add", path: "/env/-", value: "C" },
      { op: "remove", path: "/env/1" },
      { op: "add", path: "/settings/verbose", value: true },
      { op: "remove", path: "/settings/debug" },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`env: ["Z", {x: 1}, "C"]
settings: {level: info, "verbose": true}
`);
  });

  it("preserves a comment after the last value when adding to a flow mapping", () => {
    const content = `settings: {\n  level: info # keep me\n}\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "add", path: "/settings/debug", value: true },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(
      `settings: {\n  level: info, # keep me\n  "debug": true\n}\n`,
    );
  });

  it("removes a key and replaces an empty block collection with an explicit empty collection", () => {
    const content = `spec:
  only: value
other:
  - one
`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "remove", path: "/spec/only" },
      { op: "remove", path: "/other/0" },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`spec: {}
other: []
`);
  });

  it("removes the first key of a mapping that starts on a sequence dash line", () => {
    const content = `containers:
  - name: api
    image: nginx
    args:
      - --foo
`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "remove", path: "/containers/0/name" },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`containers:
  - image: nginx
    args:
      - --foo
`);
  });

  it("replaces a block collection value with a scalar value", () => {
    const content = `spec:
  resources:
    limits:
      cpu: 1
      memory: 1Gi
  replicas: 2
`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/spec/resources", value: null },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`spec:
  resources: null
  replicas: 2
`);
  });

  it("patches only the selected document in multi-document YAML", () => {
    const content = `apiVersion: v1
kind: ConfigMap
data:
  value: first
---
apiVersion: v1
kind: ConfigMap
data:
  value: second
`;
    const { ws } = applyTo(
      [file("/manifests.yaml", content)],
      "/manifests.yaml",
      [{ op: "replace", path: "/data/value", value: "changed" }],
      { documentIndex: 1 },
    );

    expect(ws.get("/manifests.yaml")?.content).toBe(`apiVersion: v1
kind: ConfigMap
data:
  value: first
---
apiVersion: v1
kind: ConfigMap
data:
  value: changed
`);
  });

  it("requires documentIndex for multi-document YAML", () => {
    const content = `a: 1
---
a: 2
`;
    const failed = applyTo([file("/multi.yaml", content)], "/multi.yaml", [
      { op: "replace", path: "/a", value: 3 },
    ]);
    expect(failed.result.severity).toBe("error");
    expect(failed.result.message).toContain("documentIndex");

    const skipped = applyTo(
      [file("/multi.yaml", content)],
      "/multi.yaml",
      [{ op: "replace", path: "/a", value: 3 }],
      { onNoMatch: "skip" },
    );
    expect(skipped.result.severity).toBe("noop");
    expect(skipped.ws.get("/multi.yaml")?.content).toBe(content);
  });

  it("replaces an empty YAML scalar with a spaced value", () => {
    const content = `empty:
next: one
`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/empty", value: { enabled: true } },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`empty:
  enabled: true
next: one
`);
  });

  it("preserves CRLF line endings", () => {
    const content = 'spec:\r\n  replicas: 3\r\n';
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "add", path: "/spec/paused", value: true },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe('spec:\r\n  replicas: 3\r\n  paused: true\r\n');
  });

  it("rejects malformed YAML", () => {
    const content = "spec: [unclosed\n";
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/spec", value: 1 },
    ]);

    expect(result.severity).toBe("error");
    expect(ws.get("/config.yaml")?.content).toBe(content);
  });
});

describe("jsonPatch targeting and operation semantics", () => {
  it("fans out over pathPattern files and skips files without the target path", () => {
    const files = [
      file("/deploy/a.yaml", "spec:\n  replicas: 1\n"),
      file("/deploy/b.yaml", "metadata:\n  name: other\n"),
      file("/deploy/c.yml", "spec:\n  replicas: 2\n"),
    ];
    const definitionYaml = `
operations:
  - jsonPatch:
      pathPattern: "/deploy/**/*.yaml"
      onNoMatch: skip
      patches:
        - op: replace
          path: /spec/replicas
          value: 5
`;
    const parsed = parseDefinition(definitionYaml);
    expect(parsed.ok).toBe(true);

    const definition: BulkChangeDefinition = parsed.ok ? parsed.definition : {
      writeMode: "pullRequest",
      branch: null,
      commitMessage: "patch",
      pullRequest: {
        branchName: "patch",
        title: "patch",
        description: "",
        draft: false,
        autoMerge: false,
      },
      operations: [
        patchOperation(null, [{ op: "replace", path: "/spec/replicas", value: 5 }], {
          pathPattern: "/deploy/**/*.yaml",
          onNoMatch: "skip",
        }),
      ],
    };
    const target: RepoTarget = {
      projectId: "p",
      projectName: "Project",
      repositoryId: "r",
      repositoryName: "Repo",
      defaultBranch: "refs/heads/main",
    };
    const plan = planRepository(target, definition, { commit: "base", files }, "refs/heads/main", {
      limits: DEFAULT_LIMITS,
    }).plan;

    expect(plan.status).toBe("would-change");
    expect(plan.opResults[0].severity).toBe("applied");
    expect(plan.desired.map((change) => (change.kind === "rename" ? change.to : change.path))).toEqual([
      "/deploy/a.yaml",
    ]);
    expect(plan.warnings).toEqual([]);
  });

  it("reports missing files and binary files according to onNoMatch", () => {
    const missing = applyTo([], "/missing.json", [{ op: "replace", path: "/a", value: 1 }]);
    expect(missing.result.severity).toBe("error");
    const missingSkipped = applyTo([], "/missing.json", [{ op: "replace", path: "/a", value: 1 }], {
      onNoMatch: "skip",
    });
    expect(missingSkipped.result.severity).toBe("noop");

    const binary = applyTo([binaryFile("/config.json")], "/config.json", [
      { op: "replace", path: "/a", value: 1 },
    ]);
    expect(binary.result.severity).toBe("error");
    const binarySkipped = applyTo([binaryFile("/config.json")], "/config.json", [
      { op: "replace", path: "/a", value: 1 },
    ], { onNoMatch: "skip" });
    expect(binarySkipped.result.severity).toBe("noop");
  });

  it("uses an explicit format for files with another extension", () => {
    const content = `{"a": 1}\n`;
    const { ws, result } = applyTo(
      [file("/config.txt", content)],
      "/config.txt",
      [{ op: "replace", path: "/a", value: 2 }],
      { format: "json" },
    );
    expect(result.severity).toBe("applied");
    expect(ws.get("/config.txt")?.content).toBe(`{"a": 2}\n`);
  });

  it("skips or errors on unknown extensions when format is auto", () => {
    const content = "a: 1\n";
    const skipped = applyTo(
      [file("/config.txt", content)],
      "/config.txt",
      [{ op: "replace", path: "/a", value: 2 }],
      { onNoMatch: "skip" },
    );
    expect(skipped.result.severity).toBe("noop");

    const failed = applyTo([file("/config.txt", content)], "/config.txt", [
      { op: "replace", path: "/a", value: 2 },
    ]);
    expect(failed.result.severity).toBe("error");
  });

  it("is atomically skipped if a later patch operation fails", () => {
    const content = `a: 1\nb: 2\n`;
    const { ws, result } = applyTo(
      [file("/config.yaml", content)],
      "/config.yaml",
      [
        { op: "replace", path: "/a", value: 10 },
        { op: "remove", path: "/missing" },
      ],
      { onNoMatch: "skip" },
    );
    expect(result.severity).toBe("noop");
    expect(ws.get("/config.yaml")?.content).toBe(content);
  });

  it("rejects references to missing document indexes and the document root on remove", () => {
    const content = `a: 1\n`;
    const outOfRange = applyTo(
      [file("/config.yaml", content)],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: 2 }],
      { documentIndex: 1 },
    );
    expect(outOfRange.result.severity).toBe("error");

    const rootRemove = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "remove", path: "" },
    ]);
    expect(rootRemove.result.severity).toBe("error");
  });

  it("parses a jsonPatch definition and validates unknown keys", () => {
    const valid = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.yaml
      patches:
        - op: add
          path: /a
          value: 1
`);
    expect(valid.ok).toBe(true);

    const invalid = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.yaml
      patches:
        - op: add
          path: /a
          value: 1
          unexpected: true
`);
    expect(invalid.ok).toBe(false);
  });
});

describe("jsonPatch format preservation edge cases", () => {
  it("adds into empty multiline JSON containers", () => {
    const content = `{
  "object": {
  },
  "array": [
  ]
}
`;
    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "add", path: "/object/added", value: "yes" },
      { op: "add", path: "/array/0", value: 1 },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{
  "object": {
    "added": "yes"
  },
  "array": [
    1
  ]
}
`);
  });

  it("removes the only child of a multiline JSON container without collapsing its braces", () => {
    const content = `{
  "object": {
    "a": 1
  },
  "array": [
    1
  ]
}
`;
    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "remove", path: "/object/a" },
      { op: "remove", path: "/array/0" },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{
  "object": {
  },
  "array": [
  ]
}
`);
  });

  it("edits inline JSON objects and arrays", () => {
    const content = `{"a": 1, "b": [1, 2, 3], "c": {"x": true}}
`;
    const { ws } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "add", path: "/b/1", value: 9 },
      { op: "remove", path: "/c/x" },
      { op: "add", path: "/d", value: "new" },
    ]);

    expect(ws.get("/config.json")?.content).toBe(`{"a": 1, "b": [1, 9, 2, 3], "c": {}, "d": "new"}
`);
  });

  it("rejects duplicate JSON object keys and comments", () => {
    const duplicate = applyTo([file("/config.json", `{"a": 1, "a": 2}\n`)], "/config.json", [
      { op: "replace", path: "/a", value: 3 },
    ]);
    expect(duplicate.result.severity).toBe("error");
    expect(duplicate.result.message).toContain("duplicate");

    const commented = applyTo([file("/config.json", `// note\n{"a": 1}\n`)], "/config.json", [
      { op: "replace", path: "/a", value: 2 },
    ]);
    expect(commented.result.severity).toBe("error");
    expect(commented.result.message).toContain("Invalid JSON");
  });

  it("reports invalid array indexes and move-into-child conflicts", () => {
    const content = `{"items": [1, 2], "point": {"x": 1}}\n`;
    const badIndex = applyTo([file("/config.json", content)], "/config.json", [
      { op: "replace", path: "/items/01", value: 3 },
    ]);
    expect(badIndex.result.severity).toBe("error");

    const moveIntoChild = applyTo([file("/config.json", content)], "/config.json", [
      { op: "move", from: "/point", path: "/point/x" },
    ]);
    expect(moveIntoChild.result.severity).toBe("error");
    expect(moveIntoChild.result.message).toContain("own child");
  });

  it("adds a YAML mapping key without adding a trailing newline to a file that had none", () => {
    const content = `spec:\n  replicas: 1`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "add", path: "/spec/paused", value: true },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`spec:\n  replicas: 1\n  paused: true`);
  });

  it("replaces a YAML block scalar without joining the next line", () => {
    const content = `data:\n  script: |\n    echo one\n    echo two\n  other: value\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/data/script", value: "echo changed" },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(`data:\n  script: "echo changed"\n  other: value\n`);
  });

  it("replaces a block collection with an object using inline YAML flow style", () => {
    const content = `spec:\n  resources:\n    limits:\n      cpu: 1\n  replicas: 2\n`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/spec/resources", value: { requests: { cpu: "500m" } } },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(
      `spec:\n  resources:\n    requests:\n      cpu: 500m\n  replicas: 2\n`,
    );
  });

  it("removes the only key of a mapping that is a sequence item", () => {
    const content = `containers:\n  - name: api\n  - name: web\n    image: nginx\n`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "remove", path: "/containers/0/name" },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`containers:\n  - {}\n  - name: web\n    image: nginx\n`);
  });

  it("replaces a block mapping sequence item with a scalar", () => {
    const content = `containers:\n  - name: api\n    image: nginx\n  - name: web\n`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/containers/0", value: "removed" },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(`containers:\n  - removed\n  - name: web\n`);
  });

  it("adds, inserts and removes items in nested block sequences", () => {
    const content = `matrix:\n  - - a\n    - b\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "add", path: "/matrix/0/0", value: "x" },
      { op: "add", path: "/matrix/0/-", value: "c" },
      { op: "remove", path: "/matrix/0/1" },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(`matrix:\n  - - x\n    - b\n    - c\n`);
  });

  it("removes the first item of a nested block sequence on the outer dash line", () => {
    const content = `matrix:\n  - - a\n    - b\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "remove", path: "/matrix/0/0" },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(`matrix:\n  - - b\n`);
  });

  it("handles null and boolean YAML scalars and preserves plain scalar quoting", () => {
    const content = `enabled: false\nempty: null\nname: "quoted"\nflag: 'single'\n`;
    const { ws } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/enabled", value: true },
      { op: "replace", path: "/empty", value: "now set" },
      { op: "replace", path: "/name", value: "still quoted" },
      { op: "replace", path: "/flag", value: "also single" },
    ]);

    expect(ws.get("/config.yaml")?.content).toBe(
      `enabled: true\nempty: now set\nname: "still quoted"\nflag: 'also single'\n`,
    );
  });

  it("patches a later multi-document YAML block without reformatting earlier documents", () => {
    const content = `# first document\nname: first\nitems:\n  - a\n---\n# second document\nname: second\nitems:\n  - b\n`;
    const { ws } = applyTo(
      [file("/multi.yaml", content)],
      "/multi.yaml",
      [{ op: "replace", path: "/name", value: "updated" }],
      { documentIndex: 1 },
    );

    expect(ws.get("/multi.yaml")?.content).toBe(
      `# first document\nname: first\nitems:\n  - a\n---\n# second document\nname: updated\nitems:\n  - b\n`,
    );
  });

  it("does not mutate the file when onNoMatch is skip and a test fails midway", () => {
    const content = `a: 1\nb: 2\n`;
    const { ws, result } = applyTo(
      [file("/config.yaml", content)],
      "/config.yaml",
      [
        { op: "replace", path: "/a", value: 9 },
        { op: "test", path: "/b", value: 99 },
      ],
      { onNoMatch: "skip" },
    );

    expect(result.severity).toBe("noop");
    expect(ws.get("/config.yaml")?.content).toBe(content);
  });

  it("rejects modifying an anchored YAML value but allows unrelated edits alongside aliases", () => {
    const content = `base: &base\n  x: 1\ncopy: *base\nother: value\n`;
    const anchored = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/base/x", value: 2 },
    ]);
    expect(anchored.result.severity).toBe("error");
    expect(anchored.result.message).toContain("anchor");
    expect(anchored.ws.get("/config.yaml")?.content).toBe(content);

    const unrelated = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/other", value: "changed" },
    ]);
    expect(unrelated.result.severity).toBe("applied");
    expect(unrelated.ws.get("/config.yaml")?.content).toBe(
      `base: &base\n  x: 1\ncopy: *base\nother: changed\n`,
    );
  });

  it("preserves a UTF-8 BOM when patching JSON", () => {
    const content = "\uFEFF{\n  \"a\": 1\n}\n";
    const { ws, result } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "replace", path: "/a", value: 2 },
      { op: "add", path: "/b", value: true },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.json")?.content).toBe("\uFEFF{\n  \"a\": 2,\n  \"b\": true\n}\n");
  });

  it("quotes YAML special-float strings and keys instead of emitting typed YAML floats", () => {
    const content = `a: x\nb: y\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/a", value: ".inf" },
      { op: "replace", path: "/b", value: "+.NaN" },
      { op: "add", path: "/.inf", value: ".INF" },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(
      `a: ".inf"\nb: "+.NaN"\n".inf": ".INF"\n`,
    );
  });

  it("adds a key to explicit-key YAML mappings with the correct indentation", () => {
    const root = applyTo([file("/root.yaml", `? complex\n: value\n`)], "/root.yaml", [
      { op: "add", path: "/other", value: 2 },
    ]);
    expect(root.result.severity).toBe("applied");
    expect(root.ws.get("/root.yaml")?.content).toBe(`? complex\n: value\nother: 2\n`);

    const nested = applyTo([file("/nested.yaml", `spec:\n  ? complex\n  : value\n`)], "/nested.yaml", [
      { op: "add", path: "/spec/other", value: 2 },
    ]);
    expect(nested.result.severity).toBe("applied");
    expect(nested.ws.get("/nested.yaml")?.content).toBe(
      `spec:\n  ? complex\n  : value\n  other: 2\n`,
    );
  });

  it("rejects editing explicitly tagged YAML values with a clear error", () => {
    const content = `n: !!str 123\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "/n", value: 456 },
    ]);

    expect(result.severity).toBe("error");
    expect(result.message).toContain("tagged");
    expect(ws.get("/config.yaml")?.content).toBe(content);
  });
});

describe("jsonPatch review regressions", () => {
  it("removes the last multiline JSON child and its preceding comma cleanly", () => {
    const content = `{
  "a": 1,
  "b": 2,
  "items": [
    1,
    2
  ]
}
`;
    const { ws, result } = applyTo([file("/config.json", content)], "/config.json", [
      { op: "remove", path: "/b" },
      { op: "remove", path: "/items/1" },
    ]);

    expect(result.severity).toBe("applied");
    expect(ws.get("/config.json")?.content).toBe(`{
  "a": 1,
  "items": [
    1
  ]
}
`);
  });

  it("rejects copy and move of numbers that would lose precision", () => {
    const json = `{"big": 9007199254740993, "dst": null}\n`;
    const jsonCopy = applyTo([file("/config.json", json)], "/config.json", [
      { op: "copy", from: "/big", path: "/dst" },
    ]);
    expect(jsonCopy.result.severity).toBe("error");
    expect(jsonCopy.result.message).toContain("cannot be represented exactly");
    expect(jsonCopy.ws.get("/config.json")?.content).toBe(json);

    const yaml = `dec: 0.12345678901234567890\ndst: null\n`;
    const yamlMove = applyTo([file("/config.yaml", yaml)], "/config.yaml", [
      { op: "move", from: "/dec", path: "/dst" },
    ]);
    expect(yamlMove.result.severity).toBe("error");
    expect(yamlMove.result.message).toContain("cannot be represented exactly");
    expect(yamlMove.ws.get("/config.yaml")?.content).toBe(yaml);
  });

  it("preserves integer-like key order when copying JSON and YAML objects", () => {
    const json = `{"source":{"2":"b","1":"a","x":0},"copy":null}\n`;
    const jsonCopy = applyTo([file("/config.json", json)], "/config.json", [
      { op: "copy", from: "/source", path: "/copy" },
    ]);
    expect(jsonCopy.result.severity).toBe("applied");
    expect(jsonCopy.ws.get("/config.json")?.content).toBe(
      `{"source":{"2":"b","1":"a","x":0},"copy":{"2":"b","1":"a","x":0}}\n`,
    );

    const yaml = `source:\n  "2": b\n  "1": a\n  x: 0\ncopy: null\n`;
    const yamlCopy = applyTo([file("/config.yaml", yaml)], "/config.yaml", [
      { op: "copy", from: "/source", path: "/copy" },
    ]);
    expect(yamlCopy.result.severity).toBe("applied");
    expect(yamlCopy.ws.get("/config.yaml")?.content).toBe(
      `source:\n  "2": b\n  "1": a\n  x: 0\ncopy:\n  "2": b\n  "1": a\n  x: 0\n`,
    );
  });

  it("preserves definition key order for objects with integer-like keys", () => {
    const parsed = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.json
      patches:
        - op: add
          path: /added
          value:
            "2": b
            "1": a
            x: 0
`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const ws = VirtualWorkspace.fromBaseFiles([file("/config.json", "{}\n")]);
    const result = applyOperation(ws, parsed.definition.operations[0], 0, context);
    expect(result.severity).toBe("applied");
    expect(ws.get("/config.json")?.content).toBe(`{"added": {"2":"b","1":"a","x":0}}\n`);
  });

  it("treats moving a value onto itself as a no-op", () => {
    const json = `{"a":1,"b":{"2":"x","1":"y"}}\n`;
    const jsonMove = applyTo([file("/config.json", json)], "/config.json", [
      { op: "move", from: "/b", path: "/b" },
    ]);
    expect(jsonMove.result.severity).toBe("noop");
    expect(jsonMove.ws.get("/config.json")?.content).toBe(json);

    const yaml = `a: 1\nb:\n  "2": x\n  "1": y\n`;
    const yamlMove = applyTo([file("/config.yaml", yaml)], "/config.yaml", [
      { op: "move", from: "/b", path: "/b" },
    ]);
    expect(yamlMove.result.severity).toBe("noop");
    expect(yamlMove.ws.get("/config.yaml")?.content).toBe(yaml);
  });

  it("rejects YAML key collisions and non-scalar mapping keys", () => {
    const collision = `true: first\n"true": second\nother: x\n`;
    const collisionResult = applyTo([file("/config.yaml", collision)], "/config.yaml", [
      { op: "replace", path: "/true", value: "third" },
    ]);
    expect(collisionResult.result.severity).toBe("error");
    expect(collisionResult.result.message).toContain("distinct keys");
    expect(collisionResult.ws.get("/config.yaml")?.content).toBe(collision);

    const complexKey = `? [a, b]\n: old\nother: x\n`;
    const complexResult = applyTo([file("/config.yaml", complexKey)], "/config.yaml", [
      { op: "replace", path: "/other", value: "new" },
    ]);
    expect(complexResult.result.severity).toBe("error");
    expect(complexResult.result.message).toContain("non-scalar keys");
    expect(complexResult.ws.get("/config.yaml")?.content).toBe(complexKey);
  });

  it("rejects removing YAML mapping keys with anchors cleanly", () => {
    const block = `containers:\n  - &key name: api\n    image: nginx\n`;
    const blockResult = applyTo([file("/block.yaml", block)], "/block.yaml", [
      { op: "remove", path: "/containers/0/name" },
    ]);
    expect(blockResult.result.severity).toBe("error");
    expect(blockResult.result.message).toContain("anchor");
    expect(blockResult.ws.get("/block.yaml")?.content).toBe(block);

    const flow = `a: {&key x: 1, y: 2}\n`;
    const flowResult = applyTo([file("/flow.yaml", flow)], "/flow.yaml", [
      { op: "remove", path: "/a/x" },
    ]);
    expect(flowResult.result.severity).toBe("error");
    expect(flowResult.result.message).toContain("anchor");
    expect(flowResult.ws.get("/flow.yaml")?.content).toBe(flow);
  });

  it("adds a key next to an anchored mapping key without disturbing it", () => {
    const content = `containers:\n  - &key name: api\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "add", path: "/containers/0/paused", value: true },
    ]);
    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(
      `containers:\n  - &key name: api\n    paused: true\n`,
    );
  });

  it("allows copying YAML numbers with exact alternate integer syntax", () => {
    const content = `hex: 0x10\ndst: null\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "copy", from: "/hex", path: "/dst" },
    ]);
    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(`hex: 0x10\ndst: 16\n`);
  });

  it("quotes root-level YAML document markers as strings", () => {
    const content = `old: value\n`;
    const { ws, result } = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "replace", path: "", value: "..." },
    ]);
    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(`"..."\n`);
  });
});

describe("jsonPatch round 3 regressions", () => {
  it("rejects definition values containing numbers that lose precision", () => {
    const definitions = [
      `operations:\n  - jsonPatch:\n      path: /config.json\n      patches:\n        - op: add\n          path: /n\n          value: 9007199254740993\n`,
      `operations:\n  - jsonPatch:\n      path: /config.yaml\n      patches:\n        - op: replace\n          path: /n\n          value: 0.12345678901234567890\n`,
      `operations:\n  - jsonPatch:\n      path: /config.json\n      patches:\n        - op: test\n          path: /nested/n\n          value:\n            - 1\n            - 9007199254740993\n`,
    ];
    for (const definition of definitions) {
      const result = parseDefinition(definition);
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.issues.join(" ")).toContain("cannot be represented exactly");
      expect(result.operationCount).toBe(1);
    }
  });

  it("rejects key collisions and complex keys inside definition values", () => {
    const collision = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.json
      patches:
        - op: add
          path: /obj
          value:
            true: first
            "true": second
`);
    expect(collision.ok).toBe(false);
    if (collision.ok) {
      return;
    }
    expect(collision.issues.join(" ")).toContain("distinct keys");

    const complex = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.json
      patches:
        - op: add
          path: /obj
          value:
            ? [a, b]
            : first
`);
    expect(complex.ok).toBe(false);
    if (complex.ok) {
      return;
    }
    expect(complex.issues.join(" ")).toContain("scalar");
  });

  it("compares JSON test guards against exact source number tokens", () => {
    const content = `{"n":9007199254740993,"nested":{"v":[1,9007199254740992],"bad":9007199254740993}}\n`;
    const direct = applyTo([file("/config.json", content)], "/config.json", [
      { op: "test", path: "/n", value: 9007199254740992 },
    ]);
    expect(direct.result.severity).toBe("error");
    expect(direct.result.message).toContain("test failed");
    expect(direct.ws.get("/config.json")?.content).toBe(content);

    const nestedBad = applyTo([file("/config.json", content)], "/config.json", [
      { op: "test", path: "/nested/bad", value: 9007199254740992 },
    ]);
    expect(nestedBad.result.severity).toBe("error");
    expect(nestedBad.result.message).toContain("test failed");
    expect(nestedBad.ws.get("/config.json")?.content).toBe(content);

    const exact = applyTo([file("/config.json", content)], "/config.json", [
      { op: "test", path: "/nested/v/1", value: 9007199254740992 },
      { op: "replace", path: "/nested/v/0", value: 2 },
    ]);
    expect(exact.result.severity).toBe("applied");
  });

  it("compares YAML test guards against exact source number tokens", () => {
    const content = `n: 9007199254740993\nnested:\n  v:\n    - 1\n    - 9007199254740992\n  bad: 9007199254740993\n`;
    const direct = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "test", path: "/n", value: 9007199254740992 },
    ]);
    expect(direct.result.severity).toBe("error");
    expect(direct.result.message).toContain("test failed");
    expect(direct.ws.get("/config.yaml")?.content).toBe(content);

    const nestedBad = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "test", path: "/nested/bad", value: 9007199254740992 },
    ]);
    expect(nestedBad.result.severity).toBe("error");
    expect(nestedBad.result.message).toContain("test failed");
    expect(nestedBad.ws.get("/config.yaml")?.content).toBe(content);

    const exact = applyTo([file("/config.yaml", content)], "/config.yaml", [
      { op: "test", path: "/nested/v/1", value: 9007199254740992 },
      { op: "replace", path: "/nested/v/0", value: 2 },
    ]);
    expect(exact.result.severity).toBe("applied");
  });

  it("rejects YAML edits adjacent to anchored or tagged nodes", () => {
    const cases: Array<{ name: string; content: string; patch: JsonPatchEdit; marker: string }> = [
      {
        name: "flow map before anchor",
        content: `a: {x: 1, &anc y: 2, z: 3}\n`,
        patch: { op: "remove", path: "/a/x" },
        marker: "anchor",
      },
      {
        name: "flow map middle before anchor",
        content: `a: {x: 1, y: 2, &anc z: 3}\n`,
        patch: { op: "remove", path: "/a/y" },
        marker: "anchor",
      },
      {
        name: "flow seq before anchor",
        content: `a: [x, &anc y, z]\n`,
        patch: { op: "remove", path: "/a/0" },
        marker: "anchor",
      },
      {
        name: "flow seq insert before anchor",
        content: `a: [x, &anc y]\n`,
        patch: { op: "add", path: "/a/1", value: "new" },
        marker: "anchor",
      },
      {
        name: "flow map before tag",
        content: `a: {x: 1, !!str y: 2, z: 3}\n`,
        patch: { op: "remove", path: "/a/x" },
        marker: "tagged",
      },
      {
        name: "nested block seq insert before anchor",
        content: `matrix:\n  - - &anc a\n    - b\n`,
        patch: { op: "add", path: "/matrix/0/0", value: "x" },
        marker: "anchor",
      },
      {
        name: "block map before anchor",
        content: `- x: 1\n  &anc y: 2\n`,
        patch: { op: "remove", path: "/0/x" },
        marker: "anchor",
      },
      {
        name: "block map before tag",
        content: `- x: 1\n  !!str y: 2\n`,
        patch: { op: "remove", path: "/0/x" },
        marker: "tagged",
      },
      {
        name: "block seq before anchor",
        content: `- - x\n  - &anc y\n`,
        patch: { op: "remove", path: "/0/0" },
        marker: "anchor",
      },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        testCase.patch,
      ]);
      expect(result.severity).toBe("error");
      expect(result.message).toContain(testCase.marker);
      expect(ws.get("/config.yaml")?.content).toBe(testCase.content);
    }
  });

  it("treats same-location JSON copy as a no-op for root and object members, but duplicates array items", () => {
    const rootContent = `{\n  "a": 1,\n  "b": 2\n}\n`;
    const rootCopy = applyTo([file("/root.json", rootContent)], "/root.json", [
      { op: "copy", from: "", path: "" },
    ]);
    expect(rootCopy.result.severity).toBe("noop");
    expect(rootCopy.ws.get("/root.json")?.content).toBe(rootContent);

    const objectContent = `{"a":{"2":"b","1":"a"},"b":2}\n`;
    const objectCopy = applyTo([file("/object.json", objectContent)], "/object.json", [
      { op: "copy", from: "/a", path: "/a" },
    ]);
    expect(objectCopy.result.severity).toBe("noop");
    expect(objectCopy.ws.get("/object.json")?.content).toBe(objectContent);

    const arrayContent = `{\n  "items": [\n    1,\n    2\n  ]\n}\n`;
    const arrayCopy = applyTo([file("/array.json", arrayContent)], "/array.json", [
      { op: "copy", from: "/items/1", path: "/items/1" },
    ]);
    expect(arrayCopy.result.severity).toBe("applied");
    expect(arrayCopy.ws.get("/array.json")?.content).toBe(`{
  "items": [
    1,
    2,
    2
  ]
}
`);
  });

  it("treats same-location YAML copy as a no-op for root and object members, but duplicates array items", () => {
    const rootContent = `a: 1\nb: 2\n`;
    const rootCopy = applyTo([file("/root.yaml", rootContent)], "/root.yaml", [
      { op: "copy", from: "", path: "" },
    ]);
    expect(rootCopy.result.severity).toBe("noop");
    expect(rootCopy.ws.get("/root.yaml")?.content).toBe(rootContent);

    const objectContent = `a:\n  x: 1\n  y: 2\nb: 2\n`;
    const objectCopy = applyTo([file("/object.yaml", objectContent)], "/object.yaml", [
      { op: "copy", from: "/a", path: "/a" },
    ]);
    expect(objectCopy.result.severity).toBe("noop");
    expect(objectCopy.ws.get("/object.yaml")?.content).toBe(objectContent);

    const arrayContent = `items:\n  - 1\n  - 2\n`;
    const arrayCopy = applyTo([file("/array.yaml", arrayContent)], "/array.yaml", [
      { op: "copy", from: "/items/1", path: "/items/1" },
    ]);
    expect(arrayCopy.result.severity).toBe("applied");
    expect(arrayCopy.ws.get("/array.yaml")?.content).toBe(`items:\n  - 1\n  - 2\n  - 2\n`);
  });
});

describe("jsonPatch round 4 regressions", () => {
  it("rejects YAML removals that would delete inter-entry comments", () => {
    const cases: Array<{ content: string; patch: JsonPatchEdit }> = [
      { content: `a: [x, # keep\n y]\n`, patch: { op: "remove", path: "/a/0" } },
      { content: `a: {x: 1, y: 2, # keep\n z: 3}\n`, patch: { op: "remove", path: "/a/y" } },
      { content: `- x: 1\n  # keep\n  y: 2\n`, patch: { op: "remove", path: "/0/x" } },
      { content: `- - x\n  # keep\n  - y\n`, patch: { op: "remove", path: "/0/0" } },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        testCase.patch,
      ]);
      expect(result.severity).toBe("error");
      expect(result.message).toContain("comment");
      expect(ws.get("/config.yaml")?.content).toBe(testCase.content);
    }
  });

  it("accepts YAML trailing-dot floats in definitions, tests, copy and move", () => {
    for (const value of ["1.", "1.e2", "1.e+2"]) {
      const definition = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.yaml
      patches:
        - op: replace
          path: /v
          value: ${value}
`);
      expect(definition.ok).toBe(true);
    }
    const parsed = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.yaml
      patches:
        - op: add
          path: /v
          value: 1.
`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.definition.operations[0]).toMatchObject({
      patches: [{ op: "add", path: "/v", value: 1 }],
    });

    const exactTest = applyTo([file("/config.yaml", `v: 1.\ndst: null\n`)], "/config.yaml", [
      { op: "test", path: "/v", value: 1 },
    ]);
    expect(exactTest.result.severity).toBe("noop");

    const copied = applyTo([file("/config.yaml", `v: 1.\ndst: null\n`)], "/config.yaml", [
      { op: "copy", from: "/v", path: "/dst" },
    ]);
    expect(copied.result.severity).toBe("applied");
    expect(copied.ws.get("/config.yaml")?.content).toBe(`v: 1.\ndst: 1\n`);

    const moved = applyTo([file("/config.yaml", `v: 1.e2\ndst: null\n`)], "/config.yaml", [
      { op: "move", from: "/v", path: "/dst" },
    ]);
    expect(moved.result.severity).toBe("applied");
    expect(moved.ws.get("/config.yaml")?.content).toBe(`dst: 100\n`);
  });

  it("resolves YAML aliases in test operations with exact number comparison", () => {
    const scalar = applyTo([file("/scalar.yaml", `base: &b 1\ncopy: *b\n`)], "/scalar.yaml", [
      { op: "test", path: "/copy", value: 1 },
    ]);
    expect(scalar.result.severity).toBe("noop");

    const collection = applyTo(
      [file("/collection.yaml", `base: &b {x: 1, nested: [2]}\ncopy: *b\n`)],
      "/collection.yaml",
      [{ op: "test", path: "/copy", value: { x: 1, nested: [2] } }],
    );
    expect(collection.result.severity).toBe("noop");

    const mismatch = applyTo(
      [file("/mismatch.yaml", `base: &b 9007199254740993\ncopy: *b\n`)],
      "/mismatch.yaml",
      [{ op: "test", path: "/copy", value: 9007199254740992 }],
    );
    expect(mismatch.result.severity).toBe("error");
    expect(mismatch.result.message).toContain("test failed");

    const nestedAlias = applyTo(
      [file("/nested.yaml", `base: &b 9007199254740992\ncopy: *b\n`)],
      "/nested.yaml",
      [
        {
          op: "test",
          path: "",
          value: { base: 9007199254740992, copy: 9007199254740992 },
        },
      ],
    );
    expect(nestedAlias.result.severity).toBe("noop");
  });

  it("removes an explicit-key entry from a mapping on a sequence dash line", () => {
    const singleNext = applyTo(
      [file("/config.yaml", `- ? complex\n  : value\n  other: x\n`)],
      "/config.yaml",
      [{ op: "remove", path: "/0/complex" }],
    );
    expect(singleNext.result.severity).toBe("applied");
    expect(singleNext.ws.get("/config.yaml")?.content).toBe(`- other: x\n`);

    const explicitNext = applyTo(
      [file("/config.yaml", `- ? complex\n  : value\n  ? other\n  : y\n`)],
      "/config.yaml",
      [{ op: "remove", path: "/0/complex" }],
    );
    expect(explicitNext.result.severity).toBe("applied");
    expect(explicitNext.ws.get("/config.yaml")?.content).toBe(`- ? other\n  : y\n`);
  });

  it("preserves multiline JSON containers when removing children with CRLF line endings", () => {
    const nestedContent = `{\r\n  "object": {\r\n    "a": 1\r\n  },\r\n  "array": [\r\n    1\r\n  ]\r\n}\r\n`;
    const nested = applyTo(
      [file("/nested.json", nestedContent)],
      "/nested.json",
      [
        { op: "remove", path: "/object/a" },
        { op: "remove", path: "/array/0" },
      ],
    );
    expect(nested.result.severity).toBe("applied");
    expect(nested.ws.get("/nested.json")?.content).toBe(
      `{\r\n  "object": {\r\n  },\r\n  "array": [\r\n  ]\r\n}\r\n`,
    );

    const rootObjectContent = `{\r\n  "a": 1\r\n}\r\n`;
    const rootObject = applyTo(
      [file("/root-object.json", rootObjectContent)],
      "/root-object.json",
      [{ op: "remove", path: "/a" }],
    );
    expect(rootObject.result.severity).toBe("applied");
    expect(rootObject.ws.get("/root-object.json")?.content).toBe(`{\r\n}\r\n`);

    const rootArrayContent = `[\r\n  1\r\n]\r\n`;
    const rootArray = applyTo(
      [file("/root-array.json", rootArrayContent)],
      "/root-array.json",
      [{ op: "remove", path: "/0" }],
    );
    expect(rootArray.result.severity).toBe("applied");
    expect(rootArray.ws.get("/root-array.json")?.content).toBe(`[\r\n]\r\n`);
  });
});

describe("jsonPatch round 5 regressions", () => {
  it("rejects removing the only entry of a collection when standalone comments would be lost", () => {
    const cases: Array<{ content: string; patch: JsonPatchEdit }> = [
      { content: `a: {\n  # keep\n  x: 1\n}\n`, patch: { op: "remove", path: "/a/x" } },
      { content: `a:\n  # keep\n  x: 1\n`, patch: { op: "remove", path: "/a/x" } },
      { content: `a: [\n  # keep\n  x\n]\n`, patch: { op: "remove", path: "/a/0" } },
      { content: `a:\n  # keep\n  - x\n`, patch: { op: "remove", path: "/a/0" } },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        testCase.patch,
      ]);
      expect(result.severity).toBe("error");
      expect(result.message).toContain("comment");
      expect(ws.get("/config.yaml")?.content).toBe(testCase.content);
    }
  });

  it("uses YAML token information to distinguish comments from plain scalar quotes and block scalar text", () => {
    const apostrophe = applyTo(
      [file("/apostrophe.yaml", `a: {x: 1, y: it's, # keep\n  z: 3}\n`)],
      "/apostrophe.yaml",
      [{ op: "remove", path: "/a/y" }],
    );
    expect(apostrophe.result.severity).toBe("error");
    expect(apostrophe.result.message).toContain("comment");
    expect(apostrophe.ws.get("/apostrophe.yaml")?.content).toBe(
      `a: {x: 1, y: it's, # keep\n  z: 3}\n`,
    );

    const doubleQuote = applyTo(
      [file("/quote.yaml", `a: [x, y"q, # keep\n  z]\n`)],
      "/quote.yaml",
      [{ op: "remove", path: "/a/1" }],
    );
    expect(doubleQuote.result.severity).toBe("error");
    expect(doubleQuote.result.message).toContain("comment");
    expect(doubleQuote.ws.get("/quote.yaml")?.content).toBe(`a: [x, y"q, # keep\n  z]\n`);

    const blockScalar = applyTo(
      [file("/block.yaml", `- x: |\n    # scalar text\n  y: 2\n`)],
      "/block.yaml",
      [{ op: "remove", path: "/0/x" }],
    );
    expect(blockScalar.result.severity).toBe("applied");
    expect(blockScalar.ws.get("/block.yaml")?.content).toBe(`- y: 2\n`);
  });

  it("resolves intermediate and nested YAML aliases while testing paths", () => {
    const mapAlias = applyTo(
      [file("/map.yaml", `base: &b {x: 1}\ncopy: *b\n`)],
      "/map.yaml",
      [{ op: "test", path: "/copy/x", value: 1 }],
    );
    expect(mapAlias.result.severity).toBe("noop");

    const seqAlias = applyTo(
      [file("/seq.yaml", `items: &i [1, 2]\ncopy: *i\n`)],
      "/seq.yaml",
      [{ op: "test", path: "/copy/1", value: 2 }],
    );
    expect(seqAlias.result.severity).toBe("noop");

    const nestedPathAlias = applyTo(
      [file("/nested-path.yaml", `base: &b {x: 1}\nouter:\n  copy: *b\n`)],
      "/nested-path.yaml",
      [{ op: "test", path: "/outer/copy/x", value: 1 }],
    );
    expect(nestedPathAlias.result.severity).toBe("noop");

    const nestedAliasCollection = applyTo(
      [file("/nested-collection.yaml", `x: &x 1\nbase: &b {y: *x}\ncopy: *b\n`)],
      "/nested-collection.yaml",
      [{ op: "test", path: "/copy", value: { y: 1 } }],
    );
    expect(nestedAliasCollection.result.severity).toBe("noop");
  });

  it("refuses explicit-key removal on a sequence dash line when it would move an inter-entry comment", () => {
    const implicitNext = `- ? complex\n  : value\n  # keep\n  other: x\n`;
    const implicitResult = applyTo(
      [file("/implicit.yaml", implicitNext)],
      "/implicit.yaml",
      [{ op: "remove", path: "/0/complex" }],
    );
    expect(implicitResult.result.severity).toBe("error");
    expect(implicitResult.result.message).toContain("comment");
    expect(implicitResult.ws.get("/implicit.yaml")?.content).toBe(implicitNext);

    const explicitNext = `- ? complex\n  : value\n  # keep\n  ? other\n  : y\n`;
    const explicitResult = applyTo(
      [file("/explicit.yaml", explicitNext)],
      "/explicit.yaml",
      [{ op: "remove", path: "/0/complex" }],
    );
    expect(explicitResult.result.severity).toBe("error");
    expect(explicitResult.result.message).toContain("comment");
    expect(explicitResult.ws.get("/explicit.yaml")?.content).toBe(explicitNext);
  });
});

describe("jsonPatch round 6 regressions", () => {
  it("rejects replacing or adding over block and flow collections that contain comments", () => {
    const cases: Array<{ content: string; patch: JsonPatchEdit }> = [
      {
        content: `a:\n  # keep\n  x: 1\nother: ok\n`,
        patch: { op: "replace", path: "/a", value: { y: 2 } },
      },
      {
        content: `a:\n  # keep\n  x: 1\nother: ok\n`,
        patch: { op: "add", path: "/a", value: { y: 2 } },
      },
      {
        content: `a:\n  # keep\n  - x\nother: ok\n`,
        patch: { op: "replace", path: "/a", value: [2] },
      },
      {
        content: `outer:\n  a:\n    # keep\n    x: 1\n`,
        patch: { op: "replace", path: "/outer/a", value: { y: 2 } },
      },
      {
        content: `a: {\n  # keep\n  x: 1\n}\n`,
        patch: { op: "replace", path: "/a", value: { y: 2 } },
      },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        testCase.patch,
      ]);
      expect(result.severity).toBe("error");
      expect(result.message).toContain("comment");
      expect(ws.get("/config.yaml")?.content).toBe(testCase.content);
    }
  });

  it("preserves block scalar header comments and CRLF when replacing scalars", () => {
    const literal = applyTo(
      [file("/literal.yaml", `a: | # keep\n  text\nb: ok\n`)],
      "/literal.yaml",
      [{ op: "replace", path: "/a", value: "new" }],
    );
    expect(literal.result.severity).toBe("applied");
    expect(literal.ws.get("/literal.yaml")?.content).toBe(`a: "new" # keep\nb: ok\n`);

    const folded = applyTo(
      [file("/folded.yaml", `a: > # keep\n  text\nb: ok\n`)],
      "/folded.yaml",
      [{ op: "replace", path: "/a", value: "new" }],
    );
    expect(folded.result.severity).toBe("applied");
    expect(folded.ws.get("/folded.yaml")?.content).toBe(`a: "new" # keep\nb: ok\n`);

    const root = applyTo([file("/root.yaml", `| # keep\n  text\n`)], "/root.yaml", [
      { op: "replace", path: "", value: "new" },
    ]);
    expect(root.result.severity).toBe("applied");
    expect(root.ws.get("/root.yaml")?.content).toBe(`"new" # keep\n`);

    const crlf = applyTo(
      [file("/crlf.yaml", `a: | # keep\r\n  text\r\nb: ok\r\n`)],
      "/crlf.yaml",
      [{ op: "replace", path: "/a", value: "new" }],
    );
    expect(crlf.result.severity).toBe("applied");
    expect(crlf.ws.get("/crlf.yaml")?.content).toBe(`a: "new" # keep\r\nb: ok\r\n`);
  });

  it("preserves comments when replacing empty YAML mapping and sequence scalars", () => {
    const emptyMap = applyTo(
      [file("/map.yaml", `a: # keep\nb: 1\n`)],
      "/map.yaml",
      [{ op: "replace", path: "/a", value: "new" }],
    );
    expect(emptyMap.result.severity).toBe("applied");
    expect(emptyMap.ws.get("/map.yaml")?.content).toBe(`a: new # keep\nb: 1\n`);

    const nestedMap = applyTo(
      [file("/nested.yaml", `root:\n  a: # keep\n  b: 1\n`)],
      "/nested.yaml",
      [{ op: "replace", path: "/root/a", value: "new" }],
    );
    expect(nestedMap.result.severity).toBe("applied");
    expect(nestedMap.ws.get("/nested.yaml")?.content).toBe(`root:\n  a: new # keep\n  b: 1\n`);

    const emptySeq = applyTo(
      [file("/seq.yaml", `a:\n  - # keep\n  - x\n`)],
      "/seq.yaml",
      [{ op: "replace", path: "/a/0", value: "new" }],
    );
    expect(emptySeq.result.severity).toBe("applied");
    expect(emptySeq.ws.get("/seq.yaml")?.content).toBe(`a:\n  - new # keep\n  - x\n`);
  });

  it("removes empty YAML sequence items by their full dash lines without touching neighbours", () => {
    const cases: Array<{ content: string; path: string; expected: string }> = [
      { content: `a:\n  - # keep\n  - x\n`, path: "/a/0", expected: `a:\n  - x\n` },
      { content: `a:\n  - \n  - x\n`, path: "/a/0", expected: `a:\n  - x\n` },
      { content: `a:\n  - x\n  - \n  - y\n`, path: "/a/1", expected: `a:\n  - x\n  - y\n` },
      { content: `a:\n  - x\n  - \n`, path: "/a/1", expected: `a:\n  - x\n` },
      { content: `a:\r\n  - x\r\n  - \r\n  - y\r\n`, path: "/a/1", expected: `a:\r\n  - x\r\n  - y\r\n` },
      { content: `matrix:\n  - - \n    - y\n`, path: "/matrix/0/0", expected: `matrix:\n  - - y\n` },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        { op: "remove", path: testCase.path },
      ]);
      expect(result.severity).toBe("applied");
      expect(ws.get("/config.yaml")?.content).toBe(testCase.expected);
    }

    const moved = applyTo([file("/move.yaml", `a:\n  - \n  - x\n`)], "/move.yaml", [
      { op: "move", from: "/a/0", path: "/b" },
    ]);
    expect(moved.result.severity).toBe("applied");
    expect(moved.ws.get("/move.yaml")?.content).toBe(`a:\n  - x\nb: null\n`);
  });
});

describe("jsonPatch round 7 regressions", () => {
  it("rejects moving a YAML value whose source range contains comments", () => {
    const cases: Array<{ content: string; from: string; path: string }> = [
      { content: `a: 1 # keep\nb: 2\n`, from: "/a", path: "/c" },
      { content: `a:\n  # keep\n  x: 1\nb: 2\n`, from: "/a", path: "/c" },
      { content: `a:\n  - x # keep\n  - y\n`, from: "/a/0", path: "/b" },
      { content: `a:\n  - x: 1\n    # keep\n  - y\n`, from: "/a/0", path: "/b" },
      { content: `a: 1 # keep\r\nb: 2\r\n`, from: "/a", path: "/c" },
      { content: `root:\n  a:\n    # keep\n    x: 1\n`, from: "/root/a", path: "/b" },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        { op: "move", from: testCase.from, path: testCase.path },
      ]);
      expect(result.severity).toBe("error");
      expect(result.message).toContain("comment");
      expect(ws.get("/config.yaml")?.content).toBe(testCase.content);
    }
  });

  it("rejects move-into-child definitions and never skips unsupported edits", () => {
    const definition = parseDefinition(`
operations:
  - jsonPatch:
      path: /config.yaml
      onNoMatch: skip
      patches:
        - op: move
          from: /a
          path: /a/b
`);
    expect(definition.ok).toBe(false);
    if (!definition.ok) {
      expect(definition.issues.join(" ")).toContain("proper prefix");
    }

    for (const onNoMatch of ["error", "skip"] as const) {
      const moveChild = applyTo(
        [file("/move.json", `{"a":{"x":1}}\n`)],
        "/move.json",
        [{ op: "move", from: "/a", path: "/a/b" }],
        { onNoMatch },
      );
      expect(moveChild.result.severity).toBe("error");
      expect(moveChild.result.message).toContain("own child");
      expect(moveChild.ws.get("/move.json")?.content).toBe(`{"a":{"x":1}}\n`);

      const comment = applyTo(
        [file("/comment.yaml", `a:\n  # keep\n  x: 1\n`)],
        "/comment.yaml",
        [{ op: "replace", path: "/a", value: { y: 2 } }],
        { onNoMatch },
      );
      expect(comment.result.severity).toBe("error");
      expect(comment.result.message).toContain("comment");
      expect(comment.ws.get("/comment.yaml")?.content).toBe(`a:\n  # keep\n  x: 1\n`);

      const precision = applyTo(
        [file("/precision.yaml", `n: 9007199254740993\ndst: null\n`)],
        "/precision.yaml",
        [{ op: "copy", from: "/n", path: "/dst" }],
        { onNoMatch },
      );
      expect(precision.result.severity).toBe("error");
      expect(precision.result.message).toContain("cannot be represented exactly");
      expect(precision.ws.get("/precision.yaml")?.content).toBe(
        `n: 9007199254740993\ndst: null\n`,
      );
    }

    const missing = applyTo(
      [file("/missing.json", `{"a":1}\n`)],
      "/missing.json",
      [{ op: "replace", path: "/missing", value: 2 }],
      { onNoMatch: "skip" },
    );
    expect(missing.result.severity).toBe("noop");
    expect(missing.ws.get("/missing.json")?.content).toBe(`{"a":1}\n`);
  });

  it("edits explicit-key block collections through the following value indicator line", () => {
    const replaced = applyTo(
      [file("/replace.yaml", `? a\n:\n  x: 1\n? b\n: 2\n`)],
      "/replace.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(replaced.result.severity).toBe("applied");
    expect(replaced.ws.get("/replace.yaml")?.content).toBe(`? a\n:\n  "y": 2\n? b\n: 2\n`);

    const added = applyTo(
      [file("/add.yaml", `? a\n:\n  - x\n? b\n: 2\n`)],
      "/add.yaml",
      [{ op: "add", path: "/a", value: [2] }],
    );
    expect(added.result.severity).toBe("applied");
    expect(added.ws.get("/add.yaml")?.content).toBe(`? a\n:\n  - 2\n? b\n: 2\n`);

    const removedMap = applyTo(
      [file("/remove-map.yaml", `root:\n  ? a\n  :\n    x: 1\n`)],
      "/remove-map.yaml",
      [{ op: "remove", path: "/root/a/x" }],
    );
    expect(removedMap.result.severity).toBe("applied");
    expect(removedMap.ws.get("/remove-map.yaml")?.content).toBe(`root:\n  ? a\n  : {}\n`);

    const removedSeq = applyTo(
      [file("/remove-seq.yaml", `root:\n  ? a\n  :\n    - x\n`)],
      "/remove-seq.yaml",
      [{ op: "remove", path: "/root/a/0" }],
    );
    expect(removedSeq.result.severity).toBe("applied");
    expect(removedSeq.ws.get("/remove-seq.yaml")?.content).toBe(`root:\n  ? a\n  : []\n`);
  });

  it("preserves trailing whitespace in preserved YAML comments", () => {
    const blockScalar = applyTo(
      [file("/block.yaml", `a: | # keep   \n  text\n`)],
      "/block.yaml",
      [{ op: "replace", path: "/a", value: "new" }],
    );
    expect(blockScalar.result.severity).toBe("applied");
    expect(blockScalar.ws.get("/block.yaml")?.content).toBe(`a: "new" # keep   \n`);

    const collection = applyTo(
      [file("/collection.yaml", `a: # keep   \n  x: 1\n`)],
      "/collection.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(collection.result.severity).toBe("applied");
    expect(collection.ws.get("/collection.yaml")?.content).toBe(`a: # keep   \n  "y": 2\n`);
  });
});

describe("jsonPatch round 8 regressions", () => {
  it("treats huge array indexes as skippable out-of-bounds conflicts", () => {
    for (const [path, content] of [
      ["/config.json", `{"items":[1]}\n`],
      ["/config.yaml", `items:\n  - 1\n`],
    ] as const) {
      for (const index of ["9007199254740992", "999999999999999999999999"]) {
        const skipped = applyTo(
          [file(path, content)],
          path,
          [{ op: "remove", path: `/items/${index}` }],
          { onNoMatch: "skip" },
        );
        expect(skipped.result.severity).toBe("noop");
        expect(skipped.ws.get(path)?.content).toBe(content);

        const failed = applyTo([file(path, content)], path, [
          { op: "remove", path: `/items/${index}` },
        ]);
        expect(failed.result.severity).toBe("error");
        expect(failed.result.message).toContain("out of bounds");
        expect(failed.ws.get(path)?.content).toBe(content);
      }
    }
  });

  it("supports explicit-key block collections under a sequence dash", () => {
    const replaced = applyTo(
      [file("/replace.yaml", `- ? a\n  :\n    x: 1\n`)],
      "/replace.yaml",
      [{ op: "replace", path: "/0/a", value: { y: 2 } }],
    );
    expect(replaced.result.severity).toBe("applied");
    expect(replaced.ws.get("/replace.yaml")?.content).toBe(`- ? a\n  :\n    "y": 2\n`);

    const added = applyTo(
      [file("/add.yaml", `- ? a\n  :\n    - x\n`)],
      "/add.yaml",
      [{ op: "add", path: "/0/a", value: [2] }],
    );
    expect(added.result.severity).toBe("applied");
    expect(added.ws.get("/add.yaml")?.content).toBe(`- ? a\n  :\n    - 2\n`);

    const removed = applyTo(
      [file("/remove.yaml", `- ? a\n  :\n    - x\n`)],
      "/remove.yaml",
      [{ op: "remove", path: "/0/a/0" }],
    );
    expect(removed.result.severity).toBe("applied");
    expect(removed.ws.get("/remove.yaml")?.content).toBe(`- ? a\n  : []\n`);
  });

  it("removes the first compact-map entry before an explicit-key entry", () => {
    const twoEntries = applyTo(
      [file("/config.yaml", `- a: 1\n  ? b\n  : 2\n`)],
      "/config.yaml",
      [{ op: "remove", path: "/0/a" }],
    );
    expect(twoEntries.result.severity).toBe("applied");
    expect(twoEntries.ws.get("/config.yaml")?.content).toBe(`- ? b\n  : 2\n`);

    const threeEntries = applyTo(
      [file("/config.yaml", `- a: 1\n  ? b\n  : 2\n  c: 3\n`)],
      "/config.yaml",
      [{ op: "remove", path: "/0/a" }],
    );
    expect(threeEntries.result.severity).toBe("applied");
    expect(threeEntries.ws.get("/config.yaml")?.content).toBe(`- ? b\n  : 2\n  c: 3\n`);
  });

  it("rejects replacing or removing ancestors that contain anchors, tags or aliases", () => {
    const cases: Array<{ content: string; edit: JsonPatchEdit; marker: string }> = [
      {
        content: `a:\n  x: &anc 1\nb: 2\n`,
        edit: { op: "replace", path: "/a", value: { y: 2 } },
        marker: "anchor",
      },
      {
        content: `a:\n  x: &anc 1\nb: 2\n`,
        edit: { op: "remove", path: "/a" },
        marker: "anchor",
      },
      {
        content: `a: {x: &anc 1}\nb: 2\n`,
        edit: { op: "replace", path: "/a", value: { y: 2 } },
        marker: "anchor",
      },
      {
        content: `a: !!str 1\n`,
        edit: { op: "replace", path: "", value: { b: 2 } },
        marker: "tagged",
      },
      {
        content: `a:\n  x: &anc 1\nb: *anc\n`,
        edit: { op: "remove", path: "/a" },
        marker: "anchor",
      },
      {
        content: `a:\n  - x: &anc 1\nb: 2\n`,
        edit: { op: "remove", path: "/a" },
        marker: "anchor",
      },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        testCase.edit,
      ]);
      expect(result.severity).toBe("error");
      expect(result.message).toContain(testCase.marker);
      expect(ws.get("/config.yaml")?.content).toBe(testCase.content);
    }
  });
});

describe("jsonPatch round 9 regressions", () => {
  it("preserves unterminated final lines when removing entries", () => {
    const cases: Array<{ content: string; path: string; expected: string }> = [
      { content: `a: 1\nb: 2`, path: "/b", expected: `a: 1` },
      { content: `a: 1\r\nb: 2`, path: "/b", expected: `a: 1` },
      { content: `a: 1\nb: 2\n`, path: "/b", expected: `a: 1\n` },
      { content: `a:\n  - x\n  - y`, path: "/a/1", expected: `a:\n  - x` },
      { content: `a:\r\n  - x\r\n  - y`, path: "/a/1", expected: `a:\r\n  - x` },
      { content: `a:\n  - x\n  - y\n`, path: "/a/1", expected: `a:\n  - x\n` },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        { op: "remove", path: testCase.path },
      ]);
      expect(result.severity).toBe("applied");
      expect(ws.get("/config.yaml")?.content).toBe(testCase.expected);
    }

    const movedMap = applyTo([file("/map.yaml", `a: 1\nb: 2`)], "/map.yaml", [
      { op: "move", from: "/b", path: "/c" },
    ]);
    expect(movedMap.result.severity).toBe("applied");
    expect(movedMap.ws.get("/map.yaml")?.content).toBe(`a: 1\nc: 2`);

    const movedMapCrlf = applyTo([file("/map-crlf.yaml", `a: 1\r\nb: 2`)], "/map-crlf.yaml", [
      { op: "move", from: "/b", path: "/c" },
    ]);
    expect(movedMapCrlf.result.severity).toBe("applied");
    expect(movedMapCrlf.ws.get("/map-crlf.yaml")?.content).toBe(`a: 1\r\nc: 2`);

    const removeAddCrlf = applyTo([file("/ordered-crlf.yaml", `a: 1\r\nb: 2`)], "/ordered-crlf.yaml", [
      { op: "remove", path: "/b" },
      { op: "add", path: "/c", value: 3 },
    ]);
    expect(removeAddCrlf.result.severity).toBe("applied");
    expect(removeAddCrlf.ws.get("/ordered-crlf.yaml")?.content).toBe(`a: 1\r\nc: 3`);

    const movedSeq = applyTo([file("/seq.yaml", `a:\n  - x\n  - y`)], "/seq.yaml", [
      { op: "move", from: "/a/1", path: "/b" },
    ]);
    expect(movedSeq.result.severity).toBe("applied");
    expect(movedSeq.ws.get("/seq.yaml")?.content).toBe(`a:\n  - x\nb: "y"`);

    const movedSeqCrlf = applyTo(
      [file("/seq-crlf.yaml", `a:\r\n  - x\r\n  - y`)],
      "/seq-crlf.yaml",
      [{ op: "move", from: "/a/1", path: "/b" }],
    );
    expect(movedSeqCrlf.result.severity).toBe("applied");
    expect(movedSeqCrlf.ws.get("/seq-crlf.yaml")?.content).toBe(`a:\r\n  - x\r\nb: "y"`);
  });

  it("edits standalone-dash sequence items with and without comments", () => {
    const added = applyTo(
      [file("/add.yaml", `a:\n  -\n    x: 1\n  - y\n`)],
      "/add.yaml",
      [{ op: "add", path: "/a/0", value: "new" }],
    );
    expect(added.result.severity).toBe("applied");
    expect(added.ws.get("/add.yaml")?.content).toBe(
      `a:\n  - new\n  -\n    x: 1\n  - y\n`,
    );

    const addedComment = applyTo(
      [file("/add-comment.yaml", `a:\n  - # keep\n    x: 1\n  - y\n`)],
      "/add-comment.yaml",
      [{ op: "add", path: "/a/0", value: "new" }],
    );
    expect(addedComment.result.severity).toBe("applied");
    expect(addedComment.ws.get("/add-comment.yaml")?.content).toBe(
      `a:\n  - new\n  - # keep\n    x: 1\n  - y\n`,
    );

    for (const content of [
      `a:\n  -\n    x: 1\n  - y\n`,
      `a:\n  - # keep\n    x: 1\n  - y\n`,
      `a:\n  -\n    hello\n  - y\n`,
    ]) {
      const removed = applyTo([file("/remove.yaml", content)], "/remove.yaml", [
        { op: "remove", path: "/a/0" },
      ]);
      expect(removed.result.severity).toBe("applied");
      expect(removed.ws.get("/remove.yaml")?.content).toBe(`a:\n  - y\n`);
    }

    const moved = applyTo(
      [file("/move.yaml", `a:\n  -\n    hello\n  - y\nb: old\n`)],
      "/move.yaml",
      [{ op: "move", from: "/a/0", path: "/b" }],
    );
    expect(moved.result.severity).toBe("applied");
    expect(moved.ws.get("/move.yaml")?.content).toBe(`a:\n  - y\nb: hello\n`);

    const movedComment = applyTo(
      [file("/move-comment.yaml", `a:\n  - # keep\n    x: 1\n  - y\nb: old\n`)],
      "/move-comment.yaml",
      [{ op: "move", from: "/a/0", path: "/b" }],
    );
    expect(movedComment.result.severity).toBe("error");
    expect(movedComment.result.message).toContain("comment");
    expect(movedComment.ws.get("/move-comment.yaml")?.content).toBe(
      `a:\n  - # keep\n    x: 1\n  - y\nb: old\n`,
    );
  });

  it("preserves explicit value-indicator header comments while guarding nested comments", () => {
    const rootReplace = applyTo(
      [file("/root-replace.yaml", `? a\n: # keep\n  x: 1\n`)],
      "/root-replace.yaml",
      [{ op: "replace", path: "/a", value: { y: 2 } }],
    );
    expect(rootReplace.result.severity).toBe("applied");
    expect(rootReplace.ws.get("/root-replace.yaml")?.content).toBe(
      `? a\n: # keep\n  "y": 2\n`,
    );

    const rootAdd = applyTo(
      [file("/root-add.yaml", `? a\n: # keep\n  - x\n`)],
      "/root-add.yaml",
      [{ op: "add", path: "/a", value: [2] }],
    );
    expect(rootAdd.result.severity).toBe("applied");
    expect(rootAdd.ws.get("/root-add.yaml")?.content).toBe(`? a\n: # keep\n  - 2\n`);

    const seqReplace = applyTo(
      [file("/seq-replace.yaml", `- ? a\n  : # keep\n    x: 1\n`)],
      "/seq-replace.yaml",
      [{ op: "replace", path: "/0/a", value: { y: 2 } }],
    );
    expect(seqReplace.result.severity).toBe("applied");
    expect(seqReplace.ws.get("/seq-replace.yaml")?.content).toBe(
      `- ? a\n  : # keep\n    "y": 2\n`,
    );

    const seqAdd = applyTo(
      [file("/seq-add.yaml", `- ? a\n  : # keep\n    - x\n`)],
      "/seq-add.yaml",
      [{ op: "add", path: "/0/a", value: [2] }],
    );
    expect(seqAdd.result.severity).toBe("applied");
    expect(seqAdd.ws.get("/seq-add.yaml")?.content).toBe(`- ? a\n  : # keep\n    - 2\n`);

    const removedLast = applyTo(
      [file("/remove-last.yaml", `? a\n: # keep\n  x: 1\n`)],
      "/remove-last.yaml",
      [{ op: "remove", path: "/a/x" }],
    );
    expect(removedLast.result.severity).toBe("applied");
    expect(removedLast.ws.get("/remove-last.yaml")?.content).toBe(`? a\n: {} # keep\n`);

    const nestedComment = `? a\n:\n  # inner\n  x: 1\n? b\n: 2\n`;
    const rejected = applyTo([file("/nested-comment.yaml", nestedComment)], "/nested-comment.yaml", [
      { op: "replace", path: "/a", value: { y: 2 } },
    ]);
    expect(rejected.result.severity).toBe("error");
    expect(rejected.result.message).toContain("comment");
    expect(rejected.ws.get("/nested-comment.yaml")?.content).toBe(nestedComment);
  });
});

describe("jsonPatch round 11 regressions", () => {
  it("preserves a UTF-8 BOM when removing or moving the first YAML entry", () => {
    const cases: Array<{ content: string; path: string; expected: string }> = [
      { content: `\uFEFFa: 1\nb: 2\n`, path: "/a", expected: `\uFEFFb: 2\n` },
      { content: `\uFEFFa: 1\r\nb: 2\r\n`, path: "/a", expected: `\uFEFFb: 2\r\n` },
      { content: `\uFEFFa: 1\nb: 2`, path: "/a", expected: `\uFEFFb: 2` },
    ];

    for (const testCase of cases) {
      const { ws, result } = applyTo([file("/config.yaml", testCase.content)], "/config.yaml", [
        { op: "remove", path: testCase.path },
      ]);
      expect(result.severity).toBe("applied");
      expect(ws.get("/config.yaml")?.content).toBe(testCase.expected);
    }

    const moved = applyTo([file("/move.yaml", `\uFEFFa: 1\nb: 2\n`)], "/move.yaml", [
      { op: "move", from: "/a", path: "/c" },
    ]);
    expect(moved.result.severity).toBe("applied");
    expect(moved.ws.get("/move.yaml")?.content).toBe(`\uFEFFb: 2\nc: 1\n`);

    const movedCrlf = applyTo(
      [file("/move-crlf.yaml", `\uFEFFa: 1\r\nb: 2\r\n`)],
      "/move-crlf.yaml",
      [{ op: "move", from: "/a", path: "/c" }],
    );
    expect(movedCrlf.result.severity).toBe("applied");
    expect(movedCrlf.ws.get("/move-crlf.yaml")?.content).toBe(`\uFEFFb: 2\r\nc: 1\r\n`);
  });

  it("quotes YAML 1.1-implicitly-typed strings for values and keys", () => {
    const content = `%YAML 1.1\n---\na: old\n`;
    for (const value of [
      "1_000",
      "2001-12-14",
      "1:20",
      "+0xFF",
      "0b1_0",
      "e3",
      ".",
      "+.e3",
      "1:2.3_4",
    ]) {
      const replaced = applyTo([file("/config.yaml", content)], "/config.yaml", [
        { op: "replace", path: "/a", value },
      ]);
      expect(replaced.result.severity).toBe("applied");
      const output = replaced.ws.get("/config.yaml")?.content ?? "";
      expect(output).toBe(`%YAML 1.1\n---\na: ${JSON.stringify(value)}\n`);
      const reparsed = parseDocument(output, { prettyErrors: false });
      expect(reparsed.errors).toHaveLength(0);
      const node = (reparsed.contents as { items: Array<{ value?: { value?: unknown } }> })?.items?.[0]
        ?.value;
      expect(typeof node?.value).toBe("string");
      expect(node?.value).toBe(value);
    }

    for (const key of [
      "1_000",
      "2001-12-14",
      "1:20",
      "+0xFF",
      "0b1_0",
      "e3",
      ".",
      "+.e3",
      "1:2.3_4",
    ]) {
      const added = applyTo([file("/keys.yaml", content)], "/keys.yaml", [
        { op: "add", path: `/${key}`, value: "x" },
      ]);
      expect(added.result.severity).toBe("applied");
      expect(added.ws.get("/keys.yaml")?.content).toBe(
        `%YAML 1.1\n---\na: old\n${JSON.stringify(key)}: x\n`,
      );
    }
  });

  it("models null-like YAML keys consistently with path resolution", () => {
    const replaced = applyTo([file("/null.yaml", `null: old\nb: 2\n`)], "/null.yaml", [
      { op: "replace", path: "/null", value: "new" },
    ]);
    expect(replaced.result.severity).toBe("applied");
    expect(replaced.ws.get("/null.yaml")?.content).toBe(`null: new\nb: 2\n`);

    const removed = applyTo([file("/null.yaml", `null: old\nb: 2\n`)], "/null.yaml", [
      { op: "remove", path: "/null" },
    ]);
    expect(removed.result.severity).toBe("applied");
    expect(removed.ws.get("/null.yaml")?.content).toBe(`b: 2\n`);

    const tested = applyTo([file("/null.yaml", `null: old\nb: 2\n`)], "/null.yaml", [
      { op: "test", path: "/null", value: "old" },
      { op: "replace", path: "/null", value: "new" },
    ]);
    expect(tested.result.severity).toBe("applied");
    expect(tested.ws.get("/null.yaml")?.content).toBe(`null: new\nb: 2\n`);

    const collision = applyTo(
      [file("/collision.yaml", `null: 1\n"": 2\n`)],
      "/collision.yaml",
      [{ op: "replace", path: "/null", value: 3 }],
    );
    expect(collision.result.severity).toBe("applied");
    expect(collision.ws.get("/collision.yaml")?.content).toBe(`null: 3\n"": 2\n`);
  });
});

describe("jsonPatch round 12 regressions", () => {
  it("patches BOM-prefixed top-level YAML sequences", () => {
    const replacements = applyTo([file("/seq.yaml", `\uFEFF- a\n- b\n`)], "/seq.yaml", [
      { op: "replace", path: "/0", value: "c" },
    ]);
    expect(replacements.result.severity).toBe("applied");
    expect(replacements.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- c\n- b\n`);

    const added = applyTo([file("/seq.yaml", `\uFEFF- a\n- b\n`)], "/seq.yaml", [
      { op: "add", path: "/-", value: "c" },
    ]);
    expect(added.result.severity).toBe("applied");
    expect(added.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- a\n- b\n- c\n`);

    const addedCrlf = applyTo([file("/seq.yaml", `\uFEFF- a\r\n- b\r\n`)], "/seq.yaml", [
      { op: "add", path: "/-", value: "c" },
    ]);
    expect(addedCrlf.result.severity).toBe("applied");
    expect(addedCrlf.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- a\r\n- b\r\n- c\r\n`);

    const removedFirst = applyTo([file("/seq.yaml", `\uFEFF- a\n- b\n`)], "/seq.yaml", [
      { op: "remove", path: "/0" },
    ]);
    expect(removedFirst.result.severity).toBe("applied");
    expect(removedFirst.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- b\n`);

    const removedCrlf = applyTo(
      [file("/seq.yaml", `\uFEFF- a\r\n- b\r\n`)],
      "/seq.yaml",
      [{ op: "remove", path: "/0" }],
    );
    expect(removedCrlf.result.severity).toBe("applied");
    expect(removedCrlf.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- b\r\n`);

    const removedLast = applyTo([file("/seq.yaml", `\uFEFF- a\n- b\n`)], "/seq.yaml", [
      { op: "remove", path: "/1" },
    ]);
    expect(removedLast.result.severity).toBe("applied");
    expect(removedLast.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- a\n`);

    const moved = applyTo([file("/seq.yaml", `\uFEFF- a\n- b\n`)], "/seq.yaml", [
      { op: "move", from: "/0", path: "/1" },
    ]);
    expect(moved.result.severity).toBe("applied");
    expect(moved.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- b\n- a\n`);

    const standaloneRemoved = applyTo(
      [file("/seq.yaml", `\uFEFF-\n  a\n- b\n`)],
      "/seq.yaml",
      [{ op: "remove", path: "/0" }],
    );
    expect(standaloneRemoved.result.severity).toBe("applied");
    expect(standaloneRemoved.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- b\n`);

    const standaloneAdded = applyTo(
      [file("/seq.yaml", `\uFEFF-\n  a\n- b\n`)],
      "/seq.yaml",
      [{ op: "add", path: "/0", value: "c" }],
    );
    expect(standaloneAdded.result.severity).toBe("applied");
    expect(standaloneAdded.ws.get("/seq.yaml")?.content).toBe(
      `\uFEFF- c\n-\n  a\n- b\n`,
    );

    const standaloneMoved = applyTo(
      [file("/seq.yaml", `\uFEFF-\n  a\n- b\n`)],
      "/seq.yaml",
      [{ op: "move", from: "/0", path: "/1" }],
    );
    expect(standaloneMoved.result.severity).toBe("applied");
    expect(standaloneMoved.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- b\n- a\n`);

    const standaloneCrlf = applyTo(
      [file("/seq.yaml", `\uFEFF-\r\n  a\r\n- b\r\n`)],
      "/seq.yaml",
      [{ op: "remove", path: "/0" }],
    );
    expect(standaloneCrlf.result.severity).toBe("applied");
    expect(standaloneCrlf.ws.get("/seq.yaml")?.content).toBe(`\uFEFF- b\r\n`);
  });

  it("bounds YAML alias expansion during semantic conversion", () => {
    const lines = ["a0: &a0 [x, x]"];
    for (let level = 1; level <= 6; level += 1) {
      lines.push(`a${level}: &a${level} [*a${level - 1}, *a${level - 1}]`);
    }
    lines.push("a7: *a6", "target: old");
    const content = `${lines.join("\n")}\n`;
    const { ws, result } = applyTo([file("/alias.yaml", content)], "/alias.yaml", [
      { op: "replace", path: "/target", value: "new" },
    ]);
    expect(result.severity).toBe("error");
    expect(result.message).toContain("alias expansion");
    expect(ws.get("/alias.yaml")?.content).toBe(content);
  });

  it("handles YAML 1.1 octal and sexagesimal numeric tokens", () => {
    for (const [token, value] of [
      ["012", 10],
      ["1:20", 80],
    ] as const) {
      const definition = parseDefinition(`%YAML 1.1
---
operations:
  - jsonPatch:
      path: /config.yaml
      patches:
        - op: add
          path: /n
          value: ${token}
`);
      expect(definition.ok).toBe(true);
      if (definition.ok) {
        const operation = definition.definition.operations[0] as {
          patches?: Array<{ value?: unknown }>;
        };
        expect(operation.patches?.[0].value).toBe(value);
      }

      const content = `%YAML 1.1\n---\nnum: ${token}\nother: keep\n`;
      const tested = applyTo([file("/config.yaml", content)], "/config.yaml", [
        { op: "test", path: "/num", value },
        { op: "replace", path: "/other", value: "new" },
      ]);
      expect(tested.result.severity).toBe("applied");
      expect(tested.ws.get("/config.yaml")?.content).toBe(
        `%YAML 1.1\n---\nnum: ${token}\nother: new\n`,
      );

      const copied = applyTo([file("/config.yaml", content)], "/config.yaml", [
        { op: "copy", from: "/num", path: "/dst" },
      ]);
      expect(copied.result.severity).toBe("applied");
      expect(copied.ws.get("/config.yaml")?.content).toBe(
        `%YAML 1.1\n---\nnum: ${token}\nother: keep\ndst: ${value}\n`,
      );

      const moved = applyTo([file("/config.yaml", content)], "/config.yaml", [
        { op: "move", from: "/num", path: "/dst" },
      ]);
      expect(moved.result.severity).toBe("applied");
      expect(moved.ws.get("/config.yaml")?.content).toBe(
        `%YAML 1.1\n---\nother: keep\ndst: ${value}\n`,
      );
    }
  });
});

describe("jsonPatch round 14 regressions", () => {
  it("supports all operations on valueless YAML mapping entries", () => {
    const flow = `{a, b: 1}\n`;
    const testedFlow = applyTo([file("/flow.yaml", flow)], "/flow.yaml", [
      { op: "test", path: "/a", value: null },
    ]);
    expect(testedFlow.result.severity).toBe("noop");
    expect(testedFlow.ws.get("/flow.yaml")?.content).toBe(flow);

    const replacedFlow = applyTo([file("/flow.yaml", flow)], "/flow.yaml", [
      { op: "replace", path: "/a", value: "x" },
    ]);
    expect(replacedFlow.result.severity).toBe("applied");
    expect(replacedFlow.ws.get("/flow.yaml")?.content).toBe(`{a: "x", b: 1}\n`);

    const addedFlow = applyTo([file("/flow.yaml", flow)], "/flow.yaml", [
      { op: "add", path: "/a", value: 2 },
    ]);
    expect(addedFlow.result.severity).toBe("applied");
    expect(addedFlow.ws.get("/flow.yaml")?.content).toBe(`{a: 2, b: 1}\n`);

    const removedFlow = applyTo([file("/flow.yaml", flow)], "/flow.yaml", [
      { op: "remove", path: "/a" },
    ]);
    expect(removedFlow.result.severity).toBe("applied");
    expect(removedFlow.ws.get("/flow.yaml")?.content).toBe(`{b: 1}\n`);

    const copiedFlow = applyTo([file("/flow.yaml", flow)], "/flow.yaml", [
      { op: "copy", from: "/a", path: "/b" },
    ]);
    expect(copiedFlow.result.severity).toBe("applied");
    expect(copiedFlow.ws.get("/flow.yaml")?.content).toBe(`{a, b: null}\n`);

    const movedFlow = applyTo([file("/flow.yaml", flow)], "/flow.yaml", [
      { op: "move", from: "/a", path: "/b" },
    ]);
    expect(movedFlow.result.severity).toBe("applied");
    expect(movedFlow.ws.get("/flow.yaml")?.content).toBe(`{b: null}\n`);

    const explicit = `? a\n? b\n`;
    const testedExplicit = applyTo(
      [file("/explicit.yaml", explicit)],
      "/explicit.yaml",
      [{ op: "test", path: "/a", value: null }],
    );
    expect(testedExplicit.result.severity).toBe("noop");
    expect(testedExplicit.ws.get("/explicit.yaml")?.content).toBe(explicit);

    const replacedExplicit = applyTo(
      [file("/explicit.yaml", explicit)],
      "/explicit.yaml",
      [{ op: "replace", path: "/a", value: "x" }],
    );
    expect(replacedExplicit.result.severity).toBe("applied");
    expect(replacedExplicit.ws.get("/explicit.yaml")?.content).toBe(`? a\n: x\n? b\n`);

    const addedExplicit = applyTo(
      [file("/explicit.yaml", explicit)],
      "/explicit.yaml",
      [{ op: "add", path: "/a", value: 2 }],
    );
    expect(addedExplicit.result.severity).toBe("applied");
    expect(addedExplicit.ws.get("/explicit.yaml")?.content).toBe(`? a\n: 2\n? b\n`);

    const removedExplicit = applyTo(
      [file("/explicit.yaml", explicit)],
      "/explicit.yaml",
      [{ op: "remove", path: "/a" }],
    );
    expect(removedExplicit.result.severity).toBe("applied");
    expect(removedExplicit.ws.get("/explicit.yaml")?.content).toBe(`? b\n`);

    const copiedExplicit = applyTo(
      [file("/explicit.yaml", explicit)],
      "/explicit.yaml",
      [{ op: "copy", from: "/a", path: "/b" }],
    );
    expect(copiedExplicit.result.severity).toBe("applied");
    expect(copiedExplicit.ws.get("/explicit.yaml")?.content).toBe(`? a\n? b\n: null\n`);

    const movedExplicit = applyTo(
      [file("/explicit.yaml", explicit)],
      "/explicit.yaml",
      [{ op: "move", from: "/a", path: "/b" }],
    );
    expect(movedExplicit.result.severity).toBe("applied");
    expect(movedExplicit.ws.get("/explicit.yaml")?.content).toBe(`? b\n: null\n`);

    const nested = applyTo(
      [file("/nested.yaml", `outer:\n  ? a\n  ? b\n`)],
      "/nested.yaml",
      [{ op: "replace", path: "/outer/a", value: "x" }],
    );
    expect(nested.result.severity).toBe("applied");
    expect(nested.ws.get("/nested.yaml")?.content).toBe(
      `outer:\n  ? a\n  : x\n  ? b\n`,
    );
  });

  it("edits compact nested sequences whose inner first item uses a standalone dash", () => {
    const base = `- -\n    a\n  - b\n- c\n`;
    const added = applyTo([file("/nested.yaml", base)], "/nested.yaml", [
      { op: "add", path: "/0/0", value: "x" },
    ]);
    expect(added.result.severity).toBe("applied");
    expect(added.ws.get("/nested.yaml")?.content).toBe(
      `- - x\n  - a\n  - b\n- c\n`,
    );

    const removed = applyTo([file("/nested.yaml", base)], "/nested.yaml", [
      { op: "remove", path: "/0/0" },
    ]);
    expect(removed.result.severity).toBe("applied");
    expect(removed.ws.get("/nested.yaml")?.content).toBe(`- - b\n- c\n`);

    const moved = applyTo([file("/nested.yaml", base)], "/nested.yaml", [
      { op: "move", from: "/0/0", path: "/0/1" },
    ]);
    expect(moved.result.severity).toBe("applied");
    expect(moved.ws.get("/nested.yaml")?.content).toBe(`- - b\n  - a\n- c\n`);

    const keyed = `matrix:\n  - -\n      a\n    - b\n  - c\n`;
    const keyedAdd = applyTo([file("/keyed.yaml", keyed)], "/keyed.yaml", [
      { op: "add", path: "/matrix/0/0", value: "x" },
    ]);
    expect(keyedAdd.result.severity).toBe("applied");
    expect(keyedAdd.ws.get("/keyed.yaml")?.content).toBe(
      `matrix:\n  - - x\n    - a\n    - b\n  - c\n`,
    );

    const keyedRemove = applyTo([file("/keyed.yaml", keyed)], "/keyed.yaml", [
      { op: "remove", path: "/matrix/0/0" },
    ]);
    expect(keyedRemove.result.severity).toBe("applied");
    expect(keyedRemove.ws.get("/keyed.yaml")?.content).toBe(
      `matrix:\n  - - b\n  - c\n`,
    );

    const commented = `- - # hi\n    a\n  - b\n- c\n`;
    const commentedAdd = applyTo(
      [file("/commented.yaml", commented)],
      "/commented.yaml",
      [{ op: "add", path: "/0/0", value: "x" }],
    );
    expect(commentedAdd.result.severity).toBe("applied");
    expect(commentedAdd.ws.get("/commented.yaml")?.content).toBe(
      `- - x # hi\n  - a\n  - b\n- c\n`,
    );

    const commentedRemove = applyTo(
      [file("/commented.yaml", commented)],
      "/commented.yaml",
      [{ op: "remove", path: "/0/0" }],
    );
    expect(commentedRemove.result.severity).toBe("error");
    expect(commentedRemove.result.message).toContain("comment");
    expect(commentedRemove.ws.get("/commented.yaml")?.content).toBe(commented);

    const mapFirst = `- -\n    name: a\n    v: 1\n  - b\n- c\n`;
    const mapAdded = applyTo([file("/map-first.yaml", mapFirst)], "/map-first.yaml", [
      { op: "add", path: "/0/0", value: "x" },
    ]);
    expect(mapAdded.result.severity).toBe("applied");
    expect(mapAdded.ws.get("/map-first.yaml")?.content).toBe(
      `- - x\n  - name: a\n    v: 1\n  - b\n- c\n`,
    );
  });

  it("preserves or rejects comments and blank lines between a standalone dash and its value", () => {
    const commentBetween = `- -\n    # keep\n    a\n  - b\n- c\n`;
    const addedComment = applyTo(
      [file("/between.yaml", commentBetween)],
      "/between.yaml",
      [{ op: "add", path: "/0/0", value: "x" }],
    );
    expect(addedComment.result.severity).toBe("applied");
    expect(addedComment.ws.get("/between.yaml")?.content).toBe(
      `- - x\n    # keep\n  - a\n  - b\n- c\n`,
    );

    const removedComment = applyTo(
      [file("/between.yaml", commentBetween)],
      "/between.yaml",
      [{ op: "remove", path: "/0/0" }],
    );
    expect(removedComment.result.severity).toBe("error");
    expect(removedComment.result.message).toContain("comment");
    expect(removedComment.ws.get("/between.yaml")?.content).toBe(commentBetween);

    const blankBetween = `- -\n\n    a\n  - b\n- c\n`;
    const addedBlank = applyTo(
      [file("/blank.yaml", blankBetween)],
      "/blank.yaml",
      [{ op: "add", path: "/0/0", value: "x" }],
    );
    expect(addedBlank.result.severity).toBe("applied");
    expect(addedBlank.ws.get("/blank.yaml")?.content).toBe(
      `- - x\n\n  - a\n  - b\n- c\n`,
    );

    const removedBlank = applyTo(
      [file("/blank.yaml", blankBetween)],
      "/blank.yaml",
      [{ op: "remove", path: "/0/0" }],
    );
    expect(removedBlank.result.severity).toBe("error");
    expect(removedBlank.result.message).toContain("dropping lines");
    expect(removedBlank.ws.get("/blank.yaml")?.content).toBe(blankBetween);

    const plainComment = `-\n  # cmt\n  a\n- b\n`;
    const removedPlainComment = applyTo(
      [file("/plain.yaml", plainComment)],
      "/plain.yaml",
      [{ op: "remove", path: "/0" }],
    );
    expect(removedPlainComment.result.severity).toBe("error");
    expect(removedPlainComment.result.message).toContain("comment");
    expect(removedPlainComment.ws.get("/plain.yaml")?.content).toBe(plainComment);

    const plainBlank = `-\n\n  a\n- b\n`;
    const removedPlainBlank = applyTo(
      [file("/plain-blank.yaml", plainBlank)],
      "/plain-blank.yaml",
      [{ op: "remove", path: "/0" }],
    );
    expect(removedPlainBlank.result.severity).toBe("applied");
    expect(removedPlainBlank.ws.get("/plain-blank.yaml")?.content).toBe(`\n- b\n`);

    const plainBlankBom = `\uFEFF-\n\n  a\n- b\n`;
    const removedPlainBlankBom = applyTo(
      [file("/plain-blank-bom.yaml", plainBlankBom)],
      "/plain-blank-bom.yaml",
      [{ op: "remove", path: "/0" }],
    );
    expect(removedPlainBlankBom.result.severity).toBe("applied");
    expect(removedPlainBlankBom.ws.get("/plain-blank-bom.yaml")?.content).toBe(
      `\uFEFF\n- b\n`,
    );

    const plainBlankBomCrlf = `\uFEFF-\r\n\r\n  a\r\n- b\r\n`;
    const removedPlainBlankBomCrlf = applyTo(
      [file("/plain-blank-bom-crlf.yaml", plainBlankBomCrlf)],
      "/plain-blank-bom-crlf.yaml",
      [{ op: "remove", path: "/0" }],
    );
    expect(removedPlainBlankBomCrlf.result.severity).toBe("applied");
    expect(removedPlainBlankBomCrlf.ws.get("/plain-blank-bom-crlf.yaml")?.content).toBe(
      `\uFEFF\r\n- b\r\n`,
    );

    const plainBlankBomMoved = applyTo(
      [file("/plain-blank-bom-move.yaml", plainBlankBom)],
      "/plain-blank-bom-move.yaml",
      [{ op: "move", from: "/0", path: "/1" }],
    );
    expect(plainBlankBomMoved.result.severity).toBe("applied");
    expect(plainBlankBomMoved.ws.get("/plain-blank-bom-move.yaml")?.content).toBe(
      `\uFEFF\n- b\n- a\n`,
    );
  });

  it("rejects dropping blank lines between a removed nested item and the next item", () => {
    const cases = [
      `- -\n    a\n\n  - b\n- c\n`,
      `\uFEFF- -\n    a\n\n  - b\n- c\n`,
      `- - a\n\n  - b\n- c\n`,
      `\uFEFF- - a\n\n  - b\n- c\n`,
    ];
    for (const content of cases) {
      const { ws, result } = applyTo([file("/gap.yaml", content)], "/gap.yaml", [
        { op: "remove", path: "/0/0" },
      ]);
      expect(result.severity).toBe("error");
      expect(result.message).toContain("dropping lines");
      expect(ws.get("/gap.yaml")?.content).toBe(content);
    }
  });

  it("expands BOM-prefixed same-line shared dashes on add, remove and move", () => {
    const input = `\uFEFF- - a\n  - b\n`;
    const added = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "add", path: "/0/0", value: "x" },
    ]);
    expect(added.result.severity).toBe("applied");
    const addedContent = added.ws.get("/bom.yaml")?.content ?? "";
    expect(addedContent).toBe(`\uFEFF-\n  - x\n  - a\n  - b\n`);
    expect(parseDocument(addedContent, { prettyErrors: false }).errors).toHaveLength(0);

    const removed = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "remove", path: "/0/0" },
    ]);
    expect(removed.result.severity).toBe("applied");
    const removedContent = removed.ws.get("/bom.yaml")?.content ?? "";
    expect(removedContent).toBe(`\uFEFF-\n  - b\n`);
    expect(parseDocument(removedContent, { prettyErrors: false }).errors).toHaveLength(0);

    const moved = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "move", from: "/0/0", path: "/0/1" },
    ]);
    expect(moved.result.severity).toBe("applied");
    const movedContent = moved.ws.get("/bom.yaml")?.content ?? "";
    expect(movedContent).toBe(`\uFEFF-\n  - b\n  - a\n`);
    expect(parseDocument(movedContent, { prettyErrors: false }).errors).toHaveLength(0);

    const addedSecond = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "add", path: "/0/1", value: "x" },
    ]);
    expect(addedSecond.result.severity).toBe("applied");
    expect(addedSecond.ws.get("/bom.yaml")?.content).toBe(
      `\uFEFF- - a\n  - x\n  - b\n`,
    );

    const appended = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "add", path: "/0/-", value: "x" },
    ]);
    expect(appended.result.severity).toBe("applied");
    expect(appended.ws.get("/bom.yaml")?.content).toBe(
      `\uFEFF- - a\n  - b\n  - x\n`,
    );

    const replacedFirst = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "replace", path: "/0/0", value: "z" },
    ]);
    expect(replacedFirst.result.severity).toBe("applied");
    const replacedFirstContent = replacedFirst.ws.get("/bom.yaml")?.content ?? "";
    expect(replacedFirstContent).toBe(`\uFEFF-\n  - z\n  - b\n`);
    expect(
      parseDocument(replacedFirstContent, { prettyErrors: false }).errors,
    ).toHaveLength(0);

    const replacedSecond = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "replace", path: "/0/1", value: "z" },
    ]);
    expect(replacedSecond.result.severity).toBe("applied");
    expect(replacedSecond.ws.get("/bom.yaml")?.content).toBe(
      `\uFEFF- - a\n  - z\n`,
    );

    const copiedNested = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "copy", from: "/0/0", path: "/0/1" },
    ]);
    expect(copiedNested.result.severity).toBe("applied");
    expect(copiedNested.ws.get("/bom.yaml")?.content).toBe(
      `\uFEFF- - a\n  - a\n  - b\n`,
    );

    const outerEdit = applyTo(
      [file("/bom-outer.yaml", `\uFEFF- - a\n  - b\n- c\n`)],
      "/bom-outer.yaml",
      [{ op: "replace", path: "/1", value: "d" }],
    );
    expect(outerEdit.result.severity).toBe("applied");
    expect(outerEdit.ws.get("/bom-outer.yaml")?.content).toBe(
      `\uFEFF- - a\n  - b\n- d\n`,
    );

    const outerEditComment = applyTo(
      [file("/bom-outer-comment.yaml", `\uFEFF- - a # hi\n  - b\n- c\n`)],
      "/bom-outer-comment.yaml",
      [{ op: "replace", path: "/1", value: "d" }],
    );
    expect(outerEditComment.result.severity).toBe("applied");
    expect(outerEditComment.ws.get("/bom-outer-comment.yaml")?.content).toBe(
      `\uFEFF- - a # hi\n  - b\n- d\n`,
    );

    const innerEditUnchanged = applyTo(
      [file("/bom-inner.yaml", `\uFEFF- - a\n  - b\n- c\n`)],
      "/bom-inner.yaml",
      [{ op: "replace", path: "/0/1", value: "z" }],
    );
    expect(innerEditUnchanged.result.severity).toBe("applied");
    expect(innerEditUnchanged.ws.get("/bom-inner.yaml")?.content).toBe(
      `\uFEFF- - a\n  - z\n- c\n`,
    );

    const scalarLookalike = applyTo(
      [file("/scalar.yaml", `\uFEFF- -foo\n- bar\n`)],
      "/scalar.yaml",
      [{ op: "replace", path: "/1", value: "baz" }],
    );
    expect(scalarLookalike.result.severity).toBe("applied");
    expect(scalarLookalike.ws.get("/scalar.yaml")?.content).toBe(
      `\uFEFF- -foo\n- baz\n`,
    );

    const mapLookalike = applyTo(
      [file("/map.yaml", `\uFEFF- -foo: bar\n- baz\n`)],
      "/map.yaml",
      [{ op: "replace", path: "/1", value: "qux" }],
    );
    expect(mapLookalike.result.severity).toBe("applied");
    expect(mapLookalike.ws.get("/map.yaml")?.content).toBe(
      `\uFEFF- -foo: bar\n- qux\n`,
    );

    const multiDocument = `\uFEFF- - a\n  - b\n---\nfoo: old\n`;
    const secondDocument = applyTo(
      [file("/multi.yaml", multiDocument)],
      "/multi.yaml",
      [{ op: "replace", path: "/foo", value: "new" }],
      { documentIndex: 1 },
    );
    expect(secondDocument.result.severity).toBe("applied");
    expect(secondDocument.ws.get("/multi.yaml")?.content).toBe(
      `\uFEFF- - a\n  - b\n---\nfoo: new\n`,
    );

    const crlfUntouched = applyTo(
      [file("/crlf-untouched.yaml", `\uFEFF- - a\r\n  - b`)],
      "/crlf-untouched.yaml",
      [{ op: "remove", path: "/0/1" }],
    );
    expect(crlfUntouched.result.severity).toBe("applied");
    expect(crlfUntouched.ws.get("/crlf-untouched.yaml")?.content).toBe(
      `\uFEFF- - a`,
    );

    const crlfNormalized = applyTo(
      [file("/crlf-normalized.yaml", `\uFEFF- - a\r\n  - b`)],
      "/crlf-normalized.yaml",
      [
        { op: "remove", path: "/0/1" },
        { op: "replace", path: "/0/0", value: "z" },
      ],
    );
    expect(crlfNormalized.result.severity).toBe("applied");
    expect(crlfNormalized.ws.get("/crlf-normalized.yaml")?.content).toBe(
      `\uFEFF-\r\n  - z`,
    );
  });

  it("handles empty first inner items on shared dashes explicitly", () => {
    const input = `- -\n    \n  - b\n`;
    const added = applyTo([file("/empty.yaml", input)], "/empty.yaml", [
      { op: "add", path: "/0/0", value: "x" },
    ]);
    expect(added.result.severity).toBe("error");
    expect(added.result.message).toContain("empty nested YAML sequence item");
    expect(added.ws.get("/empty.yaml")?.content).toBe(input);

    const removed = applyTo([file("/empty.yaml", input)], "/empty.yaml", [
      { op: "remove", path: "/0/0" },
    ]);
    expect(removed.result.severity).toBe("error");
    expect(removed.result.message).toContain("dropping lines");
    expect(removed.ws.get("/empty.yaml")?.content).toBe(input);

    const bomInput = `\uFEFF- -\n    \n  - b\n`;
    const removedBom = applyTo([file("/empty-bom.yaml", bomInput)], "/empty-bom.yaml", [
      { op: "remove", path: "/0/0" },
    ]);
    expect(removedBom.result.severity).toBe("error");
    expect(removedBom.result.message).toContain("dropping lines");
    expect(removedBom.ws.get("/empty-bom.yaml")?.content).toBe(bomInput);

    const removedCrlf = applyTo(
      [file("/empty-crlf.yaml", `- -\r\n    \r\n  - b\r\n`)],
      "/empty-crlf.yaml",
      [{ op: "remove", path: "/0/0" }],
    );
    expect(removedCrlf.result.severity).toBe("error");
    expect(removedCrlf.result.message).toContain("dropping lines");

    const movedEmpty = applyTo([file("/empty-move.yaml", input)], "/empty-move.yaml", [
      { op: "move", from: "/0/0", path: "/1" },
    ]);
    expect(movedEmpty.result.severity).toBe("error");
    expect(movedEmpty.result.message).toContain("dropping lines");
    expect(movedEmpty.ws.get("/empty-move.yaml")?.content).toBe(input);

    const standaloneNext = `- -\n  -\n\n    b\n`;
    const removedStandaloneNext = applyTo(
      [file("/empty-next.yaml", standaloneNext)],
      "/empty-next.yaml",
      [{ op: "remove", path: "/0/0" }],
    );
    expect(removedStandaloneNext.result.severity).toBe("error");
    expect(removedStandaloneNext.result.message).toContain("dropping");
    expect(removedStandaloneNext.ws.get("/empty-next.yaml")?.content).toBe(standaloneNext);

    const removedExisting = applyTo(
      [file("/matrix.yaml", `matrix:\n  - - \n    - y\n`)],
      "/matrix.yaml",
      [{ op: "remove", path: "/matrix/0/0" }],
    );
    expect(removedExisting.result.severity).toBe("applied");
    expect(removedExisting.ws.get("/matrix.yaml")?.content).toBe(`matrix:\n  - - y\n`);
  });

  it("keeps BOM-prefixed shared-dash removals and insertions re-parseable", () => {
    const input = `\uFEFF- -\n    a\n  - b\n`;
    const removed = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "remove", path: "/0/0" },
    ]);
    expect(removed.result.severity).toBe("applied");
    const removedContent = removed.ws.get("/bom.yaml")?.content ?? "";
    expect(removedContent).toBe(`\uFEFF-\n  - b\n`);
    expect(parseDocument(removedContent, { prettyErrors: false }).errors).toHaveLength(0);

    const added = applyTo([file("/bom.yaml", input)], "/bom.yaml", [
      { op: "add", path: "/0/0", value: "x" },
    ]);
    expect(added.result.severity).toBe("applied");
    const addedContent = added.ws.get("/bom.yaml")?.content ?? "";
    expect(addedContent).toBe(`\uFEFF-\n  - x\n  - a\n  - b\n`);
    expect(parseDocument(addedContent, { prettyErrors: false }).errors).toHaveLength(0);
  });

  it("falls back to JSON string escaping for control characters in single-quoted YAML", () => {
    const { ws, result } = applyTo(
      [file("/config.yaml", `a: 'old'\n`)],
      "/config.yaml",
      [{ op: "replace", path: "/a", value: "x\u0001y" }],
    );
    expect(result.severity).toBe("applied");
    expect(ws.get("/config.yaml")?.content).toBe(`a: "x\\u0001y"\n`);
  });
});
