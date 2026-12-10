package com.silk.jdbcagent;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.time.LocalTime;
import java.time.format.DateTimeFormatter;
import java.sql.Connection;
import java.sql.Clob;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLNonTransientConnectionException;
import java.sql.SQLRecoverableException;
import java.sql.SQLTransientConnectionException;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

public final class Main {
  private static final DateTimeFormatter RESULT_TIMESTAMP_FORMAT =
      DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
  private static final DateTimeFormatter RESULT_TIME_FORMAT =
      DateTimeFormatter.ofPattern("HH:mm:ss");
  private static final ObjectMapper MAPPER = new ObjectMapper();

  /**
   * One single-thread executor per {@code connectionId}, created lazily and reused for the life
   * of the process (profiles reconnect with the same id, so the thread just sits idle between
   * sessions — cheap, and avoids any shutdown-ordering race with in-flight work on that id).
   *
   * <p>Every request that carries a {@code connectionId} (open/close/metadata/columns/ddl/
   * execute/…) is dispatched onto that connection's own thread instead of being handled inline
   * on the stdin-reading thread. This is what lets two different profiles' work run truly in
   * parallel while keeping a hard guarantee the old inline-dispatch relied on implicitly: a
   * {@link Connection} is only ever touched by one thread — its own connection's thread — for
   * its whole lifetime, so no explicit locking is needed around session state. {@code
   * query.execute} shares this same per-connection thread (rather than a separate global one)
   * precisely so it can never run concurrently with a metadata call against the same Connection.
   *
   * <p>{@code query.cancel} is the one exception: it must reach {@link Statement#cancel()} while
   * that connection's thread may still be busy running the query being cancelled, so it bypasses
   * this dispatch entirely and runs inline on the stdin-reading thread — safe because {@code
   * cancel()} is specified to be callable from a different thread while a statement executes.
   */
  private static final Map<String, ExecutorService> CONNECTION_EXECUTORS =
      new ConcurrentHashMap<>();

  private static ExecutorService executorFor(String connectionId) {
    return CONNECTION_EXECUTORS.computeIfAbsent(
        connectionId,
        id ->
            Executors.newSingleThreadExecutor(
                (runnable) -> {
                  Thread thread = new Thread(runnable, "jdbc-agent-conn-" + id);
                  thread.setDaemon(true);
                  return thread;
                }));
  }

  /** For the handful of RPCs with no {@code connectionId} (e.g. {@code connection.test}, which
   * opens its own ad-hoc connection) — keeps them off the stdin-reading thread without needing a
   * dedicated single-thread executor each. */
  private static final ExecutorService MISC_EXECUTOR =
      Executors.newCachedThreadPool(
          (runnable) -> {
            Thread thread = new Thread(runnable, "jdbc-agent-misc");
            thread.setDaemon(true);
            return thread;
          });

  private Main() {}

  public static void main(String[] args) {
    SslTrustStoreSupport.installWindowsRootTrustIfApplicable();

    if (args.length >= 1 && "--serve".equals(args[0])) {
      runServer();
      return;
    }

    if (args.length < 2 || !"query.execute".equals(args[0])) {
      System.err.println("Usage: java -jar jdbc-agent-all.jar --serve");
      System.err.println("   or: java -jar jdbc-agent-all.jar query.execute \"<sql>\"");
      System.exit(2);
      return;
    }

    String sql = args[1];
    try (AgentRuntime runtime = new AgentRuntime()) {
      ObjectNode openParams = MAPPER.createObjectNode();
      openParams.put("connectionId", "cli");
      String connectionId = runtime.openConnection(openParams);
      ObjectNode execParams = MAPPER.createObjectNode();
      execParams.put("connectionId", connectionId);
      System.out.println(MAPPER.writeValueAsString(runtime.executeQuery(sql, execParams)));
    } catch (SQLException error) {
      System.err.println(formatSqlError(error));
      System.exit(1);
    } catch (Exception error) {
      System.err.println(error.getMessage() == null ? "Query failed." : error.getMessage());
      System.exit(1);
    }
  }

