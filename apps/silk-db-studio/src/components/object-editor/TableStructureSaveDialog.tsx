import { useEffect, useState } from "react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useBackdropDismiss } from "@silk-studio/ui/hooks/useBackdropDismiss.ts";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { TableStructureSaveDialogService } from "../../services/connection/tableStructureSaveDialogService";
import {
  executeTableStructureSave,
  formatTableStructureSaveError,
} from "../../services/connection/tableStructureSaveService";
import type { ColumnChange, FieldChange } from "../../services/connection/tableStructureDiff";
import { formatColumnTypeParts } from "../../services/connection/tableColumnTypeFormat";
import "../connections/ExplorerObjectMutationDialog.css";
import "../plsql/PlsqlSaveDialog.css";
import "./TableStructureSaveDialog.css";

type SaveView = "changes" | "sql";

type Translate = ReturnType<typeof useI18n>["t"];

type ColumnSummary = {
  key: string;
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string | null | undefined;
  comment: string | null | undefined;
};

type FieldRow = { label: string; before: string; after: string };

function display(value: string | null | undefined): string {
  return value === null || value === undefined || value === "" ? "—" : value;
}

function yesNo(value: boolean, t: Translate): string {
  return value ? t("app.columns.yes") : t("app.columns.no");
}

function summarize(change: ColumnChange): ColumnSummary[] {
  if (change.op === "add") {
    const { column } = change;
    return [{
      key: change.rowId,
      name: column.name,
      type: formatColumnTypeParts(column.typeName, column.length, column.scale),
      nullable: column.nullable,
      defaultValue: column.defaultValue,
      comment: column.comment,
    }];
  }
  if (change.op === "drop") {
    const { original } = change;
    return [{
      key: change.rowId,
      name: original.name,
      type: formatColumnTypeParts(original.typeName, original.columnSize, original.decimalDigits),
      nullable: original.nullable ?? true,
      defaultValue: original.defaultValue,
      comment: original.comment,
    }];
  }
  return [];
}

function textRow(label: string, change: FieldChange<string | null> | null): FieldRow[] {
  return change ? [{ label, before: display(change.before), after: display(change.after) }] : [];
}

function alterRows(change: Extract<ColumnChange, { op: "alter" }>, t: Translate): FieldRow[] {
  return [
    ...textRow(t("app.columns.name"), change.renamed),
    ...textRow(t("app.columns.type"), change.type),
    ...(change.nullable
      ? [{
          label: t("app.columns.nullable"),
          before: yesNo(change.nullable.before, t),
          after: yesNo(change.nullable.after, t),
        }]
      : []),
    ...textRow(t("app.columns.defaultValue"), change.defaultValue),
    ...textRow(t("app.columns.comment"), change.comment),
  ];
}

