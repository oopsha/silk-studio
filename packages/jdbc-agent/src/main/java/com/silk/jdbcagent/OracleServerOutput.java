package com.silk.jdbcagent;

import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Types;

/**
 * Reads Oracle's {@code DBMS_OUTPUT} buffer around a statement. Failures are swallowed: showing
 * the output is a convenience and must never fail the statement itself.
 */
final class OracleServerOutput {
  private static final int MAX_LINES = 10_000;

  private OracleServerOutput() {}

  /** Empties the buffer and turns output on. Returns false when the session cannot use it. */
  static boolean reset(Connection connection) {
    try (Statement statement = connection.createStatement()) {
      statement.execute("BEGIN DBMS_OUTPUT.DISABLE; DBMS_OUTPUT.ENABLE(NULL); END;");
      return true;
    } catch (SQLException error) {
      return false;
    }
  }

  /** Every buffered line joined with newlines (in one round trip), or null when empty. */
  static String read(Connection connection) {
    String block =
        "DECLARE V_LINE VARCHAR2(32767); V_STATUS INTEGER; V_TEXT CLOB; V_COUNT PLS_INTEGER := 0; "
            + "BEGIN LOOP DBMS_OUTPUT.GET_LINE(V_LINE, V_STATUS); "
            + "EXIT WHEN V_STATUS <> 0 OR V_COUNT >= " + MAX_LINES + "; "
            + "V_TEXT := V_TEXT || V_LINE || CHR(10); V_COUNT := V_COUNT + 1; "
            + "END LOOP; ? := V_TEXT; END;";
    try (CallableStatement call = connection.prepareCall(block)) {
      call.registerOutParameter(1, Types.CLOB);
      call.execute();
      String text = call.getString(1);
      if (text == null || text.isEmpty()) return null;
      return text.endsWith("\n") ? text.substring(0, text.length() - 1) : text;
    } catch (SQLException error) {
      return null;
    }
  }
}