  private static void runServer() {
    try (AgentRuntime runtime = new AgentRuntime();
         BufferedReader reader =
             new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
         PrintWriter writer =
             new PrintWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8), true)) {
      String line;
      while ((line = reader.readLine()) != null) {
        if (line.isBlank()) {
          continue;
        }

        final JsonNode request;
        try {
          request = MAPPER.readTree(line);
        } catch (Throwable error) {
          ObjectNode response = MAPPER.createObjectNode();
          response.putNull("id");
          response.put("ok", false);
          ObjectNode err = response.putObject("error");
          err.put("message", describeThrowable(error, "Invalid request."));
          writeResponse(writer, response);
          continue;
        }

        String method = request.path("method").asText("");

        // query.cancel must reach Statement#cancel() even while that connection's own thread is
        // still busy running the query being cancelled — see CONNECTION_EXECUTORS's doc comment.
        if ("query.cancel".equals(method) || "query.importStatus".equals(method)) {
          writeResponse(writer, handleRequest(runtime, request));
          continue;
        }

        // No connectionId yet to key a session thread on — trivial/instant, handle inline so
        // the shutdown-loop-break below stays simple and synchronous.
        if ("agent.ping".equals(method) || "agent.shutdown".equals(method)) {
          ObjectNode response = handleRequest(runtime, request);
          writeResponse(writer, response);
          if (response.path("result").path("shutdown").asBoolean(false)) {
            break;
          }
          continue;
        }

        // Everything else (open/close/metadata/columns/ddl/execute/…) runs on its connection's
        // own thread so one profile's slow round trip never blocks another's — see
        // CONNECTION_EXECUTORS's doc comment for the full reasoning.
        String connectionId = request.path("params").path("connectionId").asText("").trim();
        long agentRequestId = JdbcDiagnostics.nextRequestId();
        long queuedAtNanos = System.nanoTime();
        // Register before queueing so cancellation also works while earlier work is still running.
        if ("query.importRows".equals(method)
            || "query.exportResult".equals(method)
            || "query.count".equals(method)) {
          runtime.registerImport(request.path("params"));
        }
        ExecutorService executor =
            connectionId.isEmpty() ? MISC_EXECUTOR : executorFor(connectionId);
        executor.execute(
            () -> {
              long startedAtNanos = System.nanoTime();
              JdbcDiagnostics.setCurrentRequest(agentRequestId);
              ObjectNode response = null;
              try {
                response = handleRequest(runtime, request);
              } finally {
                long finishedAtNanos = System.nanoTime();
                JdbcDiagnostics.logSlowRequest(
                    agentRequestId,
                    method,
                    queuedAtNanos,
                    startedAtNanos,
                    finishedAtNanos,
                    response != null && response.path("ok").asBoolean(false));
                JdbcDiagnostics.clearCurrentRequest();
              }
              if (response != null) writeResponse(writer, response);
            });
      }
    } catch (Throwable error) {
      System.err.println(describeThrowable(error, "jdbc-agent server failed."));
      System.exit(1);
    } finally {
      MISC_EXECUTOR.shutdownNow();
      for (ExecutorService executor : CONNECTION_EXECUTORS.values()) {
        executor.shutdownNow();
      }
      try {
        MISC_EXECUTOR.awaitTermination(2, TimeUnit.SECONDS);
        for (ExecutorService executor : CONNECTION_EXECUTORS.values()) {
          executor.awaitTermination(2, TimeUnit.SECONDS);
        }
      } catch (InterruptedException ignored) {
        Thread.currentThread().interrupt();
      }
    }
  }

  private static void writeResponse(PrintWriter writer, ObjectNode response) {
    synchronized (writer) {
      try {
        writer.println(MAPPER.writeValueAsString(response));
      } catch (Exception error) {
        System.err.println(describeThrowable(error, "Failed to write response."));
      }
    }
  }

  private static String describeThrowable(Throwable error, String fallback) {
    String message = error.getMessage();
    if (message != null && !message.isBlank()) {
      return message;
    }
    return error.getClass().getSimpleName() + (fallback == null ? "" : ": " + fallback);
  }

  private static ObjectNode handleRequest(AgentRuntime runtime, JsonNode request) {
    String method = request.path("method").asText("");
    JsonNode id = request.get("id");
    JsonNode params = request.path("params");

    ObjectNode response = MAPPER.createObjectNode();
    response.set("id", id == null ? MAPPER.nullNode() : id);

    try {
      switch (method) {
        case "agent.ping" -> {
          response.put("ok", true);
          ObjectNode result = response.putObject("result");
          result.put("message", "pong");
        }
        case "connection.open" -> {
          String connectionId = runtime.openConnection(params);
          response.put("ok", true);
          ObjectNode result = response.putObject("result");
          result.put("connected", true);
          result.put("connectionId", connectionId);
        }
        case "connection.close" -> {
          runtime.closeConnection(requireConnectionId(params));
          response.put("ok", true);
          ObjectNode result = response.putObject("result");
          result.put("connected", false);
        }
        case "connection.test" -> {
          runtime.testConnection(params);
          response.put("ok", true);
          ObjectNode result = response.putObject("result");
          result.put("connected", true);
          result.put("message", "Connection successful.");
        }
        case "connection.metadata" -> {
          response.put("ok", true);
          response.set("result", runtime.listMetadata(params));
        }
        case "connection.prefetchCatalog" -> {
          response.put("ok", true);
          response.set("result", runtime.prefetchCatalog(params));
        }
        case "connection.findObjectsByName" -> {
          response.put("ok", true);
          response.set("result", runtime.findObjectsByName(params));
        }
        case "connection.columns" -> {
          response.put("ok", true);
          response.set("result", runtime.listColumns(params));
        }
        case "connection.arguments" -> {
          response.put("ok", true);
          response.set("result", runtime.listArguments(params));
        }
        case "connection.packageMembers" -> {
          response.put("ok", true);
          response.set("result", runtime.listPackageMembers(params));
        }
        case "connection.primaryKeys" -> {
          response.put("ok", true);
          response.set("result", runtime.listPrimaryKeys(params));
        }
        case "connection.indexes" -> {
          response.put("ok", true);
          response.set("result", runtime.listIndexes(params));
        }
        case "connection.tableComment" -> {
          response.put("ok", true);
          response.set("result", runtime.getTableComment(params));
        }
        case "connection.foreignKeys" -> {
          response.put("ok", true);
          response.set("result", runtime.listForeignKeys(params));
        }
        case "connection.references" -> {
          response.put("ok", true);
          response.set("result", runtime.listReferences(params));
        }
        case "connection.constraints" -> {
          response.put("ok", true);
          response.set("result", runtime.listConstraints(params));
        }
        case "connection.triggers" -> {
          response.put("ok", true);
          response.set("result", runtime.listTriggers(params));
        }
        case "connection.ddl" -> {
          response.put("ok", true);
          response.set("result", runtime.fetchObjectDdl(params));
        }
        case "connection.compile" -> {
          response.put("ok", true);
          response.set("result", runtime.compileObject(params));
        }
        case "connection.dependencies" -> {
          response.put("ok", true);
          response.set("result", runtime.listObjectDependencies(params));
        }
        case "connection.dependents" -> {
          response.put("ok", true);
          response.set("result", runtime.listObjectDependents(params));
        }
        case "query.prepareMybatis" -> {
          response.put("ok", true);
          response.set("result", MybatisScript.prepare(params));
        }
        case "query.execute" -> {
          String sql = params.path("sql").asText("").trim();
          if (sql.isEmpty()) {
            throw new RuntimeException("Missing params.sql");
          }
          response.put("ok", true);
          response.set("result", runtime.executeQuery(sql, params));
        }
        case "query.executePaged" -> {
          String sql = params.path("sql").asText("").trim();
          if (sql.isEmpty()) {
            throw new RuntimeException("Missing params.sql");
          }
          response.put("ok", true);
          response.set("result", runtime.executePagedQuery(sql, params));
        }
        case "query.importRows" -> {
          response.put("ok", true);
          response.set("result", runtime.importRows(params));
        }
        case "query.exportResult" -> {
          String sql = params.path("sql").asText("").trim();
          if (sql.isEmpty()) {
            throw new RuntimeException("Missing params.sql");
          }
          response.put("ok", true);
          response.set("result", runtime.exportResult(sql, params));
        }
        case "query.count" -> {
          String sql = params.path("sql").asText("").trim();
          if (sql.isEmpty()) {
            throw new RuntimeException("Missing params.sql");
          }
          response.put("ok", true);
          response.set("result", runtime.countRows(sql, params));
        }
        case "query.importStatus" -> {
          response.put("ok", true);
          response.set("result", runtime.importStatus(params));
        }
        case "query.cancel" -> {
          boolean cancelled = runtime.cancelActiveQuery(requireConnectionId(params));
          response.put("ok", true);
          ObjectNode result = response.putObject("result");
          result.put("cancelled", cancelled);
        }
        case "connection.commit" -> {
          response.put("ok", true);
          response.set("result", runtime.commitConnection(params));
        }
        case "connection.rollback" -> {
          response.put("ok", true);
          response.set("result", runtime.rollbackConnection(params));
        }
        case "connection.setCatalog" -> {
          response.put("ok", true);
          response.set("result", runtime.setCatalog(params));
        }
        case "connection.setSchema" -> {
          response.put("ok", true);
          response.set("result", runtime.setSchema(params));
        }
        case "agent.shutdown" -> {
          response.put("ok", true);
          ObjectNode result = response.putObject("result");
          result.put("shutdown", true);
        }
        default -> throw new RuntimeException("Unknown method: " + method);
      }
    } catch (SQLException error) {
      response.put("ok", false);
      ObjectNode err = response.putObject("error");
      err.put("message", formatSqlError(error));
      err.put("sqlState", error.getSQLState());
      err.put("errorCode", error.getErrorCode());
      // Only expose a reconnect signal for JDBC's explicit connection-failure contract. Do not
      // infer it from vendor message text: localized/version-specific wording is not stable.
      err.put("connectionLost", isExplicitConnectionFailure(error));
    } catch (Throwable error) {
      // Broad on purpose: classpath/driver failures surface as Errors (e.g.
      // NoClassDefFoundError), and letting those escape would take down the whole
      // long-lived --serve process instead of just failing this one request.
      response.put("ok", false);
      ObjectNode err = response.putObject("error");
      err.put("message", describeThrowable(error, "Request failed."));
    }

    return response;
  }

  private static String requireConnectionId(JsonNode params) {
    String connectionId = params.path("connectionId").asText("").trim();
    if (connectionId.isEmpty()) {
      throw new RuntimeException("Missing params.connectionId");
    }
    return connectionId;
  }

  /** One live JDBC session keyed by {@code connectionId}. */
  private static final class Session {
    final String id;
    Connection connection;
    DbDialect dialect;
    /** In-flight statement for cancel; visible across threads. */
    volatile Statement activeStatement;

    Session(String id) {
      this.id = id;
    }

    void closeQuietly() {
      Statement statement = activeStatement;
      activeStatement = null;
      if (statement != null) {
        try {
          statement.cancel();
        } catch (SQLException ignored) {
        }
        try {
          statement.close();
        } catch (SQLException ignored) {
        }
      }
      Connection conn = connection;
      connection = null;
      if (conn != null) {
        try {
          if (!conn.isClosed()) {
            rollbackBeforeClose(conn);
            conn.close();
          }
        } catch (SQLException ignored) {
        }
      }
    }
  }

  /**
   * Closing a session must never commit: Oracle's driver commits an open transaction on
   * {@code close()}, unlike the others. A dead connection is skipped (the server rolls it back)
   * so that cleanup does not wait on its socket.
   */
  private static void rollbackBeforeClose(Connection conn) {
    try {
      if (!conn.getAutoCommit() && conn.isValid(2)) {
        conn.rollback();
      }
    } catch (SQLException ignored) {
    }
  }

  private static final class AgentRuntime implements AutoCloseable {
    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final Map<String, TableImport.Progress> imports = new ConcurrentHashMap<>();
    private final int timeoutSeconds = intEnv("SILK_DB_QUERY_TIMEOUT_SEC", 30);
    private final int maxRows = intEnv("SILK_DB_MAX_ROWS", 200);

    /**
     * Opens (or replaces) a session. Client may supply {@code connectionId}; otherwise a UUID is
     * generated. Returns the id used.
     */
    String openConnection(JsonNode params) throws SQLException {
      String connectionId = params.path("connectionId").asText("").trim();
      if (connectionId.isEmpty()) {
        connectionId = UUID.randomUUID().toString();
      }

      String url = resolveCredential(params, "url", "SILK_DB_URL");
      String user = resolveCredential(params, "user", "SILK_DB_USER");
      String password = resolvePassword(params);
      if (url == null || url.isBlank()) {
        throw new RuntimeException(
            "Missing JDBC URL. Provide connection.open params.url or SILK_DB_URL.");
      }
      DbDialect dialect = DbDialects.forUrl(url);
      if (!(dialect instanceof SqliteDialect) && (user == null || user.isBlank())) {
        throw new RuntimeException(
            "Missing JDBC user. Provide connection.open params.user or SILK_DB_USER.");
      }
      if (password == null) {
        password = "";
      }

      Session previous = sessions.remove(connectionId);
      if (previous != null) {
        previous.closeQuietly();
      }

      Properties connProps = new Properties();
      if (user != null && !user.isBlank()) {
        connProps.setProperty("user", user);
        connProps.setProperty("password", password);
      }
      if (dialect instanceof OracleDialect) {
        // Oracle's driver reports getColumns() REMARKS as NULL unless this is set.
        connProps.setProperty("remarksReporting", "true");
      }
      Connection connection =
          connProps.isEmpty() ? DriverManager.getConnection(url) : DriverManager.getConnection(url, connProps);
      dialect.afterConnect(connection, params);
      setNetworkTimeoutQuietly(connection, timeoutSeconds);

      Session session = new Session(connectionId);
      session.connection = connection;
      session.dialect = dialect;
      sessions.put(connectionId, session);
      return connectionId;
    }

    Session requireSession(JsonNode params) throws SQLException {
      return requireSession(requireConnectionId(params));
    }

    Session requireSession(String connectionId) throws SQLException {
      Session session = sessions.get(connectionId);
      if (session == null
          || session.connection == null
          || session.connection.isClosed()) {
        sessions.remove(connectionId);
        throw new SQLException(
            "Connection is not open ("
                + connectionId
                + "). Connect a database profile in the Connections explorer.");
      }
      return session;
    }

    /**
     * Reads and validates {@code params.catalog} (present on most metadata RPCs). Returns
     * {@code null} when absent — callers then fall back to the connection's current catalog,
     * matching pre-catalog-parameter behavior. Never calls {@code connection.setCatalog()} —
     * that would mutate this session for every other tab sharing the connection.
     */
    static String readCatalog(JsonNode params) {
      String catalog = params.path("catalog").asText("").trim();
      if (catalog.isEmpty()) {
        return null;
      }
      CatalogQualifier.requireSafe(catalog);
      return catalog;
    }

    void closeConnection(String connectionId) {
      Session session = sessions.remove(connectionId);
      if (session != null) {
        session.closeQuietly();
      }
    }

    void testConnection(JsonNode params) throws SQLException {
      String url = resolveCredential(params, "url", "SILK_DB_URL");
      String user = resolveCredential(params, "user", "SILK_DB_USER");
      String password = resolvePassword(params);
      if (url == null || url.isBlank()) {
        throw new RuntimeException(
            "Missing JDBC URL. Provide connection.test params.url or SILK_DB_URL.");
      }
      DbDialect testDialect = DbDialects.forUrl(url);
      if (!(testDialect instanceof SqliteDialect) && (user == null || user.isBlank())) {
        throw new RuntimeException(
            "Missing JDBC user. Provide connection.test params.user or SILK_DB_USER.");
      }
      if (password == null) {
        password = "";
      }
      try (Connection testConnection =
          user == null || user.isBlank()
              ? DriverManager.getConnection(url)
              : DriverManager.getConnection(url, user, password)) {
        // Also apply catalog/schema during test so an invalid namespace surfaces as a test
        // failure rather than only showing up later on the real connect.
        testDialect.afterConnect(testConnection, params);
        testDialect.testConnection(testConnection, timeoutSeconds);
      }
    }

    void applyConnectionSettings(Session session, JsonNode params) throws SQLException {
      if (session.connection == null || session.connection.isClosed()) {
        return;
      }
      if (params.has("autoCommit")) {
        session.connection.setAutoCommit(params.path("autoCommit").asBoolean(true));
      }
      if (params.has("readOnly")) {
        boolean readOnly = params.path("readOnly").asBoolean(false);
        // Skip the call entirely when the value isn't actually changing. This is called before
        // every single statement (not just the first in a session), and pgJDBC's setReadOnly()
        // unconditionally rejects being called at all once a transaction is open — regardless of
        // whether the value is actually different — so re-asserting the same value on the 2nd+
        // statement of a script/multi-statement save under autoCommit=false previously failed
        // with "Cannot change transaction read-only property in the middle of a transaction."
        if (session.connection.isReadOnly() != readOnly) {
          session.connection.setReadOnly(readOnly);
        }
      }
    }

    /**
     * Commits the current JDBC transaction when auto-commit is off.
     * When auto-commit is on, returns {@code committed:false, skipped:true} (nothing pending).
     */
    ObjectNode commitConnection(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      ObjectNode result = MAPPER.createObjectNode();
      Connection connection = session.connection;
      if (connection == null || connection.isClosed()) {
        throw new SQLException("Connection is closed.");
      }
      if (connection.getAutoCommit()) {
        result.put("committed", false);
        result.put("skipped", true);
        result.put("reason", "autoCommit");
        return result;
      }
      connection.commit();
      result.put("committed", true);
      result.put("skipped", false);
      return result;
    }

    /**
     * Rolls back the current JDBC transaction when auto-commit is off.
     * When auto-commit is on, returns {@code rolledBack:false, skipped:true} (nothing to undo).
     */
    ObjectNode rollbackConnection(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      ObjectNode result = MAPPER.createObjectNode();
      Connection connection = session.connection;
      if (connection == null || connection.isClosed()) {
        throw new SQLException("Connection is closed.");
      }
      if (connection.getAutoCommit()) {
        result.put("rolledBack", false);
        result.put("skipped", true);
        result.put("reason", "autoCommit");
        return result;
      }
      connection.rollback();
      result.put("rolledBack", true);
      result.put("skipped", false);
      return result;
    }

    /**
     * Sets the JDBC session catalog (SQL Server / MySQL database). Session-only —
     * does not change connection profile defaults on the client.
     */
    ObjectNode setCatalog(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      ObjectNode result = MAPPER.createObjectNode();
      Connection connection = session.connection;
      if (connection == null || connection.isClosed()) {
        throw new SQLException("Connection is closed.");
      }
      String catalog = params.path("catalog").asText("").trim();
      if (catalog.isEmpty()) {
        throw new RuntimeException("Missing params.catalog");
      }
      connection.setCatalog(catalog);
      String current = connection.getCatalog();
      if (current != null && !current.isBlank()) {
        result.put("catalog", current);
      } else {
        result.put("catalog", catalog);
      }
      return result;
    }

    /**
     * Switches the session's current schema (Oracle {@code ALTER SESSION SET CURRENT_SCHEMA} /
     * PostgreSQL {@code SET search_path}). Session-only — does not change connection profile
     * defaults on the client. Throws for dialects with no post-connect schema switch (see {@link
     * DbDialect#setSchema}).
     */
    ObjectNode setSchema(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      ObjectNode result = MAPPER.createObjectNode();
      Connection connection = session.connection;
      if (connection == null || connection.isClosed()) {
        throw new SQLException("Connection is closed.");
      }
      String schema = params.path("schema").asText("").trim();
      if (schema.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      String current = session.dialect.setSchema(connection, schema);
      result.put("schema", current != null && !current.isBlank() ? current : schema);
      return result;
    }

    ObjectNode listMetadata(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      Connection connection = session.connection;
      DbDialect dialect = session.dialect;
      String schemaFilter = params.path("schema").asText("").trim();
      String catalogFilter = readCatalog(params);
      boolean includeSecondaryKinds = params.path("includeSecondaryKinds").asBoolean(true);

      // SQL Server (and similar): top-level request returns catalog/database names only.
      if (dialect.usesCatalogExplorer()
          && schemaFilter.isEmpty()
          && catalogFilter == null) {
        ArrayNode catalogs = MAPPER.createArrayNode();
        long catalogStartedAtNanos = System.nanoTime();
        for (String catalogName : dialect.listCatalogNames(connection)) {
          catalogs.addObject().put("name", catalogName);
        }
        JdbcDiagnostics.logSlowOperation(
            "metadata.listCatalogNames", catalogStartedAtNanos, "count=" + catalogs.size());
        ObjectNode result = MAPPER.createObjectNode();
        result.set("schemas", MAPPER.createArrayNode());
        result.set("catalogs", catalogs);
        String current = connection.getCatalog();
        if (current != null && !current.isBlank()) {
          result.put("currentCatalog", current);
        }
        return result;
      }

      // Never connection.setCatalog(catalogFilter) here — this Connection is shared by every
      // tab bound to this profile, and this RPC is a read. Each dialect scopes its own
      // getSchemas/getTables/raw-SQL calls to `catalogFilter` without touching session state.
      long phaseStartedAtNanos = System.nanoTime();
      List<String> schemaNames = dialect.listSchemaNames(connection, catalogFilter);
      JdbcDiagnostics.logSlowOperation(
          "metadata.listSchemaNames", phaseStartedAtNanos, "count=" + schemaNames.size());
      if (!schemaFilter.isEmpty()) {
        schemaNames = schemaNames.stream()
            .filter((name) -> name.equalsIgnoreCase(schemaFilter))
            .toList();
        if (schemaNames.isEmpty()) {
          schemaNames = List.of(schemaFilter);
        }
      }

      boolean includeObjects = !schemaFilter.isEmpty();
      phaseStartedAtNanos = System.nanoTime();
      java.util.Set<String> maintainedSchemas = dialect.listMaintainedSchemas(connection);
      JdbcDiagnostics.logSlowOperation(
          "metadata.listMaintainedSchemas",
          phaseStartedAtNanos,
          "count=" + maintainedSchemas.size());
      ArrayNode schemas = MAPPER.createArrayNode();
      phaseStartedAtNanos = System.nanoTime();
      for (String schemaName : schemaNames) {
        ObjectNode schemaNode = MAPPER.createObjectNode();
        schemaNode.put("name", schemaName);
        schemaNode.put("system", maintainedSchemas.contains(schemaName));
        ArrayNode groups = schemaNode.putArray("groups");

        if (includeObjects) {
          ArrayNode objects = MAPPER.createArrayNode();
          dialect.collectSchemaObjects(
              connection, catalogFilter, schemaName, includeSecondaryKinds, objects);
          if (includeSecondaryKinds && dialect.supportsInvalidObjects()) {
            objects = extractInvalidObjects(schemaNode.putArray("invalidObjects"), objects);
          }
          populateGroups(groups, dialect.supportedGroups(), objects);
        }

        schemas.add(schemaNode);
      }
      JdbcDiagnostics.logSlowOperation(
          "metadata.collectSchemaObjects",
          phaseStartedAtNanos,
          "schemas=" + (includeObjects ? schemaNames.size() : 0));

      ObjectNode result = MAPPER.createObjectNode();
      result.set("schemas", schemas);
      String current = connection.getCatalog();
      if (current != null && !current.isBlank()) {
        result.put("currentCatalog", current);
      }
      return result;
    }

    /**
     * Background-prefetch support (Ctrl+Shift+O search index): walks every schema in one
     * catalog (or, for dialects with no catalog concept, every schema in the whole profile)
     * and returns lightweight tables/views/procedures/functions for all of them in a single
     * response — collapsing what would otherwise be one {@link #listMetadata} round trip per
     * schema into exactly one round trip per catalog. That collapse is the whole point: with
     * dozens of catalogs each holding many schemas, doing this schema-by-schema from the
     * frontend means hundreds of Tauri {@code invoke()} calls firing in a burst, which was
     * empirically confirmed (by elimination — React re-render cost was ruled out first) to
     * saturate the WebView2 IPC/message pump on Windows badly enough to visibly delay keyboard
     * input app-wide for the whole burst. Looping schemas here instead means the JS side makes
     * one {@code invoke()} per catalog and simply awaits it while this loop runs — no repeated
     * JS↔native boundary crossings during the loop, regardless of how many schemas it covers.
     *
     * <p>Deliberately does *not* batch the underlying SQL into one join per catalog (that would
     * cut total wall-clock time too, not just IPC call count) — the confirmed user-facing bug
     * is about IPC call *count*, not prefetch duration, and doing per-schema JDBC calls inside
     * one Java-side loop already fixes that with far less new/dialect-specific code than a
     * hand-written bulk query per driver would need. Revisit if total prefetch duration itself
     * becomes the complaint.
     *
     * @param catalog Null/blank for dialects where {@link DbDialect#usesCatalogExplorer()} is
     *     false (MySQL/Oracle/PostgreSQL) — same convention {@link #listMetadata} uses.
     * @param maxObjects Safety cap mirrored from the frontend's own limit (see
     *     {@code MAX_PREFETCH_OBJECTS} in {@code explorerSearchPrefetchService.ts}) — stops
     *     early and reports {@code truncated:true} rather than accumulating unbounded memory
     *     against a legacy/ERP-scale instance with thousands of tables per schema.
     */
    ObjectNode prefetchCatalog(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      Connection connection = session.connection;
      DbDialect dialect = session.dialect;
      String catalog = readCatalog(params);
      int maxObjects = params.path("maxObjects").asInt(300_000);
      // Wall-clock budget rather than a per-statement JDBC query timeout: bounds this call's
      // total duration without needing to touch every dialect's individual statement creation,
      // and gives a hard ceiling on how long connection.close/query.execute for this same
      // profile could ever queue behind an in-flight prefetch (see the threading doc comment
      // on CONNECTION_EXECUTORS — every request for one profile shares that profile's single
      // dedicated thread).
      long deadlineNanos = System.nanoTime() + (long) timeoutSeconds * 1_000_000_000L;

      List<String> schemaNames = dialect.listSchemaNames(connection, catalog);

      ArrayNode schemas = MAPPER.createArrayNode();
      int totalObjects = 0;
      boolean truncated = false;
      for (String schemaName : schemaNames) {
        if (System.nanoTime() >= deadlineNanos) {
          truncated = true;
          break;
        }
        if (totalObjects >= maxObjects) {
          truncated = true;
          break;
        }

        ObjectNode schemaNode = MAPPER.createObjectNode();
        schemaNode.put("name", schemaName);
        ArrayNode groups = schemaNode.putArray("groups");

        try {
          ArrayNode objects = MAPPER.createArrayNode();
          dialect.collectSchemaObjects(
              connection, catalog, schemaName, /* includeSecondaryKinds= */ false, objects);
          totalObjects += objects.size();
          populateGroups(groups, dialect.supportedGroups(), objects);
        } catch (SQLException ignored) {
          // Best-effort — one unreadable schema (permissions, etc.) just stays empty here
          // rather than aborting the whole catalog's prefetch.
        }

        schemas.add(schemaNode);
      }

      ObjectNode result = MAPPER.createObjectNode();
      result.set("schemas", schemas);
      result.put("truncated", truncated);
      if (truncated) {
        result.put(
            "message",
            "Prefetch stopped early (limit reached) — " + schemas.size() + "/"
                + schemaNames.size() + " schemas covered.");
      }
      return result;
    }

    /**
     * Finds objects matching {@code params.name}, across every schema (and, for catalog-explorer
     * dialects like SQL Server, every catalog/database) the connection can see. {@code
     * params.contains} (default {@code false}) selects exact vs. case-insensitive substring
     * matching — see {@link DbDialect#findObjectsByName}. Exact mode backs the AI assistant's
     * "find an object without knowing its schema" tool; substring mode backs the Explorer's
     * opt-in "search all connections" quick-pick action, the SQL-completion fallback item, and
     * the Search sidebar — and additionally matches table/view comments and column comments.
     * {@code params.kinds} (optional array of lowercase kind strings) restricts which kinds are
     * searched — omitted/empty means every kind, unchanged from before this parameter existed.
     * {@code params.includeSystemObjects} (default {@code false}) — when {@code false}, excludes
     * that dialect's built-in/system schemas (and, for SQL Server, system catalogs) from the
     * search, mirroring the caller's per-profile "show system objects" Explorer toggle.
     *
     * <p>On a catalog-explorer dialect (SQL Server), each catalog is searched in its own call —
     * one timing out doesn't abort the others, it's just skipped, and the result carries {@code
     * partial: true} so the caller knows to treat {@code objects} as possibly incomplete rather
     * than silently missing rows.
     */
    ObjectNode findObjectsByName(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      Connection connection = session.connection;
      DbDialect dialect = session.dialect;
      String name = params.path("name").asText("").trim();
      if (name.isEmpty()) {
        throw new RuntimeException("Missing params.name");
      }
      boolean contains = params.path("contains").asBoolean(false);
      boolean includeSystemObjects = params.path("includeSystemObjects").asBoolean(false);
      java.util.Set<String> kinds = null;
      JsonNode kindsNode = params.path("kinds");
      if (kindsNode.isArray() && kindsNode.size() > 0) {
        kinds = new java.util.HashSet<>();
        for (JsonNode kindNode : kindsNode) {
          String kind = kindNode.asText("").trim().toLowerCase(java.util.Locale.ROOT);
          if (!kind.isEmpty()) {
            kinds.add(kind);
          }
        }
      }

      ArrayNode objects = MAPPER.createArrayNode();
      boolean partial = false;
      if (dialect.usesCatalogExplorer()) {
        for (String catalogName : dialect.listCatalogNames(connection)) {
          if (!includeSystemObjects && dialect.isSystemCatalog(catalogName)) {
            continue;
          }
          ArrayNode found = MAPPER.createArrayNode();
          try {
            dialect.findObjectsByName(
                connection, catalogName, name, contains, kinds, includeSystemObjects, found);
          } catch (SQLException e) {
            // One catalog timing out or otherwise failing (a multi-database instance can easily
            // have a dozen+ catalogs, searched sequentially — one bad one shouldn't cost every
            // other catalog's already-gathered results) is reported back as `partial: true`
            // rather than letting the exception abort the whole call, so the caller still gets
            // everything that *did* finish instead of nothing.
            partial = true;
            continue;
          }
          for (JsonNode object : found) {
            ObjectNode tagged = objects.addObject();
            tagged.put("catalogName", catalogName);
            tagged.put("schemaName", object.path("schemaName").asText(""));
            tagged.put("name", object.path("name").asText(""));
            tagged.put("kind", object.path("kind").asText(""));
            String commentSnippet = object.path("commentSnippet").asText(null);
            if (commentSnippet != null && !commentSnippet.isBlank()) {
              tagged.put("commentSnippet", commentSnippet);
            }
          }
        }
      } else {
        dialect.findObjectsByName(
            connection, null, name, contains, kinds, includeSystemObjects, objects);
      }

      ObjectNode result = MAPPER.createObjectNode();
      result.set("objects", objects);
      if (partial) {
        result.put("partial", true);
      }
      return result;
    }

    ObjectNode listColumns(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      ArrayNode columns = MAPPER.createArrayNode();
      if (params.path("completionOnly").asBoolean(false)) {
        session.dialect.collectCompletionColumns(
            session.connection, catalog, schemaName, tableName, columns);
      } else {
        session.dialect.collectTableColumns(
            session.connection, catalog, schemaName, tableName, columns);
      }

      ObjectNode result = MAPPER.createObjectNode();
      result.set("columns", columns);
      return result;
    }

    ObjectNode listArguments(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String routineName = params.path("name").asText("").trim();
      String kind = params.path("kind").asText("").trim().toLowerCase(java.util.Locale.ROOT);
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (routineName.isEmpty()) {
        throw new RuntimeException("Missing params.name");
      }
      if (!"procedure".equals(kind) && !"function".equals(kind)) {
        throw new RuntimeException("params.kind must be \"procedure\" or \"function\"");
      }

      ArrayNode arguments = MAPPER.createArrayNode();
      session.dialect.collectRoutineArguments(
          session.connection, catalog, schemaName, routineName, kind, arguments);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("arguments", arguments);
      return result;
    }

    ObjectNode getTableComment(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      String comment =
          session.dialect.fetchTableComment(session.connection, catalog, schemaName, tableName);

      ObjectNode result = MAPPER.createObjectNode();
      if (comment != null) {
        result.put("comment", comment);
      }
      return result;
    }

    ObjectNode listIndexes(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      ArrayNode indexes = MAPPER.createArrayNode();
      session.dialect.collectTableIndexes(
          session.connection, catalog, schemaName, tableName, indexes);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("indexes", indexes);
      return result;
    }

    ObjectNode listForeignKeys(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      ArrayNode foreignKeys = MAPPER.createArrayNode();
      session.dialect.collectTableForeignKeys(
          session.connection, catalog, schemaName, tableName, foreignKeys);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("foreignKeys", foreignKeys);
      return result;
    }

    ObjectNode listReferences(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      ArrayNode references = MAPPER.createArrayNode();
      session.dialect.collectTableReferences(
          session.connection, catalog, schemaName, tableName, references);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("references", references);
      return result;
    }

    ObjectNode listConstraints(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      ArrayNode constraints = MAPPER.createArrayNode();
      session.dialect.collectTableConstraints(
          session.connection, catalog, schemaName, tableName, constraints);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("constraints", constraints);
      return result;
    }

    ObjectNode listTriggers(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      ArrayNode triggers = MAPPER.createArrayNode();
      session.dialect.collectTableTriggers(
          session.connection, catalog, schemaName, tableName, triggers);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("triggers", triggers);
      return result;
    }

    ObjectNode listPackageMembers(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String packageName = params.path("package").asText("").trim();
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (packageName.isEmpty()) {
        throw new RuntimeException("Missing params.package");
      }

      ArrayNode members = MAPPER.createArrayNode();
      session.dialect.collectPackageMembers(
          session.connection, catalog, schemaName, packageName, members);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("members", members);
      return result;
    }

    ObjectNode listPrimaryKeys(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String tableName = params.path("table").asText("").trim();
      if (tableName.isEmpty()) {
        throw new RuntimeException("Missing params.table");
      }

      ArrayNode keys = MAPPER.createArrayNode();
      String resolvedSchema =
          session.dialect.collectPrimaryKeys(
              session.connection, catalog, schemaName, tableName, keys);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("keys", keys);
      if (resolvedSchema != null && !resolvedSchema.isBlank()) {
        result.put("schema", resolvedSchema);
      }
      String schemaForKind =
          resolvedSchema != null && !resolvedSchema.isBlank() ? resolvedSchema : schemaName;
      String relationKind =
          session.dialect.resolveRelationKind(
              session.connection, catalog, schemaForKind, tableName);
      if (relationKind != null && !relationKind.isBlank()) {
        result.put("relationKind", relationKind);
      }
      return result;
    }

    ObjectNode fetchObjectDdl(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String objectName = params.path("name").asText("").trim();
      String kind = params.path("kind").asText("").trim().toLowerCase(java.util.Locale.ROOT);
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (objectName.isEmpty()) {
        throw new RuntimeException("Missing params.name");
      }
      if (kind.isEmpty()) {
        throw new RuntimeException("Missing params.kind");
      }
      Boolean packageBody = null;
      if (params.hasNonNull("packageBody")) {
        packageBody = params.path("packageBody").asBoolean();
      }

      String ddl =
          session.dialect.fetchObjectDdl(
              session.connection, catalog, schemaName, objectName, kind, packageBody);
      if (ddl == null || ddl.isBlank()) {
        throw new RuntimeException(
            "No DDL found for " + schemaName + "." + objectName + " (" + kind + ").");
      }

      ObjectNode result = MAPPER.createObjectNode();
      result.put("ddl", ddl.trim());
      result.put("dialectId", session.dialect.id());
      return result;
    }

    ObjectNode compileObject(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String objectName = params.path("name").asText("").trim();
      String kind = params.path("kind").asText("").trim().toLowerCase(java.util.Locale.ROOT);
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (objectName.isEmpty()) {
        throw new RuntimeException("Missing params.name");
      }
      if (kind.isEmpty()) {
        throw new RuntimeException("Missing params.kind");
      }
      Boolean packageBody = null;
      if (params.hasNonNull("packageBody")) {
        packageBody = params.path("packageBody").asBoolean();
      }
      return session.dialect.compileObject(
          session.connection, catalog, schemaName, objectName, kind, packageBody, MAPPER);
    }

    ObjectNode listObjectDependencies(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String objectName = params.path("name").asText("").trim();
      String kind = params.path("kind").asText("").trim().toLowerCase(java.util.Locale.ROOT);
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (objectName.isEmpty()) {
        throw new RuntimeException("Missing params.name");
      }
      if (kind.isEmpty()) {
        throw new RuntimeException("Missing params.kind");
      }
      Boolean packageBody = null;
      if (params.hasNonNull("packageBody")) {
        packageBody = params.path("packageBody").asBoolean();
      }

      ArrayNode dependencies = MAPPER.createArrayNode();
      session.dialect.collectObjectDependencies(
          session.connection, catalog, schemaName, objectName, kind, packageBody, dependencies);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("dependencies", dependencies);
      result.put("dialectId", session.dialect.id());
      return result;
    }

    ObjectNode listObjectDependents(JsonNode params) throws SQLException {
      Session session = requireSession(params);
      String catalog = readCatalog(params);
      String schemaName = params.path("schema").asText("").trim();
      String objectName = params.path("name").asText("").trim();
      String kind = params.path("kind").asText("").trim().toLowerCase(java.util.Locale.ROOT);
      if (schemaName.isEmpty()) {
        throw new RuntimeException("Missing params.schema");
      }
      if (objectName.isEmpty()) {
        throw new RuntimeException("Missing params.name");
      }
      if (kind.isEmpty()) {
        throw new RuntimeException("Missing params.kind");
      }
      Boolean packageBody = null;
      if (params.hasNonNull("packageBody")) {
        packageBody = params.path("packageBody").asBoolean();
      }

      ArrayNode dependents = MAPPER.createArrayNode();
      session.dialect.collectObjectDependents(
          session.connection, catalog, schemaName, objectName, kind, packageBody, dependents);

      ObjectNode result = MAPPER.createObjectNode();
      result.set("dependents", dependents);
      result.put("dialectId", session.dialect.id());
      return result;
    }

    /**
     * Moves the dialect's {@link DbDialect#INVALID_OBJECTS_TAG} entries into {@code invalidOut}
     * (tag removed) and returns the remaining objects for {@link #populateGroups}.
     */
    private ArrayNode extractInvalidObjects(ArrayNode invalidOut, ArrayNode objects) {
      ArrayNode remaining = MAPPER.createArrayNode();
      for (JsonNode object : objects) {
        if (object.path(DbDialect.INVALID_OBJECTS_TAG).asBoolean(false)) {
          ObjectNode entry = ((ObjectNode) object).deepCopy();
          entry.remove(DbDialect.INVALID_OBJECTS_TAG);
          invalidOut.add(entry);
        } else {
          remaining.add(object);
        }
      }
      return remaining;
    }

    /**
     * Partitions the dialect's flat {@code objects} list (each tagged with a {@code kind}) into
     * one entry per {@code supportedGroups}, in that order. Every supported group is emitted even
     * when empty (e.g. "Packages" with 0 items), but groups the dialect doesn't declare as
     * supported never appear — this is what keeps e.g. MySQL from showing an Oracle-only
     * "Packages" group.
     */
    private void populateGroups(
        ArrayNode groupsOut, List<MetadataGroupId> supportedGroups, ArrayNode objects) {
      Map<MetadataGroupId, ArrayNode> byGroup = new LinkedHashMap<>();
      for (MetadataGroupId group : supportedGroups) {
        byGroup.put(group, MAPPER.createArrayNode());
      }

      for (JsonNode object : objects) {
        MetadataGroupId group = MetadataGroupId.forKind(object.path("kind").asText(""));
        ArrayNode bucket = group == null ? null : byGroup.get(group);
        if (bucket != null) {
          bucket.add(object);
        }
        // else: dialect emitted a kind outside its own supportedGroups() — dropped rather than
        // surfaced under a group the frontend doesn't expect for this database.
      }

      for (Map.Entry<MetadataGroupId, ArrayNode> entry : byGroup.entrySet()) {
        ObjectNode groupNode = groupsOut.addObject();
        groupNode.put("id", entry.getKey().id);
        groupNode.set("objects", entry.getValue());
      }
    }

    private String importKey(JsonNode params) {
      return params.path("connectionId").asText("").trim() + ":" + params.path("operationId").asText();
    }

    void registerImport(JsonNode params) {
      imports.computeIfAbsent(importKey(params), key -> {
        TableImport.Progress progress = new TableImport.Progress();
        progress.phase = "waiting";
        progress.total = params.path("rows").size();
        return progress;
      });
    }

    ObjectNode importRows(JsonNode params) throws SQLException {
      String operationId = importKey(params);
      TableImport.Progress progress = imports.computeIfAbsent(operationId, key -> new TableImport.Progress());
      try {
        progress.checkCancelled();
        progress.phase = "validating";
        Session session = requireSession(params);
        applyConnectionSettings(session, params);
        return TableImport.execute(session.connection, params, progress);
      } finally { imports.remove(operationId, progress); }
    }

    /**
     * Streams the whole result set straight into a CSV file: the query runs once and rows are read
     * from one cursor in large fetch batches, so nothing is re-executed per page and no full
     * result is held in memory. Progress/cancel reuse the import status channel
     * ({@code query.importStatus}); cancel also calls {@link Statement#cancel()}.
     */
    ObjectNode exportResult(String sql, JsonNode params) throws SQLException {
      String operationId = importKey(params);
      TableImport.Progress progress = imports.computeIfAbsent(operationId, key -> new TableImport.Progress());
      java.nio.file.Path target = java.nio.file.Path.of(params.path("path").asText(""));
      boolean finished = false;
      try {
        progress.phase = "running";
        if (progress.cancelled) {
          return exportOutcome(target, 0, true);
        }
        Session session = requireSession(params);
        if (params.path("readOnly").asBoolean(false) && isWriteSql(sql)) {
          throw new RuntimeException("Read-only mode is enabled. Write statements are blocked.");
        }
        applyConnectionSettings(session, params);

        Set<String> knownColumns = new LinkedHashSet<>();
        for (JsonNode column : params.path("knownColumns")) {
          knownColumns.add(column.asText(""));
        }
        List<String> filterBinds = new ArrayList<>();
        String whereFragment =
            FilterSqlBuilder.buildWhereFragment(
                params.path("filters"), knownColumns, session.dialect, filterBinds);
        String orderByFragment =
            FilterSqlBuilder.buildOrderByFragment(
                params.path("sort"), knownColumns, session.dialect::quoteIdentifier);
        boolean wrapped =
            (whereFragment != null && !whereFragment.isBlank())
                || (orderByFragment != null && !orderByFragment.isBlank());
        String exportSql =
            wrapped
                ? session.dialect.wrapPagedQuery(
                    sql, whereFragment, orderByFragment, 0, Integer.MAX_VALUE)
                : sql;

        List<String> finalBinds = new ArrayList<>();
        for (JsonNode bind : params.path("binds")) {
          finalBinds.add(bind == null || bind.isNull() ? null : bind.asText());
        }
        finalBinds.addAll(filterBinds);

        int previousNetworkTimeout = getNetworkTimeoutQuietly(session.connection);
        int timeoutOverride = params.hasNonNull("queryTimeoutSec")
            ? params.path("queryTimeoutSec").asInt(-1)
            : -1;
        setNetworkTimeoutQuietly(session.connection, timeoutOverride >= 0 ? timeoutOverride : timeoutSeconds);

        Statement statement =
            finalBinds.isEmpty()
                ? session.connection.createStatement()
                : session.connection.prepareStatement(exportSql);
        session.activeStatement = statement;
        progress.statement = statement;
        long rowCount = 0;
        try {
          // A long export must be stopped with the cancel button, not by the per-query timeout.
          statement.setQueryTimeout(0);
          statement.setFetchSize(EXPORT_FETCH_SIZE);
          ResultSet rs;
          if (finalBinds.isEmpty()) {
            rs = statement.executeQuery(exportSql);
          } else {
            PreparedStatement prepared = (PreparedStatement) statement;
            for (int i = 0; i < finalBinds.size(); i++) {
              String bind = finalBinds.get(i);
              if (bind == null) prepared.setNull(i + 1, Types.VARCHAR);
              else prepared.setString(i + 1, bind);
            }
            rs = prepared.executeQuery();
          }
          // Optional caps (clipboard copy): stop and report instead of producing a huge payload.
          long maxRows = params.path("maxRows").asLong(0);
          long maxChars = params.path("maxChars").asLong(0);
          boolean limitExceeded = false;
          try (ResultSet cursor = rs;
              ResultExportWriter out =
                  ResultExportWriter.open(
                      params.path("format").asText("csv"),
                      target,
                      params.path("nullDisplay").asText(""))) {
            ResultSetMetaData metadata = cursor.getMetaData();
            String[] labels = uniqueColumnLabels(metadata);
            // Export only the grid's visible columns, in the grid's order.
            List<Integer> indexes = new ArrayList<>();
            JsonNode requested = params.path("columns");
            if (requested.isArray() && !requested.isEmpty()) {
              for (JsonNode name : requested) {
                for (int i = 0; i < labels.length; i++) {
                  if (labels[i].equals(name.asText(""))) {
                    indexes.add(i + 1);
                    break;
                  }
                }
              }
            } else {
              for (int i = 1; i <= labels.length; i++) indexes.add(i);
            }
            int width = indexes.size();
            String[] header = new String[width];
            int[] jdbcTypes = new int[width];
            boolean[] numeric = new boolean[width];
            for (int c = 0; c < width; c++) {
              int column = indexes.get(c);
              header[c] = labels[column - 1];
              jdbcTypes[c] = metadata.getColumnType(column);
              numeric[c] = isNumericJdbcType(jdbcTypes[c]);
            }
            out.header(header);
            String[] values = new String[width];
            while (cursor.next()) {
              if (progress.cancelled) {
                throw new SQLException("Export cancelled", "57014");
              }
              if ((maxRows > 0 && rowCount >= maxRows)
                  || (maxChars > 0 && out.writtenChars() > maxChars)) {
                limitExceeded = true;
                break;
              }
              for (int c = 0; c < width; c++) {
                values[c] = exportCellText(cursor, indexes.get(c), jdbcTypes[c]);
              }
              out.row(values, numeric);
              progress.completed = (int) Math.min(++rowCount, Integer.MAX_VALUE);
            }
          }
          if (limitExceeded) {
            // `finished` stays false so the partial file is deleted below.
            return exportOutcome(target, rowCount, false).put("limitExceeded", true);
          }
          finished = true;
          return exportOutcome(target, rowCount, false);
        } catch (SQLException | java.io.IOException error) {
          if (progress.cancelled) {
            return exportOutcome(target, rowCount, true);
          }
          if (error instanceof java.io.IOException io) {
            throw new SQLException("Unable to write export file: " + io.getMessage(), io);
          }
          throw (SQLException) error;
        } finally {
          if (session.activeStatement == statement) session.activeStatement = null;
          progress.statement = null;
          try { statement.close(); } catch (SQLException ignored) { }
          restoreNetworkTimeoutQuietly(session.connection, previousNetworkTimeout);
        }
      } finally {
        imports.remove(operationId, progress);
        if (!finished) {
          try { java.nio.file.Files.deleteIfExists(target); } catch (IOException ignored) { }
        }
      }
    }

    /**
     * Total row count of a (paged) result: {@code SELECT COUNT(*) FROM (sql) sq [WHERE filter]}.
     * Sort is irrelevant to a count and omitted. Runs on the connection's executor, so the
     * frontend cancels it (via {@code query.importStatus} with {@code cancel}) when it needs the
     * connection for something else, e.g. the next scroll page.
     */
    ObjectNode countRows(String sql, JsonNode params) throws SQLException {
      String operationId = importKey(params);
      TableImport.Progress progress = imports.computeIfAbsent(operationId, key -> new TableImport.Progress());
      ObjectNode result = MAPPER.createObjectNode();
      try {
        progress.phase = "running";
        if (progress.cancelled) {
          return result.put("cancelled", true);
        }
        Session session = requireSession(params);
        if (params.path("readOnly").asBoolean(false) && isWriteSql(sql)) {
          throw new RuntimeException("Read-only mode is enabled. Write statements are blocked.");
        }
        applyConnectionSettings(session, params);

        Set<String> knownColumns = new LinkedHashSet<>();
        for (JsonNode column : params.path("knownColumns")) {
          knownColumns.add(column.asText(""));
        }
        List<String> filterBinds = new ArrayList<>();
        String whereFragment =
            FilterSqlBuilder.buildWhereFragment(
                params.path("filters"), knownColumns, session.dialect, filterBinds);
        // Same derived-table shape (and alias) as wrapPagedQuery, so filters resolve identically.
        StringBuilder countSql = new StringBuilder("SELECT COUNT(*) FROM (").append(sql).append("\n) sq");
        if (whereFragment != null && !whereFragment.isBlank()) {
          countSql.append(" WHERE ").append(whereFragment);
        }

        List<String> finalBinds = new ArrayList<>();
        for (JsonNode bind : params.path("binds")) {
          finalBinds.add(bind == null || bind.isNull() ? null : bind.asText());
        }
        finalBinds.addAll(filterBinds);

        int timeoutOverride = params.hasNonNull("queryTimeoutSec")
            ? params.path("queryTimeoutSec").asInt(-1)
            : -1;
        int effectiveTimeout = timeoutOverride >= 0 ? timeoutOverride : timeoutSeconds;
        int previousNetworkTimeout = getNetworkTimeoutQuietly(session.connection);
        setNetworkTimeoutQuietly(session.connection, effectiveTimeout);

        Statement statement =
            finalBinds.isEmpty()
                ? session.connection.createStatement()
                : session.connection.prepareStatement(countSql.toString());
        session.activeStatement = statement;
        progress.statement = statement;
        try {
          statement.setQueryTimeout(effectiveTimeout);
          ResultSet rs;
          if (finalBinds.isEmpty()) {
            rs = statement.executeQuery(countSql.toString());
          } else {
            PreparedStatement prepared = (PreparedStatement) statement;
            for (int i = 0; i < finalBinds.size(); i++) {
              String bind = finalBinds.get(i);
              if (bind == null) prepared.setNull(i + 1, Types.VARCHAR);
              else prepared.setString(i + 1, bind);
            }
            rs = prepared.executeQuery();
          }
          try (ResultSet cursor = rs) {
            long count = cursor.next() ? cursor.getLong(1) : 0;
            result.put("rowCount", count);
            result.put("cancelled", false);
            return result;
          }
        } catch (SQLException error) {
          if (progress.cancelled) {
            return result.put("cancelled", true);
          }
          throw error;
        } finally {
          if (session.activeStatement == statement) session.activeStatement = null;
          progress.statement = null;
          try { statement.close(); } catch (SQLException ignored) { }
          restoreNetworkTimeoutQuietly(session.connection, previousNetworkTimeout);
        }
      } finally {
        imports.remove(operationId, progress);
      }
    }

    private static ObjectNode exportOutcome(java.nio.file.Path target, long rows, boolean cancelled) {
      ObjectNode result = MAPPER.createObjectNode();
      result.put("path", target.toString());
      result.put("rowCount", rows);
      result.put("cancelled", cancelled);
      return result;
    }

    ObjectNode importStatus(JsonNode params) {
      TableImport.Progress progress = imports.get(importKey(params));
      if (progress == null) return MAPPER.createObjectNode().put("phase", "waiting").put("completed", 0).put("total", 0);
      if (params.path("cancel").asBoolean(false)) progress.cancel();
      return progress.snapshot();
    }

    private static boolean isWriteOrBlockSql(String sql) {
      return isWriteSql(sql)
          || stripLeadingComments(sql).stripLeading().toLowerCase(java.util.Locale.ROOT)
              .matches("(?s)(begin|declare|call)\\b.*");
    }

    ObjectNode executeQuery(String sql, JsonNode params) throws SQLException {
      Session session = requireSession(params);

      boolean readOnly = params.path("readOnly").asBoolean(false);
      if (readOnly && isWriteSql(sql)) {
        throw new RuntimeException(
            "Read-only mode is enabled. Write statements are blocked.");
      }

      applyConnectionSettings(session, params);

      int maxRowsOverride = params.path("maxRows").asInt(-1);
      int effectiveMaxRows = maxRowsOverride > 0 ? maxRowsOverride : maxRows;

      int timeoutOverride = params.hasNonNull("queryTimeoutSec")
          ? params.path("queryTimeoutSec").asInt(-1)
          : -1;
      // -1 → agent default; 0 → unlimited (JDBC); >0 → seconds.
      int effectiveTimeout =
          timeoutOverride >= 0 ? timeoutOverride : timeoutSeconds;

      int previousNetworkTimeout = getNetworkTimeoutQuietly(session.connection);
      setNetworkTimeoutQuietly(session.connection, effectiveTimeout);


      JsonNode bindsNode = params.path("binds");
      boolean useBinds = bindsNode.isArray() && bindsNode.size() > 0;

      // Only statements that can run PL/SQL (blocks, calls, DML firing triggers) pay for the
      // extra round trips.
      boolean captureOutput = session.dialect instanceof OracleDialect && isWriteOrBlockSql(sql);
      if (captureOutput) captureOutput = OracleServerOutput.reset(session.connection);

      Statement statement =
          useBinds
              ? session.connection.prepareStatement(sql)
              : session.connection.createStatement();
      session.activeStatement = statement;
      try {
        statement.setQueryTimeout(effectiveTimeout);
        // Fetch one extra row so we can tell whether a result set was truncated. Do not apply
        // this display-only cap to write statements: SQL Server honours Statement#setMaxRows
        // for UPDATE/DELETE as a server-side row limit, which would otherwise turn the grid's
        // 200-row preview limit into an unintended partial data change.
        if (!isWriteSql(sql)) {
          statement.setMaxRows(effectiveMaxRows + 1);
        }

        boolean hasResultSet;
        if (useBinds) {
          PreparedStatement prepared = (PreparedStatement) statement;
          for (int i = 0; i < bindsNode.size(); i++) {
            JsonNode bind = bindsNode.get(i);
            if (bind == null || bind.isNull()) {
              prepared.setNull(i + 1, Types.VARCHAR);
            } else {
              prepared.setString(i + 1, bind.asText());
            }
          }
          hasResultSet = prepared.execute();
        } else {
          hasResultSet = statement.execute(sql);
        }

        if (hasResultSet) {
          try (ResultSet rs = statement.getResultSet()) {
            return formatResultSet(rs, effectiveMaxRows);
          }
        }

        int updated = statement.getUpdateCount();
        ObjectNode result = MAPPER.createObjectNode();
        result.put("kind", "update");
        result.putArray("columns");
        result.putArray("rows");
        result.put("rowCount", 0);
        result.put("updateCount", updated);
        result.put("truncated", false);
        result.put("message", "OK. " + updated + " row(s) affected.");
        if (captureOutput) {
          String output = OracleServerOutput.read(session.connection);
          if (output != null) result.put("serverOutput", output);
        } else if (session.dialect instanceof PostgreSqlDialect
            || session.dialect instanceof SqlServerDialect
            || session.dialect instanceof MySqlCompatibleDialect) {
          String output = ServerWarnings.readUserOutput(statement, session.dialect);
          if (output != null) result.put("serverOutput", output);
        }
        return result;
      } finally {
        if (session.activeStatement == statement) {
          session.activeStatement = null;
        }
        try {
          statement.close();
        } catch (SQLException ignored) {
        }
        restoreNetworkTimeoutQuietly(session.connection, previousNetworkTimeout);
      }
    }

    /**
     * Re-runs {@code sql} (the original, unmodified statement text) wrapped as a derived table
     * with offset/limit pagination (and, from a later stage, a translated filter/sort) in the
     * connection's own dialect syntax — backs the large-result scroll feature (5-D v2). Unlike
     * {@link #executeQuery}, this always expects a result set (paging a non-SELECT is nonsensical)
     * and has no {@code maxRows} concept of its own beyond the requested page size.
     */
    ObjectNode executePagedQuery(String sql, JsonNode params) throws SQLException {
      Session session = requireSession(params);

      boolean readOnly = params.path("readOnly").asBoolean(false);
      if (readOnly && isWriteSql(sql)) {
        throw new RuntimeException(
            "Read-only mode is enabled. Write statements are blocked.");
      }

      applyConnectionSettings(session, params);

      int offset = Math.max(0, params.path("offset").asInt(0));
      int limit = params.path("limit").asInt(-1);
      if (limit <= 0) {
        throw new RuntimeException("Missing or invalid params.limit");
      }

      int timeoutOverride = params.hasNonNull("queryTimeoutSec")
          ? params.path("queryTimeoutSec").asInt(-1)
          : -1;
      int effectiveTimeout = timeoutOverride >= 0 ? timeoutOverride : timeoutSeconds;

      int previousNetworkTimeout = getNetworkTimeoutQuietly(session.connection);
      setNetworkTimeoutQuietly(session.connection, effectiveTimeout);

      Set<String> knownColumns = new LinkedHashSet<>();
      for (JsonNode column : params.path("knownColumns")) {
        knownColumns.add(column.asText(""));
      }
      List<String> filterBinds = new ArrayList<>();
      String whereFragment =
          FilterSqlBuilder.buildWhereFragment(
              params.path("filters"), knownColumns, session.dialect, filterBinds);
      String orderByFragment =
          FilterSqlBuilder.buildOrderByFragment(
              params.path("sort"), knownColumns, session.dialect::quoteIdentifier);

      // Fetch one extra row (like executeQuery's own maxRows+1 trick) so the caller can tell
      // whether this page was full (more rows may follow) without a separate COUNT(*) query.
      String pagedSql =
          session.dialect.wrapPagedQuery(sql, whereFragment, orderByFragment, offset, limit + 1);

      JsonNode originalBindsNode = params.path("binds");
      List<String> originalBinds = new ArrayList<>();
      if (originalBindsNode.isArray()) {
        for (JsonNode bind : originalBindsNode) {
          originalBinds.add(bind == null || bind.isNull() ? null : bind.asText());
        }
      }
      // Placeholder order in the final SQL text: any `?` already inside the caller's original
      // `sql` comes first (lexically earlier), the filter's own `?`s (in the outer WHERE) after.
      List<String> finalBinds = new ArrayList<>(originalBinds);
      finalBinds.addAll(filterBinds);
      boolean useBinds = !finalBinds.isEmpty();

      Statement statement =
          useBinds
              ? session.connection.prepareStatement(pagedSql)
              : session.connection.createStatement();
      session.activeStatement = statement;
      try {
        statement.setQueryTimeout(effectiveTimeout);

        ResultSet rs;
        if (useBinds) {
          PreparedStatement prepared = (PreparedStatement) statement;
          for (int i = 0; i < finalBinds.size(); i++) {
            String bind = finalBinds.get(i);
            if (bind == null) {
              prepared.setNull(i + 1, Types.VARCHAR);
            } else {
              prepared.setString(i + 1, bind);
            }
          }
          rs = prepared.executeQuery();
        } else {
          rs = statement.executeQuery(pagedSql);
        }

        try {
          return formatResultSet(rs, limit, params.path("readFullLobs").asBoolean(false));
        } finally {
          rs.close();
        }
      } finally {
        if (session.activeStatement == statement) {
          session.activeStatement = null;
        }
        try {
          statement.close();
        } catch (SQLException ignored) {
        }
        restoreNetworkTimeoutQuietly(session.connection, previousNetworkTimeout);
      }
    }

    private static int getNetworkTimeoutQuietly(Connection connection) {
      try {
        return connection.getNetworkTimeout();
      } catch (SQLException | UnsupportedOperationException error) {
        return -1;
      }
    }

    private static void setNetworkTimeoutQuietly(Connection connection, int timeoutSeconds) {
      int timeoutMillis = timeoutSeconds <= 0
          ? 0
          : (int) Math.min((long) timeoutSeconds * 1000L, Integer.MAX_VALUE);
      try {
        connection.setNetworkTimeout(MISC_EXECUTOR, timeoutMillis);
      } catch (SQLException | UnsupportedOperationException ignored) {
        // JDBC drivers may not implement network timeouts. Statement#setQueryTimeout remains active.
      }
    }

    private static void restoreNetworkTimeoutQuietly(Connection connection, int timeoutMillis) {
      if (timeoutMillis < 0) {
        return;
      }
      try {
        connection.setNetworkTimeout(MISC_EXECUTOR, timeoutMillis);
      } catch (SQLException | UnsupportedOperationException ignored) {
      }
    }

    /**
     * Best-effort cancel of the in-flight query for {@code connectionId}. Must be callable from
     * another thread while {@code statement.execute} is blocked.
     */
    boolean cancelActiveQuery(String connectionId) {
      Session session = sessions.get(connectionId);
      if (session == null) {
        return false;
      }
      Statement statement = session.activeStatement;
      if (statement == null) {
        return false;
      }
      try {
        statement.cancel();
        return true;
      } catch (SQLException error) {
        return false;
      }
    }

    private static String resolveCredential(JsonNode params, String field, String envKey) {
      if (params.hasNonNull(field)) {
        return params.path(field).asText("").trim();
      }
      return optionalEnv(envKey);
    }

    private static String resolvePassword(JsonNode params) {
      if (params.has("password")) {
        return params.path("password").asText("");
      }
      return optionalEnv("SILK_DB_PASSWORD");
    }

    @Override
    public void close() {
      for (String id : List.copyOf(sessions.keySet())) {
        Session session = sessions.remove(id);
        if (session != null) {
          session.closeQuietly();
        }
      }
    }
  }

  private static String optionalEnv(String key) {
    String value = System.getenv(key);
    if (value == null || value.isBlank()) {
      return null;
    }
    return value.trim();
  }

  private static int intEnv(String key, int fallback) {
    String value = System.getenv(key);
    if (value == null || value.isBlank()) {
      return fallback;
    }

    try {
      return Integer.parseInt(value.trim());
    } catch (NumberFormatException ignored) {
      return fallback;
    }
  }

  /**
   * Matches one leading line comment or one leading block comment, anchored at the very start of
   * the (remaining) input. {@link #stripLeadingComments} loops this to strip a whole run of
   * comments/blank lines before the real statement.
   */
  private static final Pattern LEADING_COMMENT =
      Pattern.compile("\\A\\s*(--[^\\n]*(\\n|\\z)|/\\*.*?\\*/)", Pattern.DOTALL);

  /**
   * Strips leading SQL comments/whitespace so {@link #isWriteSql} can see the real first
   * keyword — a statement like {@code "-- note\nDELETE FROM t"} must still be classified as a
   * write. This is the read-only-mode enforcement gate ({@code executeQuery}'s
   * {@code readOnly && isWriteSql(sql)} check above), so under-detecting here is a real
   * DML-bypass risk, not just a cosmetic miss.
   */
  private static String stripLeadingComments(String sql) {
    String rest = sql;
    while (true) {
      Matcher matcher = LEADING_COMMENT.matcher(rest);
      if (!matcher.find()) {
        return rest;
      }
      rest = rest.substring(matcher.end());
    }
  }

  private static boolean isWriteSql(String sql) {
    return stripLeadingComments(sql)
        .trim()
        .toLowerCase()
        .matches(
            "(?s)^(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|call|exec|execute)\\b.*");
  }

  private static String formatSqlError(SQLException error) {
    StringBuilder builder = new StringBuilder();
    builder.append("SQL execution failed");
    builder.append("\nMessage: ").append(error.getMessage());
    builder.append("\nSQLState: ").append(error.getSQLState());
    builder.append("\nErrorCode: ").append(error.getErrorCode());
    return builder.toString();
  }

  /** JDBC-standard, driver-independent connection-loss classification. */
  private static boolean isExplicitConnectionFailure(SQLException error) {
    SQLException current = error;
    while (current != null) {
      String state = current.getSQLState();
      if ((state != null && state.startsWith("08"))
          || current instanceof SQLTransientConnectionException
          || current instanceof SQLNonTransientConnectionException
          || current instanceof SQLRecoverableException) {
        return true;
      }
      current = current.getNextException();
    }
    Throwable cause = error.getCause();
    while (cause != null) {
      if (cause instanceof SQLException sqlError && isExplicitConnectionFailure(sqlError)) {
        return true;
      }
      cause = cause.getCause();
    }
    return false;
  }

  private static final int LOB_PREVIEW_LENGTH = 2_048;

  private static ObjectNode formatResultSet(ResultSet rs, int maxRows)
      throws SQLException {
    return formatResultSet(rs, maxRows, false);
  }

  private static ObjectNode formatResultSet(ResultSet rs, int maxRows, boolean readFullLobs)
      throws SQLException {
    ResultSetMetaData metadata = rs.getMetaData();
    int columnCount = metadata.getColumnCount();
    String[] headers = uniqueColumnLabels(metadata);

    ArrayNode columns = MAPPER.createArrayNode();
    for (String header : headers) {
      columns.add(header);
    }

    ArrayNode columnTypes = MAPPER.createArrayNode();
    for (int i = 1; i <= columnCount; i++) {
      ObjectNode columnType = columnTypes.addObject();
      columnType.put("jdbcType", metadata.getColumnType(i));
      columnType.put("typeName", metadata.getColumnTypeName(i));
    }

    ArrayNode rows = MAPPER.createArrayNode();
    ArrayNode lobTruncated = MAPPER.createArrayNode();
    boolean truncated = false;
    while (rs.next()) {
      if (rows.size() >= maxRows) {
        truncated = true;
        break;
      }
      ArrayNode row = MAPPER.createArrayNode();
      ArrayNode rowLobTruncated = lobTruncated.addArray();
      for (int i = 1; i <= columnCount; i++) {
        Object value = rs.getObject(i);
        if (value == null) {
          row.addNull();
          rowLobTruncated.add(false);
        } else if (isTemporalJdbcType(metadata.getColumnType(i))) {
          row.add(formatTemporalValue(rs, i, metadata.getColumnType(i)));
          rowLobTruncated.add(false);
        } else if (value instanceof Clob clob) {
          LobText text = readClob(clob, readFullLobs ? Integer.MAX_VALUE : LOB_PREVIEW_LENGTH);
          // The ellipsis makes the grid preview's incomplete state visible. The editor re-reads
          // this one cell with readFullLobs, so it never exposes this marker as actual content.
          row.add(text.truncated() ? text.value() + "…" : text.value());
          rowLobTruncated.add(text.truncated());
        } else {
          row.add(String.valueOf(value));
          rowLobTruncated.add(false);
        }
      }
      rows.add(row);
    }

    ObjectNode result = MAPPER.createObjectNode();
    result.put("kind", "resultSet");
    result.set("columns", columns);
    result.set("columnTypes", columnTypes);
    result.set("rows", rows);
    result.set("lobTruncated", lobTruncated);
    result.put("rowCount", rows.size());
    result.putNull("updateCount");
    result.put("truncated", truncated);
    if (truncated) {
      result.put(
          "message",
          rows.size() + " row(s) (truncated at maxRows=" + maxRows + ")");
    } else {
      result.put("message", rows.size() + " row(s)");
    }
    return result;
  }

  /** Rows fetched per round trip while exporting (matches DBeaver's default read fetch size). */
  private static final int EXPORT_FETCH_SIZE = 10_000;

  /** One CSV cell as text; SQL NULL is {@code null} (written as an empty field). */
  private static String exportCellText(ResultSet rs, int column, int jdbcType) throws SQLException {
    Object value = rs.getObject(column);
    if (value == null) return null;
    if (isTemporalJdbcType(jdbcType)) return formatTemporalValue(rs, column, jdbcType);
    if (value instanceof Clob clob) return readClob(clob, Integer.MAX_VALUE).value();
    return String.valueOf(value);
  }

  private static boolean isNumericJdbcType(int jdbcType) {
    return switch (jdbcType) {
      case Types.TINYINT, Types.SMALLINT, Types.INTEGER, Types.BIGINT, Types.FLOAT, Types.REAL,
          Types.DOUBLE, Types.NUMERIC, Types.DECIMAL -> true;
      default -> false;
    };
  }

  private record LobText(String value, boolean truncated) {}

  private static boolean isTemporalJdbcType(int jdbcType) {
    return jdbcType == Types.DATE || jdbcType == Types.TIME || jdbcType == Types.TIMESTAMP;
  }

  /**
   * JDBC drivers format temporal values differently (and Oracle commonly appends {@code .0}).
   * Send one ISO-like representation so normal cell editing, the value editor and grid display
   * all start from the same value. Fractions are retained only when meaningful.
   */
  private static String formatTemporalValue(ResultSet rs, int columnIndex, int jdbcType)
      throws SQLException {
    if (jdbcType == Types.TIME) {
      return RESULT_TIME_FORMAT.format(rs.getTime(columnIndex).toLocalTime());
    }
    java.sql.Timestamp timestamp = rs.getTimestamp(columnIndex);
    if (jdbcType == Types.DATE && timestamp.toLocalDateTime().toLocalTime().equals(LocalTime.MIDNIGHT)) {
      return timestamp.toLocalDateTime().toLocalDate().toString();
    }
    String text = RESULT_TIMESTAMP_FORMAT.format(timestamp.toLocalDateTime());
    int nanos = timestamp.getNanos();
    if (nanos == 0) return text;
    String fraction = String.format("%09d", nanos).replaceFirst("0+$", "");
    return text + "." + fraction;
  }

  private static LobText readClob(Clob clob, int maxLength) throws SQLException {
    StringBuilder result = new StringBuilder(Math.min(maxLength, 8192));
    try (Reader reader = clob.getCharacterStream()) {
      char[] buffer = new char[4096];
      int remaining = maxLength;
      int read;
      while (remaining > 0 && (read = reader.read(buffer, 0, Math.min(buffer.length, remaining))) != -1) {
        result.append(buffer, 0, read);
        remaining -= read;
      }
      return new LobText(result.toString(), reader.read() != -1);
    } catch (IOException error) {
      throw new SQLException("Unable to read CLOB text.", error);
    }
  }

  private static String[] uniqueColumnLabels(ResultSetMetaData metadata) throws SQLException {
    int columnCount = metadata.getColumnCount();
    String[] headers = new String[columnCount];
    Map<String, Integer> seen = new LinkedHashMap<>();

    for (int i = 1; i <= columnCount; i++) {
      String label = metadata.getColumnLabel(i);
      if (label == null || label.isBlank()) {
        label = "COLUMN_" + i;
      }
      int count = seen.getOrDefault(label, 0) + 1;
      seen.put(label, count);
      headers[i - 1] = count == 1 ? label : label + "_" + count;
    }
    return headers;
  }
}
