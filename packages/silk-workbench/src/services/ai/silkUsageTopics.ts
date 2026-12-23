/**
 * The app manual the AI assistant looks up, one short topic at a time. Written for the model, so
 * it is dense English; keep docs/user-guide.md and docs/user-guide.ko.md in step with it.
 *
 * Placeholders are filled in when a topic is read, so the text cannot drift from the app:
 * - `{{message.key}}`       the on-screen label in the UI language
 * - `{{key:command.id}}`    the command's current shortcut (user changes included)
 * - `{{set:config.key}}`    the setting's default and current value
 */
export type SilkUsageTopic = {
  id: string;
  title: string;
  content: string;
};

const SETTINGS = "{{settings.title}} → ";
const DB_SETTINGS = `${SETTINGS}{{settings.category.database}} → `;
const RESULT_SETTINGS = `${SETTINGS}{{settings.category.queryResult}} → `;
const EDITOR_SETTINGS = `${SETTINGS}{{settings.category.editor}} → `;
const AI_SETTINGS = `${SETTINGS}{{settings.category.ai}} → `;

function lines(...items: string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

export const SILK_USAGE_TOPICS: readonly SilkUsageTopic[] = [
  {
    id: "overview",
    title: "What the app offers, screen layout, supported databases",
    content: lines(
      "Silk DB Studio is a desktop database client for macOS and Windows. Java is bundled; nothing else has to be installed.",
      "Supported databases: Oracle, SQL Server, MySQL, MariaDB, PostgreSQL and SQLite. Others cannot be added.",
      "Left icon bar: {{workbench.activityBar.explorer}} (open editors, connections, outline, timeline), {{workbench.activityBar.search}} (objects across connections), {{workbench.activityBar.history}}. At its bottom: {{workbench.activityBar.accounts}} and the gear, {{workbench.activityBar.manage}} (settings, keyboard shortcuts, themes, update check).",
      "Centre: editor tabs, with the result panel of each SQL tab below. Right: AI chat. Bottom: status bar with the focused tab's connection and database/schema, and pending commits.",
      "Show or hide parts: the three buttons at the top right (side bar, panel, AI chat). Panel: {{key:workbench.action.togglePanel}}; maximize it: {{key:workbench.action.toggleMaximizedPanel}}. The View menu moves the panel to the bottom or to the right.",
      "Every command is in the Command Palette ({{key:workbench.action.showCommands}}).",
      "Signing in to an account and syncing settings between computers do not work yet, although menu entries exist. Move settings and connections with export/import instead.",
    ),
  },
  {
    id: "connections-create",
    title: "Creating, testing and editing a connection",
    content: lines(
      "Connections section of the Explorer → {{workbench.explorer.newConnection}} (+). Edit later: right-click the connection → {{common.edit}}.",
      "Fields: {{app.connection.name}}, {{app.connection.driver}}, {{app.connection.host}}, {{app.connection.port}}, database, {{app.connection.user}}, {{app.connection.password}}. '{{app.connection.rawUrlToggle}}' replaces host/port/database with a full JDBC URL.",
      "Oracle: choose {{app.connection.oracleServiceName}} or {{app.connection.oracleSid}} under '{{app.connection.oracleConnectType}}'. ORA-12514 means the listener does not know the service name; ORA-12505 the same for a SID.",
      "Default schema (Oracle, PostgreSQL, SQL Server): type it, or connect once and press '{{app.connection.loadSchemas}}'. Empty means the login's default. On SQL Server it only marks the schema in the Explorer. MySQL and MariaDB have no schema separate from the database.",
      "PostgreSQL chooses its database when connecting and cannot switch afterwards: make one connection per database.",
      "SQLite: choose the driver, then pick an existing file or a new path (the file is created on connect). No host, account or tunnel.",
      "'{{app.connection.showSystemObjects}}' includes the database's internal schemas and objects.",
      "'{{app.connection.savePassword}}' is on by default. When off, the password is used once and asked for again at the next connect.",
      "'{{common.test}}' checks the login and tunnel before saving; '{{common.connect}}' is available after saving.",
      "Passwords are stored apart from the settings: an encrypted file in the app data folder on macOS, Credential Manager on Windows. They are never exported.",
    ),
  },
  {
    id: "connections-tunnel",
    title: "SSH jump host and AWS SSM tunnels",
    content: lines(
      "A connection uses one kind of tunnel at most; turning one on turns the other off. Not available for SQLite.",
      "SSH: '{{app.connection.sshTunnelToggle}}' → jump host, port, user name, then {{app.connection.sshAuthPassword}} or {{app.connection.sshAuthPrivateKey}} (with an optional passphrase). '{{app.connection.sshSecondHopToggle}}' adds a second SSH login for databases that only the second machine can reach.",
      "SSM: '{{app.connection.ssmTunnelToggle}}' → {{app.connection.ssmRegion}}, {{app.connection.ssmSsoStartUrl}}, {{app.connection.ssmTargetInstance}} (an SSM-managed EC2 instance id such as i-0123456789abcdef0). '{{app.connection.ssmLoadInstances}}' signs in to AWS SSO in the browser and lists the instances; the sign-in is kept until it expires.",
      "In both cases the connection's own host and port must be the database address as seen from the jump host or instance (for example the RDS endpoint), not localhost.",
      "Connecting through a tunnel can take a minute or more. Tunnels close when the connection is closed or the app quits.",
    ),
  },
  {
    id: "connections-manage",
    title: "Connecting, reconnecting, duplicating, importing (DBeaver, DataGrip) and exporting connections",
    content: lines(
      "Double-click a connection to connect or disconnect it. Right-click: {{app.explorer.newQueryWithConnection}}, {{common.edit}}, {{common.duplicate}}, {{common.delete}} (asks first), {{common.connect}}/{{common.disconnect}}, {{app.explorer.reconnect}}, {{common.disconnectAll}}, {{common.refresh}}, export and import. The Connection menu has the same actions.",
      "{{app.connection.importTitle}}: choose the source. '{{app.connection.importSourceSilk}}' is a JSON file exported from Silk; '{{app.connection.importSourceDBeaver}}' is DBeaver's data-sources.json; '{{app.connection.importSourceDataGrip}}' is a DataGrip project folder. A list then shows what was found, marks duplicates and lets the user pick.",
      "Imported connections are always added as new ones, without passwords. For DBeaver and DataGrip, check SSH/SSL and driver-specific options afterwards.",
      "{{app.connection.exportTitle}}: all or selected connections to one JSON file, never with passwords. This is separate from exporting the app settings.",
      "Disconnecting, reconnecting, deleting a connection or closing the app while changes are uncommitted asks first and then rolls them back.",
      "If an idle connection was dropped, the app reconnects once by itself on the next query. See 'troubleshooting' for the messages.",
    ),
  },
  {
    id: "query-target",
    title: "Several connections at once; choosing the connection, database or schema of a tab",
    content: lines(
      "Any number of connections can be open. Each SQL tab has its own target, shown at the bottom left (connection, then database or schema). Click either to change it, or press {{key:silk.connection.selectTarget}}. The tab shows the connection name in a muted colour; hover for the full target.",
      "Run and Explain always use the focused tab's target. A tab whose connection is closed keeps it; the app never moves a tab to another connection.",
      "Switching database or schema (status bar, or right-click in the Explorer → '{{app.explorer.useDatabase}}' / '{{app.explorer.useSchema}}') applies to every tab of the SAME connection, because they share one session. It is not just for one tab.",
      "'{{app.explorer.setDefaultDatabase}}' / '{{app.explorer.setDefaultSchema}}' also saves it for the next connect.",
      "Schema switching works on Oracle and PostgreSQL. Database switching works on SQL Server, MySQL and MariaDB.",
    ),
  },
  {
    id: "transactions",
    title: "Autocommit, commit and rollback",
    content: lines(
      `Autocommit: ${DB_SETTINGS}'{{settings.database.autoCommit}}' ({{set:database.autoCommit}}). It is one setting for all connections.`,
      "With autocommit off, a write shows '{{app.transaction.pendingLabel}}' in the status bar with {{app.transaction.commit}} and {{app.transaction.rollback}}. They are also in the Run menu and in the connection's right-click menu.",
      "Pending changes belong to the connection, not the tab: commit or rollback from any tab covers all changes made through that connection and refreshes its results. Rollback asks first, commit does not.",
      "Rollback also drops grid edits of that connection that were not saved yet.",
      "Grid saves, table structure changes and object saves also wait for a commit when autocommit is off. Whether DDL can be rolled back depends on the database (Oracle and MySQL commit DDL on their own).",
      "Disconnecting, reconnecting or closing the app with pending changes asks: '{{app.transaction.discardProceed}}' or cancel.",
      "When a script contains COMMIT, the app asks whether to commit now; '{{app.transaction.keepPending}}' leaves it pending.",
    ),
  },
  {
    id: "explorer",
    title: "Explorer tree, object right-click menu, finding objects",
    content: lines(
      "Tree: connection → database (SQL Server) → schema → folders by kind ({{app.groups.tables}}, {{app.groups.views}}, {{app.groups.procedures}}, {{app.groups.functions}}, {{app.groups.packages}}, {{app.groups.triggers}}, {{app.groups.indexes}}, {{app.groups.sequences}}, {{app.groups.synonyms}}, …).",
      "Double-click or Enter: tables and views open the object editor; procedures, functions, packages and triggers open their source.",
      "Right-click a table or view: {{app.explorer.openProperties}}, {{app.explorer.openData}}, {{app.explorer.viewDdl}}, {{app.explorer.copyName}}, {{app.explorer.renameEllipsis}}, {{app.explorer.dropEllipsis}}; tables also have {{app.explorer.importData}} and create/duplicate actions. Entries that change something are disabled in read-only mode.",
      "Rename: Oracle for tables, views, procedures, functions, packages and triggers; PostgreSQL for tables and views; SQL Server for tables only; not on MySQL, MariaDB or SQLite. Rename and drop show the SQL first.",
      "The filter box above the tree only filters what is already loaded.",
      "{{key:silk.explorer.searchObjects}} opens a quick search over loaded objects of all connected databases; from 2 characters it can also search the databases themselves.",
      "The {{workbench.activityBar.search}} view ({{key:silk.view.search}}) is the most thorough: choose connections and object kinds, type at least 2 characters and press Enter. It connects selected connections by itself, shows results as they arrive and names connections that failed or timed out. Indexes and synonyms are left out by default.",
      `Descriptions (comments) next to object names: ${DB_SETTINGS}'{{settings.database.showObjectDescriptions}}' ({{set:database.explorer.showObjectDescriptions}}).`,
      "New objects not visible yet: right-click the folder or connection → {{common.refresh}}.",
    ),
  },
  {
    id: "object-create",
    title: "Creating and duplicating tables, views, indexes, triggers, procedures, functions, packages",
    content: lines(
      "Right-click the matching folder or an existing object of that kind in the Explorer.",
      "'{{app.explorer.newTable}}' opens a form for name, comment and columns. The tables folder also offers a version that opens a CREATE TABLE statement to edit.",
      "Right-click a table: '{{app.explorer.newIndex}}' and '{{app.explorer.newTrigger}}' open a SQL tab with a template; adjust it and run it.",
      "'{{app.explorer.newView}}', '{{app.explorer.newProcedure}}', '{{app.explorer.newFunction}}', '{{app.explorer.newPackage}}' start a draft. Procedures and functions are not available on SQLite; packages only on Oracle.",
      "Duplicate ('{{app.explorer.duplicateTable}}', '{{app.explorer.duplicateView}}', '{{app.explorer.duplicateProcedure}}' and so on) starts a draft filled from the existing object. Nothing is created until it is saved.",
      "All of this is disabled in read-only mode. After running a CREATE statement by hand, refresh the folder.",
    ),
  },
  {
    id: "table-structure",
    title: "Object editor: columns, keys, indexes, dependencies; changing a table's structure",
    content: lines(
      "The object editor of a table or view has two tabs. {{app.objectEditor.propertiesTab}}: {{app.objectEditor.columnsSection}}, {{app.objectEditor.indexesSection}}, {{app.objectEditor.foreignKeysSection}}, {{app.objectEditor.referencesSection}} (tables that point to this one), {{app.objectEditor.constraintsSection}}, {{app.objectEditor.triggersSection}}, {{app.objectEditor.dependenciesSection}}, {{app.objectEditor.ddlSection}}. Views lack the parts that need storage. {{app.objectEditor.dataTab}}: the rows, in the same grid as query results.",
      "Tables: name, comment and columns (name, type, length, nullable, default, comment) can be edited; '{{app.tableStructure.addColumn}}', '{{app.tableStructure.duplicateColumn}}', '{{app.tableStructure.dropColumn}}' (marks it; press again to undo).",
      "'{{app.tableStructure.save}}' ({{key:silk.file.save}}) shows the changes and the SQL, with warnings; nothing runs before '{{app.tableStructure.confirmButton}}'. '{{app.tableStructure.discard}}' undoes unsaved edits.",
      "Indexes, foreign keys and constraints cannot be edited there; use SQL.",
      "SQLite only supports adding, dropping and renaming columns this way; other changes need a table rebuild. Identity or generated columns cannot be edited.",
      "A view's DDL section is an editable source; see 'plsql-source'.",
      "Double-click a dependency or trigger to open it.",
    ),
  },
  {
    id: "plsql-source",
    title: "Editing, saving and compiling procedures, functions, packages, triggers, views; snapshots; invalid objects",
    content: lines(
      "Open the object from the Explorer. Source of views, procedures, functions and triggers is editable on Oracle, PostgreSQL, MySQL, MariaDB and SQL Server; packages (spec and body) on Oracle. SQLite sources are read-only.",
      "'{{app.plsql.actionSave}}' ({{key:silk.file.save}}) shows a diff against the database and the SQL, and saves after confirmation.",
      "'{{app.plsql.actionCompile}}' ({{key:silk.plsql.compile}}) saves and compiles immediately, WITHOUT asking.",
      "Compile errors are marked in the editor and listed; on Oracle, warnings are shown too.",
      "'{{app.plsql.actionReload}}' replaces the editor text with the database's version.",
      "Snapshots are local copies of the source, made on every save and compile and with '{{app.plsql.actionSnapshot}}'. '{{app.plsql.actionHistory}}' compares or restores them; the {{workbench.sidebar.timeline}} section in the Explorer lists them as well. The latest 20 per object are kept on this computer only.",
      "Oracle: the '{{app.groups.invalidObjects}}' folder lists invalid objects. Right-click one → {{app.explorer.recompile}}, or the folder → {{app.explorer.recompileAll}}. Objects that depend on another invalid object may need that one fixed first.",
    ),
  },
  {
    id: "sql-run",
    title: "Running SQL, scripts, explain plan, cancel, time limit, server output",
    content: lines(
      "New SQL tab: {{workbench.sidebar.newUntitled}} in the open editors section, or right-click a connection → {{app.explorer.newQueryWithConnection}}.",
      "Run: {{key:silk.query.execute}} runs the statement at the cursor, or the selection. Each statement gets its own result tab; the oldest are dropped after 10.",
      "Script: {{key:silk.query.executeScript}} runs the whole tab or the selection, including GO batches on SQL Server. It stops at the first error and rolls back the transaction (not possible with autocommit on). The result is a summary, plus tabs for result sets.",
      "Explain plan: {{key:silk.query.explain}} shows the database's own plan without running the statement as a normal query.",
      "Cancel: the button in the result panel or Run menu. The connection and an open transaction stay as they are.",
      `Time limit: ${DB_SETTINGS}'{{settings.database.queryTimeout}}' in seconds ({{set:database.queryTimeoutSec}}); 0 means no limit. Scripts get at least 300 seconds.`,
      "Text printed by the SQL (DBMS_OUTPUT, PRINT, RAISE NOTICE) appears under '{{app.query.serverOutput}}' in the result panel. No SET SERVEROUTPUT is needed.",
      "In an error message, {{app.query.goToError}} or modifier+click jumps to the position in the SQL.",
      "Elapsed time of finished queries is in {{workbench.activityBar.history}}.",
    ),
  },
  {
    id: "sql-parameters",
    title: "Parameters: ?, :name, MyBatis #{name} and dynamic SQL",
    content: lines(
      "When a statement contains placeholders, running it opens '{{app.query.parametersTitle}}'. An empty value is an empty string; tick {{app.query.parametersNull}} for SQL NULL. Enter moves to the next value and runs after the last one. Values are remembered.",
      `Settings, all under ${SETTINGS}{{settings.category.database}}: '{{settings.database.anonymousParameters}}' for ? ({{set:sql.parameters.anonymousEnabled}}); '{{settings.database.namedParameters}}' for :name ({{set:sql.parameters.namedEnabled}}); '{{settings.database.namedParameterPrefix}}' ({{set:sql.parameters.namedPrefix}}); '{{settings.database.mybatisParameters}}' ({{set:sql.parameters.mybatisEnabled}}).`,
      "MyBatis: paste the SQL body, not the whole mapper file. Supported tags: if, choose/when/otherwise, where, trim, set, bind, script. foreach and include are not supported.",
      "#{name} is bound as a parameter; ${name} is inserted into the SQL as text. true/false are booleans; an object such as person in person.name is entered as JSON; numbers are kept as text with leading zeros.",
      "If the dialog appears although a : or ? is not meant as a parameter, turn that kind off.",
    ),
  },
  {
    id: "sql-editor",
    title: "Editor: completion, formatting, go to definition, find/replace, multiple cursors, comments",
    content: lines(
      "Completion: Ctrl+Space or typing a dot. It follows the cursor position and the database: tables after FROM/JOIN, columns after an alias and dot. It prefers the default schema; the tab needs a connected target.",
      "Format: {{key:silk.sql.formatDocument}}, selection {{key:silk.sql.formatSelection}}.",
      "Go to definition: {{key:silk.editor.goToDefinition}} on a table, view or routine name opens it. The tab's connection is searched first, then the other connected ones. Linked-server names are not supported.",
      "Find {{key:silk.edit.find}}, replace {{key:silk.edit.replace}} (on macOS inside the editor: ⌥⌘F), go to line {{key:workbench.action.gotoLine}} (on macOS inside the editor: ⌃G). The find box has case, whole word, regular expression and 'in selection'.",
      `'Find in selection' by default: ${EDITOR_SETTINGS}'{{settings.editor.autoFindInSelection}}' ({{set:editor.find.autoFindInSelection}}).`,
      "Comment: line {{key:silk.edit.toggleLineComment}}, block {{key:silk.edit.toggleBlockComment}}.",
      "Lines: move {{key:silk.selection.moveLineUp}} / {{key:silk.selection.moveLineDown}}, copy {{key:silk.selection.copyLineUp}} / {{key:silk.selection.copyLineDown}}.",
      "Several cursors: {{key:silk.selection.addCursorAbove}} / {{key:silk.selection.addCursorBelow}}, next same word {{key:silk.selection.addNextOccurrence}}, all same words {{key:silk.selection.selectAllOccurrences}}, end of each selected line {{key:silk.selection.addCursorsToLineEnds}}.",
      "The {{workbench.sidebar.outline}} section in the Explorer lists the parts of the open SQL; click to jump.",
      "Right-click in the editor for run, explain, format, go to definition and clipboard actions.",
    ),
  },
  {
    id: "tabs-files",
    title: "Tabs, files, split view, drag and drop, unsaved work",
    content: lines(
      "New {{key:silk.file.newTextFile}}, open {{key:silk.file.openFile}}, save {{key:silk.file.save}}, save as {{key:silk.file.saveAs}}. File menu → {{workbench.commands.openRecentItems}} lists the last 10 SQL tabs.",
      "Next/previous tab {{key:workbench.action.nextEditor}} / {{key:workbench.action.previousEditor}}; close {{key:workbench.action.closeActiveEditor}}, all {{key:workbench.action.closeAllEditors}}, saved ones {{key:workbench.action.closeAllSavedEditors}}. Back/forward {{key:workbench.action.navigateBack}} / {{key:workbench.action.navigateForward}}.",
      "Open tabs, including unsaved SQL, come back after restarting the app. Closing a single tab with unsaved changes does lose them, so the app asks first.",
      "Split: drag a tab to an edge of the editor area or use '{{workbench.commands.splitEditorRight}}'. '{{workbench.commands.lockEditorGroup}}' keeps other objects from opening in that pane; '{{workbench.commands.closeEditorGroup}}' closes the pane.",
      "Drag and drop: SQL or text files onto the window open as tabs (up to 20 at once); an Explorer object onto the editor inserts schema.object; an Explorer item onto the AI chat adds a reference to it.",
      "A file changed by another program is reloaded if the tab has no edits; otherwise the app asks.",
    ),
  },
  {
    id: "query-history",
    title: "Query history and favorites",
    content: lines(
      "Open with the {{workbench.activityBar.history}} icon or {{key:silk.view.history}}. It lists the last 100 runs over all connections, newest first, with status, time, duration, connection and result or error.",
      "Each entry can be run again, opened ('{{app.query.openInEditor}}'), inserted ('{{app.query.insertIntoEditor}}') or added to the favorites with the star.",
      "Tabs {{app.query.historyTab}} and {{app.query.favoritesTab}}; the filter searches SQL, summary, connection and status. '{{app.query.addEditorToFavorites}}' in the Run menu saves the current SQL.",
      "'{{app.query.clearHistory}}' empties the history after asking.",
    ),
  },
  {
    id: "results-view",
    title: "Result grid: paging, row limit, total count, sort, filter, freeze and hide columns, copy, export",
    content: lines(
      `Rows per fetch: ${RESULT_SETTINGS}'{{settings.queryResult.maxRows}}' ({{set:queryResult.maxRows}}, 1 to 5000). It is not a limit on the export.`,
      `Larger results: '{{settings.queryResult.pagingMode}}' ({{set:queryResult.pagingMode}}): scroll loads more at the bottom; page shows pages with a navigator. Applies from the next run.`,
      "'{{app.query.totalCount}}' counts all rows with COUNT(*).",
      "Click a column header to sort; the header menu has {{app.query.sortAscending}}, {{app.query.sortDescending}}, {{app.query.autoSizeColumn}}, {{app.query.hideColumn}} and '{{app.query.pinColumnsUpTo}}' (freeze). The filter row is under the header. For large results, sorting and filtering query the database again.",
      `Filter row on or off: ${RESULT_SETTINGS}'{{settings.queryResult.columnFilters}}' ({{set:queryResult.filterEnabled}}).`,
      "'{{app.query.saveLayout}}' keeps width, order, hidden and frozen columns; '{{app.query.resetLayout}}' restores the original, including hidden columns.",
      "Copy: select cells and press Ctrl/⌘+C; right-click for '{{app.query.copySelectedRows}}' and '{{app.query.copyAllFiltered}}' ({{key:silk.queryResult.copyAll}}, up to 100,000 rows). Ctrl/⌘+A selects all cells.",
      "Export: '{{app.query.exportCsv}}' ({{key:silk.queryResult.exportCsv}}) and '{{app.query.exportXlsx}}' use the current filter, sort and visible columns and include all rows, not only the loaded ones. Save or cancel unsaved edits first.",
      "Badges: '{{app.query.badgeFiltered}}', '{{app.query.badgeSorted}}'; '{{app.query.badgeLayout}}' (saved column layout), '{{app.query.badgeLayoutDirty}}' (layout changed but not saved). A 'truncated' badge means more rows exist than were fetched. For '{{app.query.badgeSaveBlocked}}' see 'results-edit'.",
    ),
  },
  {
    id: "results-edit",
    title: "Editing data in the grid; why saving is blocked",
    content: lines(
      "Double-click a cell to edit. {{key:silk.queryResult.editValue}} opens a larger editor for long text. The right-click menu has '{{app.query.setNullValue}}', '{{app.query.setEmptyValue}}' and '{{app.query.setCurrentTime}}'.",
      "'{{app.query.addRow}}' adds an empty row. '{{app.query.duplicateRow}}' copies the one selected row INCLUDING its primary key; change the key before saving. '{{app.query.deleteRow}}' only marks rows; press again to unmark.",
      "Not possible in large results in scroll mode: adding and duplicating rows, pasting cells. Narrow the query or raise the row limit.",
      "Paste cells copied from Excel at the selected cell; rows past the end become new rows, and empty cells become NULL.",
      "'{{app.query.saveChanges}}' shows the UPDATE/INSERT/DELETE statements and runs them after confirmation. '{{app.query.cancelChanges}}' drops all unsaved edits. With autocommit off, a commit is still needed.",
      "The primary key of a saved row cannot be edited.",
      "Badge '{{app.query.badgeSaveBlocked}}' above the grid: edits to this result cannot be saved. The query itself ran fine. Causes: it reads a view or materialized view; the table has no primary key; a primary key column is missing from the SELECT list; it is not a plain single-table SELECT (join, union, subquery); read-only mode is on; or the connection is gone. It has nothing to do with the account's database privileges.",
      "Hovering over the badge shows the exact reason. You cannot see it: check the query for these causes (the object's kind, its primary key via get_table_structure), otherwise ask the user to hover.",
    ),
  },
  {
    id: "data-import",
    title: "Importing Excel, CSV or TSV files into a table",
    content: lines(
      "Right-click the table → '{{app.explorer.importData}}', or the import button above the grid of the table's data. File types: .xls, .xlsx, .csv, .tsv, and from the grid also .txt. The table must exist already.",
      "In '{{app.query.importPreviewTitle}}': choose the sheet and the header rows (0 = no header), and match file columns to table columns; '{{app.query.importMapByOrder}}' matches them by position, '{{app.query.importSkipColumn}}' leaves a column to its database default.",
      "Empty cells: NULL, empty string or a fixed value, for all columns or per column.",
      "Before importing, the app checks NOT NULL, numbers and text length, and shows the first failing file row.",
      "'{{app.query.importTruncateExisting}}' deletes ALL existing rows of the table first and asks for confirmation.",
      "The import writes directly to the database. Cancelling while it runs undoes this import. With autocommit off it still needs a commit.",
      "Save or cancel unsaved grid edits first. Not available in read-only mode.",
    ),
  },
  {
    id: "ai-chat",
    title: "The AI chat: setup, models, cost, what it sees and can do, call log",
    content: lines(
      `Setup: ${AI_SETTINGS}turn on '{{settings.ai.enable}}', choose {{settings.ai.provider}} (Gemini, OpenAI, Anthropic, or Custom with an OpenAI-compatible base URL) and {{settings.ai.model}}, paste the {{settings.ai.apiKey}} and save; '{{settings.ai.testConnection}}' checks it.`,
      "The user's own API key is used and the provider bills it. '{{settings.ai.modelFreeTier}}' models are free only for keys without billing; '{{settings.ai.modelPaid}}' models always cost. The link below the model in Settings opens the provider's usage page.",
      "Open the chat with {{key:silk.ai.focusChat}}. The model can also be switched in the menu below the input (not for Custom, and not while an answer is being written). Enter sends, Shift+Enter starts a new line.",
      "Hover over a message for copy, edit (own questions; later messages are removed) and regenerate (last answer). There is one conversation; '{{workbench.commands.newAiChat}}' clears it for good.",
      "Drag a connection, database, schema or object from the Explorer into the chat to refer to it.",
      `What is sent along, under ${SETTINGS}{{settings.category.ai}}: '{{settings.ai.contextSchema}}' ({{set:ai.context.includeSchema}}), '{{settings.ai.contextSelection}}' ({{set:ai.context.includeSelection}}), '{{settings.ai.contextHistory}}' ({{set:ai.context.includeQueryHistory}}), '{{settings.ai.contextPlsqlDeps}}' ({{set:ai.context.includePlsqlDeps}}).`,
      "The assistant can look up objects, columns, structure, source and dependencies, open an object's tab and open Settings. It cannot run SQL, see result grids or write to the database, and table rows are not sent to the provider.",
      `SQL it proposes has the buttons '{{app.ai.review}}' (compare, then insert or open in a new tab) and copy. '{{app.ai.executeEllipsis}}' appears only when ${AI_SETTINGS}'{{settings.ai.allowExecute}}' is on ({{set:ai.allowExecute}}); it asks before running.`,
      "Help menu → {{workbench.commands.showAiCallLog}}: time, model, tokens, duration, number of requests and retries, manual pages and tool names for the last 100 answers; never the texts or the key.",
    ),
  },
  {
    id: "settings",
    title: "All settings with their default and current values",
    content: [
      "Open with {{key:workbench.action.openSettings}}. Changes apply at once and are kept.",
      `### {{settings.category.appearance}}\n${lines(
        "{{settings.appearance.locale}} ({{set:workbench.locale}}): English or Korean, for the whole app including this chat.",
        "{{settings.appearance.colorTheme}} ({{set:workbench.colorTheme}}): system, dark or light; also in the gear menu. There is no setting for the size of the interface text.",
      )}`,
      `### {{settings.category.editor}}\n${lines(
        "{{settings.editor.fontFamily}}: empty uses the system's fixed-width font. {{settings.editor.fontLigatures}} ({{set:editor.fontLigatures}}). {{settings.editor.fontSize}} ({{set:editor.fontSize}}).",
        "{{settings.editor.tabSize}} ({{set:editor.tabSize}}), {{settings.editor.insertSpaces}} ({{set:editor.insertSpaces}}), {{settings.editor.lineNumbers}} ({{set:editor.lineNumbers}}), {{settings.editor.minimap}} ({{set:editor.minimap.enabled}}).",
        "{{settings.editor.stickyScroll}} ({{set:editor.stickyScroll.enabled}}): keeps the enclosing block visible at the top. {{settings.editor.wordWrap}} ({{set:editor.wordWrap}}; {{key:editor.action.toggleWordWrap}}). {{settings.editor.autoFindInSelection}} ({{set:editor.find.autoFindInSelection}}).",
      )}`,
      `### {{settings.category.database}}\n${lines(
        "{{settings.database.queryTimeout}} (seconds; {{set:database.queryTimeoutSec}}), {{settings.database.autoCommit}} ({{set:database.autoCommit}}).",
        "{{settings.database.readOnly}} ({{set:database.readOnly}}): one switch for all connections. Blocks every write: INSERT/UPDATE/DELETE/DDL, grid saves, imports, rename, drop, source saves and SQL proposed by the AI. SELECT and explain still work.",
        "{{settings.database.importSqlPreviewMaxRows}} ({{set:database.importSqlPreviewMaxRows}}): above this many new rows the save dialog leaves out the SQL text.",
        "{{settings.database.preloadDefaultSchema}} ({{set:database.explorer.preloadDefaultSchema}}): loads the default schema after connecting so completion and search work at once.",
        "{{settings.database.showObjectDescriptions}} ({{set:database.explorer.showObjectDescriptions}}). SQL parameters: see 'sql-parameters'.",
      )}`,
      `### {{settings.category.queryResult}}\n${lines(
        "{{settings.queryResult.maxRows}} ({{set:queryResult.maxRows}}), {{settings.queryResult.pagingMode}} ({{set:queryResult.pagingMode}}), {{settings.queryResult.columnFilters}} ({{set:queryResult.filterEnabled}}).",
        "{{settings.queryResult.rowHeight}} ({{set:queryResult.rowHeight}}), {{settings.queryResult.fontSize}} ({{set:queryResult.fontSize}}), {{settings.queryResult.nullDisplay}} ({{set:queryResult.nullDisplay}}), {{settings.queryResult.pinAnimation}} ({{set:queryResult.pinAnimation}}).",
      )}`,
      `### {{settings.category.ai}}\n${lines("See 'ai-chat'.")}`,
      `### {{settings.category.experimental}}\n${lines(
        "Features offered before their official release; they may change or be removed.",
        "{{settings.experimental.sqliteComments}} ({{set:experimental.sqliteComments.enabled}}): shows comments written in a SQLite CREATE TABLE statement next to the columns, read-only.",
      )}`,
      "Also in Settings: '{{settings.export}}' / '{{settings.import}}' as a JSON file, without connections and passwords.",
    ].join("\n"),
  },
  {
    id: "shortcuts",
    title: "All keyboard shortcuts and how to change them",
    content: [
      "{{keys}}",
      lines(
        "macOS: the system takes ⌘Tab and ⌘H for itself. Ctrl works in place of ⌘ for app shortcuts, so switch tabs with Ctrl+Tab; replace in the editor is ⌥⌘F, go to line ⌃G, redo ⇧⌘Z.",
        "In the result grid: Enter edits a cell or opens the value editor, Ctrl/⌘+C copies, Ctrl/⌘+A selects all cells.",
        "Change them: {{key:workbench.action.openGlobalKeybindings}} or gear → {{workbench.commands.keyboardShortcuts}}. Search, click the pencil, press the new keys and confirm. A conflict is reported but allowed. Changed rows are marked '{{workbench.keybindings.changedBadge}}' and can be reset.",
      ),
    ].join("\n"),
  },
  {
    id: "troubleshooting",
    title: "Error messages, lost connections, slow or missing things, updates, logs",
    content: lines(
      "'{{app.query.connectionLostNotRetried}}': the connection broke while a write was running. It may or may not have been applied; check the data before running it again.",
      "'{{app.query.connectionLostPendingNotRun}}' and '{{app.query.connectionLostPendingDiscarded}}': the database rolled back uncommitted changes when the connection broke.",
      `'{{app.query.timedOutUnlimited}}' or a message naming the seconds: raise ${DB_SETTINGS}'{{settings.database.queryTimeout}}' ({{set:database.queryTimeoutSec}}).`,
      "'{{app.query.readOnlyBlocked}}': turn off read-only mode in Settings.",
      "'{{app.query.noConnectionTarget}}': choose a connection at the bottom left.",
      "Data changed here but other programs do not see it: it is probably not committed; look for '{{app.transaction.pendingLabel}}' in the status bar.",
      "Table missing in the Explorer or in completion: refresh, check the schema and the filter box, and '{{app.connection.showSystemObjects}}' for system objects.",
      "Fewer rows than expected: the result was cut at '{{settings.queryResult.maxRows}}', or a filter is active.",
      "AI chat: quota or overload messages come from the provider; wait or choose another model.",
      "Updates: the app checks at start and every few hours and asks before installing. By hand: gear → {{workbench.commands.checkForUpdates}}.",
      "Help menu: {{workbench.commands.copyDiagnostics}} (a summary without secrets, for support), {{workbench.commands.openLogFolder}}, {{workbench.commands.about}} (version).",
    ),
  },
];
