import { useState } from "react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { ConnectionService } from "../../../services/connection/connectionService";
import {
  commitConnection,
  rollbackConnection,
} from "../../../services/connection/connectionTransactionService";
import { usePendingConnectionIds } from "../../../services/connection/usePendingConnectionIds";
import "./TransactionStatusItem.css";

function PendingConnection({ connectionId }: { connectionId: string }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const name = ConnectionService.getProfile(connectionId)?.name ?? connectionId;

  const run = async (action: (id: string) => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action(connectionId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="status-bar__transaction-group"
      title={t("app.transaction.pendingTooltip").replace("{name}", name)}
    >
      <span className="status-bar__transaction-label">
        <Codicon name="circle-filled" />
        <span>{t("app.transaction.pendingNamedLabel").replace("{name}", name)}</span>
      </span>
      <button
        type="button"
        className="status-bar__transaction-action"
        title={t("app.transaction.commitTitle").replace("{name}", name)}
        aria-label={t("app.transaction.commitTitle").replace("{name}", name)}
        disabled={busy}
        onClick={() => void run(commitConnection)}
      >
        <Codicon name="check" />
      </button>
      <button
        type="button"
        className="status-bar__transaction-action"
        title={t("app.transaction.rollbackTitle").replace("{name}", name)}
        aria-label={t("app.transaction.rollbackTitle").replace("{name}", name)}
        disabled={busy}
        onClick={() => void run(rollbackConnection)}
      >
        <Codicon name="discard" />
      </button>
    </div>
  );
}

/**
 * Status bar indicator + commit/rollback for every connection with uncommitted changes,
 * whichever editor is active: a change made from the explorer may have no editor at all.
 */
function TransactionStatusItem() {
  const pendingIds = usePendingConnectionIds();
  return (
    <>
      {pendingIds.map((connectionId) => (
        <PendingConnection key={connectionId} connectionId={connectionId} />
      ))}
    </>
  );
}

export default TransactionStatusItem;
