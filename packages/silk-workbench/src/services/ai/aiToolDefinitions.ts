import type { AiToolDefinition } from "./aiToolTypes";

// Tool definitions are sent with every request, so these stay short; the system prompt
// (aiContextService) explains when to pass them.
const CONNECTION_NAME = {
  type: "string",
  description: "Connection profile name. Omit only when a single profile is connected.",
};
const CATALOG_NAME = {
  type: "string",
  description: "SQL Server only: the database the object is in.",
};

/** Read-only DB tools for PL/SQL / object analysis (v1). */
export const AI_DB_TOOL_DEFINITIONS: readonly AiToolDefinition[] = [
  {
    name: "get_plsql_source",
    description:
      "Fetch the DDL/source of a stored PL/SQL object (procedure, function, or package spec/body) from the connected database.",
    parameters: {
      type: "object",
      properties: {
        connectionName: CONNECTION_NAME,
        catalogName: CATALOG_NAME,
        schema: {
          type: "string",
          description: "Schema/owner name (e.g. HR).",
        },
        name: {
          type: "string",
          description: "Object name (e.g. PKG_ORDERS).",
        },
        kind: {
          type: "string",
          enum: ["procedure", "function", "package"],
          description: "Object kind.",
        },
        packageBody: {
          type: "boolean",
          description:
            "When kind is package: true for PACKAGE BODY, false/omit for PACKAGE (spec).",
        },
      },
      required: ["schema", "name", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "list_object_dependencies",
    description:
      "List compile-time dependencies (referenced tables, views, packages, etc.) for a stored object using database dictionary metadata.",
    parameters: {
      type: "object",
      properties: {
        connectionName: CONNECTION_NAME,
        catalogName: CATALOG_NAME,
        schema: { type: "string" },
        name: { type: "string" },
        kind: {
          type: "string",
          enum: ["procedure", "function", "package"],
        },
        packageBody: {
          type: "boolean",
          description:
            "When kind is package: true for PACKAGE BODY, false/omit for PACKAGE (spec).",
        },
      },
      required: ["schema", "name", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "get_table_columns",
    description:
      "List columns (name and type) for a table or view in the connected database.",
    parameters: {
      type: "object",
      properties: {
        connectionName: CONNECTION_NAME,
        catalogName: CATALOG_NAME,
        schema: { type: "string" },
        table: {
          type: "string",
          description: "Table or view name.",
        },
      },
      required: ["schema", "table"],
      additionalProperties: false,
    },
  },
  {
    name: "get_table_structure",
    description:
      "Fetch a table's comment, primary key/unique/check constraints, indexes, foreign keys, tables referencing it, and triggers. Use before writing joins, tuning, or judging the impact of a change. For columns use get_table_columns.",
    parameters: {
      type: "object",
      properties: {
        connectionName: CONNECTION_NAME,
        catalogName: CATALOG_NAME,
        schema: { type: "string" },
        table: {
          type: "string",
          description: "Table name.",
        },
      },
      required: ["schema", "table"],
      additionalProperties: false,
    },
  },
  {
    name: "get_object_ddl",
    description:
      "Fetch DDL for a database object (table, view, procedure, function, or package).",
    parameters: {
      type: "object",
      properties: {
        connectionName: CONNECTION_NAME,
        catalogName: CATALOG_NAME,
        schema: { type: "string" },
        name: { type: "string" },
        kind: {
          type: "string",
          enum: ["table", "view", "procedure", "function", "package"],
        },
        packageBody: {
          type: "boolean",
          description:
            "When kind is package: true for PACKAGE BODY, false/omit for PACKAGE (spec).",
        },
      },
      required: ["schema", "name", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "find_object_by_name",
    description:
      "Find a table or view by its exact name in every schema (and SQL Server database) of every connected profile. Returns all matches with connectionName, schema and catalogName. Tables and views only.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Exact table or view name (case-sensitive per the database's own rules).",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "search_objects",
    description:
      "Search objects of any kind by part of their name; tables and views also by their own comment or their columns' comments, so business terms work. Results are best first. matchedOn tells what matched: name, the object's comment, or only a column's comment (weak: usually another table that just refers to it).",
    parameters: {
      type: "object",
      properties: {
        terms: {
          type: "array",
          items: { type: "string" },
          description:
            "1 to 4 terms; an object matching any of them is returned, those matching more come first. Each is a literal part of a name or comment, at least 2 characters, no wildcards. Give one word per term, and add synonyms and likely abbreviations in both the user's language and English — e.g. for an employee table: [\"사원\", \"직원\", \"EMP\"].",
        },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "table",
              "view",
              "procedure",
              "function",
              "package",
              "trigger",
              "index",
              "sequence",
              "synonym",
              "type",
            ],
          },
          description:
            "Only these kinds. Pass it whenever you know what you are looking for — it makes the search faster. Omit for every kind.",
        },
        connectionName: {
          type: "string",
          description:
            "Only this connection profile (its display name in the Explorer). Omit to search every connected profile.",
        },
      },
      required: ["terms"],
      additionalProperties: false,
    },
  },
  {
    name: "open_object_editor",
    description:
      "Open an object's editor tab on its Properties view, like double-clicking it in the Explorer. Runs no query and does not fill the Data tab.",
    parameters: {
      type: "object",
      properties: {
        connectionName: CONNECTION_NAME,
        catalogName: CATALOG_NAME,
        schema: { type: "string" },
        name: { type: "string" },
        kind: {
          type: "string",
          enum: ["table", "view", "procedure", "function", "package"],
        },
      },
      required: ["schema", "name", "kind"],
      additionalProperties: false,
    },
  },
] as const;
