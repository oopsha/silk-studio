import { tKey } from "@silk-studio/workbench/platform/i18n/activeLocale.ts";

const WRITE_SQL_PATTERN =
  /^\s*(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|call|exec|execute|comment)\b/i;
const PROCEDURAL_SQL_PATTERN = /^\s*(declare|begin|do)\b/i;
const NESTED_WRITE_SQL_PATTERN =
  /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|call|exec|execute|comment)\b/i;

/** DDL/DCL keywords — the subset of {@link WRITE_SQL_PATTERN} that Oracle/MySQL implicitly
 *  commit on execution (see `driverAutoCommitsDdl` in sqlDialect.ts). `call`/`exec`/
 *  `execute` and the DML keywords are left out: those run inside the normal transaction. */
const DDL_SQL_PATTERN =
  /^\s*(drop|alter|create|truncate|grant|revoke|comment)\b/i;

/** One leading `-- ...` line comment (through its newline, or to end of string) or one leading
 *  `/* ... *\/` block comment, anchored at the start of the (remaining) input. */
const LEADING_COMMENT_PATTERN = /^\s*(--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)/;

/**
 * Strips leading SQL comments/whitespace so {@link isWriteSql} can see the real first keyword —
 * `"-- note\nDELETE FROM t"` must still be classified as a write. Mirrors the JDBC agent's own
 * `stripLeadingComments` (Main.java), which gates the actual read-only-mode DML block server-side
 * — this client-side copy only drives the status bar's dirty indicator, so it's UX-only here, but
 * kept in sync with the server logic to avoid the two disagreeing.
 */
function stripLeadingComments(sql: string): string {
  let rest = sql;
  for (;;) {
    const match = rest.match(LEADING_COMMENT_PATTERN);
    if (!match) return rest;
    rest = rest.slice(match[0].length);
  }
}

export function isWriteSql(sql: string): boolean {
  const statements = splitSqlStatementsForWriteDetection(sql);
  return statements.some(isSingleStatementWriteSql);
}

function isSingleStatementWriteSql(sql: string): boolean {
  const statement = stripLeadingComments(sql);
  if (WRITE_SQL_PATTERN.test(statement)) return true;

  // Procedural blocks can contain writes even though their first token is not DML.
  // Check the body so read-only enforcement and pending-transaction tracking see them.
  return (
    PROCEDURAL_SQL_PATTERN.test(statement) &&
    NESTED_WRITE_SQL_PATTERN.test(statement)
  );
}

/**
 * SQL Server Execute Script sends a whole GO batch at once. Inspect semicolon-separated
 * statements in that batch so a leading context command such as `USE database` does not
 * hide a later write from read-only checks and pending-transaction tracking. Keep strings,
 * quoted identifiers, and comments intact while finding statement boundaries.
 */
function splitSqlStatementsForWriteDetection(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inBracketIdentifier = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];

    if (inLineComment) {
      if (char === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }
    if (inSingle) {
      if (char === "'" && next === "'") index += 1;
      else if (char === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (char === '"' && next === '"') index += 1;
      else if (char === '"') inDouble = false;
      continue;
    }
    if (inBracketIdentifier) {
      if (char === "]" && next === "]") index += 1;
      else if (char === "]") inBracketIdentifier = false;
      continue;
    }

    if (char === "-" && next === "-") {
      inLineComment = true;
      index += 1;
    } else if (char === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
    } else if (char === "'") {
      inSingle = true;
    } else if (char === '"') {
      inDouble = true;
    } else if (char === "[") {
      inBracketIdentifier = true;
    } else if (char === ";") {
      statements.push(sql.slice(start, index));
      start = index + 1;
    }
  }

  statements.push(sql.slice(start));
  return statements;
}

/**
 * True only when running `sql` a second time cannot change data: it starts as a query and no
 * write keyword (or `INTO`) appears outside strings and comments. Errs towards false, e.g. for
 * a column named `comment`, a procedure called without `EXEC`, or any unrecognised statement.
 */
export function isRepeatableReadSql(sql: string): boolean {
  const code = codeOnly(sql);
  return (
    /^[\s(]*(select|with|show|explain|describe)\b/i.test(code) &&
    !NESTED_WRITE_SQL_PATTERN.test(code) &&
    !/\binto\b/i.test(code) &&
    !/;\s*\S/.test(code)
  );
}

/** `sql` without string literals and comments, for keyword checks. */
function codeOnly(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
}

/** True when a COMMIT statement appears anywhere in `sql`. */
export function containsCommit(sql: string): boolean {
  return /(^|[;\r\n]|\bbegin\b|\belse\b)\s*commit\b/i.test(codeOnly(sql));
}

/** True when the last statement of `sql` is a COMMIT, so nothing runs after it. */
export function endsWithCommit(sql: string): boolean {
  return /(^|[;\r\n])\s*commit(\s+(work|transaction|tran))?[\s;]*$/i.test(codeOnly(sql));
}

/** True for an Oracle anonymous block (`BEGIN ...` / `DECLARE ...`). */
export function isPlsqlBlockSql(sql: string): boolean {
  return /^(declare|begin)\b/i.test(stripLeadingComments(sql).trimStart());
}

/** True for a PostgreSQL anonymous block (`DO $$ ... $$`). */
export function isDoBlockSql(sql: string): boolean {
  return /^do\b/i.test(stripLeadingComments(sql).trimStart());
}

export function isDdlSql(sql: string): boolean {
  return DDL_SQL_PATTERN.test(stripLeadingComments(sql));
}

export function assertReadOnlyQueryAllowed(sql: string, readOnly: boolean): void {
  if (!readOnly) return;
  if (isWriteSql(sql)) {
    throw new Error(tKey("app.query.readOnlyBlocked"));
  }
}
