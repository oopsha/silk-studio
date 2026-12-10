package com.silk.jdbcagent;

import java.sql.SQLException;
import java.sql.SQLWarning;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;

/**
 * What the user's SQL printed, picked out of a statement's JDBC warning chain: SQL Server
 * {@code PRINT}/{@code RAISERROR}, PostgreSQL {@code RAISE}, MySQL {@code SIGNAL}. Warnings the
 * database raised on its own are not returned.
 */
final class ServerWarnings {
  private static final int MAX_LINES = 10_000;

  private ServerWarnings() {}

  /** Newline separated, or null when nothing was printed. Never fails the statement. */
  static String readUserOutput(Statement statement, DbDialect dialect) {
    List<String> output = new ArrayList<>();
    try {
      for (SQLWarning warning = statement.getWarnings();
          warning != null && output.size() < MAX_LINES;
          warning = warning.getNextWarning()) {
        String message = warning.getMessage();
        if (message != null && isUserOutput(warning, dialect)) output.add(message);
      }
    } catch (SQLException ignored) {
      return null;
    }
    return output.isEmpty() ? null : String.join("\n", output);
  }

  private static boolean isUserOutput(SQLWarning warning, DbDialect dialect) {
    int code = warning.getErrorCode();
    // PRINT has message number 0, RAISERROR with free text 50000.
    if (dialect instanceof SqlServerDialect) return code == 0 || code == 50000;
    // ER_SIGNAL_WARN
    if (dialect instanceof MySqlCompatibleDialect) return code == 1642;
    return "exec_stmt_raise".equals(postgresRoutine(warning));
  }

  /** The server routine behind a PostgreSQL notice. Reflective: the driver loads at runtime. */
  private static Object postgresRoutine(SQLWarning warning) {
    try {
      Object detail = warning.getClass().getMethod("getServerErrorMessage").invoke(warning);
      return detail == null ? null : detail.getClass().getMethod("getRoutine").invoke(detail);
    } catch (ReflectiveOperationException ignored) {
      return null;
    }
  }
}