/** Full definition of added or dropped columns. */
function ColumnSummaryTable({ columns, t }: { columns: ColumnSummary[]; t: Translate }) {
  return (
    <table className="table-structure-save-dialog__table">
      <thead>
        <tr>
          <th>{t("app.columns.name")}</th>
          <th>{t("app.columns.type")}</th>
          <th>{t("app.columns.nullable")}</th>
          <th>{t("app.columns.defaultValue")}</th>
          <th>{t("app.columns.comment")}</th>
        </tr>
      </thead>
      <tbody>
        {columns.map((column) => (
          <tr key={column.key}>
            <td className="table-structure-save-dialog__strong">{display(column.name)}</td>
            <td>{display(column.type)}</td>
            <td>{yesNo(column.nullable, t)}</td>
            <td>{display(column.defaultValue)}</td>
            <td>{display(column.comment)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Before/after values of what changed on the table itself or on one column. */
function FieldChangeTable({ title, rows, t }: { title: string; rows: FieldRow[]; t: Translate }) {
  return (
    <table className="table-structure-save-dialog__table table-structure-save-dialog__table--fields">
      <thead>
        <tr>
          <th>{title}</th>
          <th>{t("app.tableStructure.changeBefore")}</th>
          <th>{t("app.tableStructure.changeAfter")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <td>{row.label}</td>
            <td>{row.before}</td>
            <td className="table-structure-save-dialog__strong">{row.after}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TableStructureSaveDialog() {
  const { t } = useI18n();
  const [request, setRequest] = useState(() => TableStructureSaveDialogService.getRequest());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [executing, setExecuting] = useState(false);
  const [view, setView] = useState<SaveView>("changes");

  function close() {
    if (executing) return;
    TableStructureSaveDialogService.close(false);
  }

  const backdropDismiss = useBackdropDismiss(close, !executing);

  useEffect(() => {
    return TableStructureSaveDialogService.onDidChange(() => {
      setRequest(TableStructureSaveDialogService.getRequest());
      setErrorMessage(null);
      setExecuting(false);
      setView("changes");
    });
  }, []);

  if (!request) {
    return null;
  }

  async function handleConfirm() {
    if (!request || executing || request.blockers.length > 0) return;
    const current = request;
    setExecuting(true);
    setErrorMessage(null);
    try {
      await executeTableStructureSave(
        current.tabId,
        current.ref,
        current.statements,
        current.changes,
      );
      TableStructureSaveDialogService.close(true);
    } catch (error) {
      setErrorMessage(
        formatTableStructureSaveError(error, t("app.tableStructure.saveFailed")),
      );
      setExecuting(false);
    }
  }

  const { changes } = request;
  const added = changes.columns.filter((c) => c.op === "add").flatMap(summarize);
  const dropped = changes.columns.filter((c) => c.op === "drop").flatMap(summarize);
  const modified = changes.columns.flatMap((c) => (c.op === "alter" ? [c] : []));
  const tableRows = [
    ...textRow(t("app.tableStructure.tableName"), changes.tableRename),
    ...textRow(t("app.tableStructure.tableComment"), changes.tableComment),
  ];

  return (
    <div
      className="explorer-mutation-dialog__backdrop"
      role="presentation"
      {...backdropDismiss}
    >
      <div
        className="explorer-mutation-dialog table-structure-save-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="table-structure-save-dialog-title"
      >
        <header className="explorer-mutation-dialog__header">
          <h2 id="table-structure-save-dialog-title">{t("app.tableStructure.saveDialogTitle")}</h2>
          <button
            type="button"
            className="explorer-mutation-dialog__close"
            aria-label={t("common.close")}
            disabled={executing}
            onClick={close}
          >
            <Codicon name="close" />
          </button>
        </header>

        <div className="explorer-mutation-dialog__body table-structure-save-dialog__body">
          <p className="explorer-mutation-dialog__summary">
            {t("app.tableStructure.saveDialogSummary").replace("{label}", request.objectLabel)}
          </p>

          <div className="plsql-save-dialog__tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={view === "changes"}
              className={`plsql-save-dialog__tab${
                view === "changes" ? " plsql-save-dialog__tab--active" : ""
              }`}
              disabled={executing}
              onClick={() => setView("changes")}
            >
              {t("app.tableStructure.changesTab")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "sql"}
              className={`plsql-save-dialog__tab${
                view === "sql" ? " plsql-save-dialog__tab--active" : ""
              }`}
              disabled={executing}
              onClick={() => setView("sql")}
            >
              {t("app.tableStructure.sqlTab")}
            </button>
          </div>

          {view === "changes" ? (
            <div className="table-structure-save-dialog__changes">
              {changes.isEmpty ? (
                <p className="explorer-mutation-dialog__hint">{t("app.tableStructure.noChanges")}</p>
              ) : null}
              {tableRows.length > 0 ? (
                <div className="table-structure-save-dialog__group">
                  <h3 className="table-structure-save-dialog__group-title">
                    {t("app.tableStructure.tableSection")}
                  </h3>
                  <FieldChangeTable title={request.objectLabel} rows={tableRows} t={t} />
                </div>
              ) : null}
              {added.length > 0 ? (
                <div className="table-structure-save-dialog__group">
                  <h3 className="table-structure-save-dialog__group-title">
                    {t("app.tableStructure.addedSection")} ({added.length})
                  </h3>
                  <ColumnSummaryTable columns={added} t={t} />
                </div>
              ) : null}
              {dropped.length > 0 ? (
                <div className="table-structure-save-dialog__group">
                  <h3 className="table-structure-save-dialog__group-title">
                    {t("app.tableStructure.droppedSection")} ({dropped.length})
                  </h3>
                  <ColumnSummaryTable columns={dropped} t={t} />
                </div>
              ) : null}
              {modified.length > 0 ? (
                <div className="table-structure-save-dialog__group">
                  <h3 className="table-structure-save-dialog__group-title">
                    {t("app.tableStructure.modifiedSection")} ({modified.length})
                  </h3>
                  {modified.map((change) => (
                    <FieldChangeTable
                      key={change.rowId}
                      title={change.original.name}
                      rows={alterRows(change, t)}
                      t={t}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <p className="explorer-mutation-dialog__hint">
                Review the SQL below. Nothing is written until you confirm.
              </p>
              <pre className="explorer-mutation-dialog__sql">{request.sql}</pre>
            </>
          )}

          {request.blockers.length > 0 ? (
            <ul
              className="explorer-mutation-dialog__hint table-structure-save-dialog__blockers"
              role="alert"
            >
              <li>{t("app.tableStructure.blockersTitle")}</li>
              {request.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          ) : null}
          {request.warnings.length > 0 ? (
            <ul className="explorer-mutation-dialog__hint" role="status">
              {request.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
          {errorMessage ? (
            <p className="explorer-mutation-dialog__error" role="alert">
              {errorMessage}
            </p>
          ) : null}
        </div>

        <footer className="explorer-mutation-dialog__footer">
          <button
            type="button"
            className="explorer-mutation-dialog__button"
            disabled={executing}
            onClick={close}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="explorer-mutation-dialog__button explorer-mutation-dialog__button--primary"
            disabled={executing || request.blockers.length > 0}
            onClick={() => void handleConfirm()}
          >
            {executing ? t("app.tableStructure.saving") : t("app.tableStructure.confirmButton")}
          </button>
        </footer>
      </div>
    </div>
  );
}

export default TableStructureSaveDialog;
