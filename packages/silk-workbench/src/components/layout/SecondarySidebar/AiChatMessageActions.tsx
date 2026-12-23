import { useEffect, useState } from "react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useI18n } from "../../../platform/i18n/useI18n";
import { AiChatService } from "../../../services/ai/aiChatService";
import type { AiChatUiMessage } from "../../../services/ai/aiChatTypes";
import { findAiModel } from "../../../services/settings/aiSettingsConstants";

type AiChatMessageActionsProps = {
  message: AiChatUiMessage;
  /** No new request can be sent now; copying still works. */
  disabled: boolean;
  canRegenerate: boolean;
  onEdit: () => void;
};

function formatTime(at: number, locale: string): string {
  const date = new Date(at);
  const isToday = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(locale, {
    ...(isToday ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

export function AiChatMessageActions({
  message,
  disabled,
  canRegenerate,
  onEdit,
}: AiChatMessageActionsProps) {
  const { t, locale } = useI18n();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);

  const modelLabel =
    message.provider && message.model
      ? (findAiModel(message.provider, message.model)?.label ?? message.model)
      : message.model;
  const info = [
    modelLabel,
    message.at === undefined ? undefined : formatTime(message.at, locale),
  ].filter(Boolean);
  const copyLabel = t("common.copy");

  return (
    <div
      className={`secondary-sidebar__message-actions secondary-sidebar__message-actions--${message.role}${
        message.status === "error" && canRegenerate
          ? " secondary-sidebar__message-actions--visible"
          : ""
      }`}
    >
      <span
        className="secondary-sidebar__message-info"
        title={
          message.at === undefined
            ? undefined
            : new Date(message.at).toLocaleString(locale)
        }
      >
        {info.join(" · ")}
      </span>
      {message.role === "user" ? (
        <button
          type="button"
          className="secondary-sidebar__icon-button"
          title={t("app.ai.editMessage")}
          aria-label={t("app.ai.editMessage")}
          disabled={disabled}
          onClick={onEdit}
        >
          <Codicon name="edit" />
        </button>
      ) : null}
      {canRegenerate ? (
        <button
          type="button"
          className="secondary-sidebar__icon-button"
          title={t("app.ai.regenerate")}
          aria-label={t("app.ai.regenerate")}
          disabled={disabled}
          onClick={() => void AiChatService.regenerateLastAnswer()}
        >
          <Codicon name="refresh" />
        </button>
      ) : null}
      <button
        type="button"
        className="secondary-sidebar__icon-button"
        title={copyLabel}
        aria-label={copyLabel}
        onClick={() =>
          void navigator.clipboard.writeText(message.content).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        <Codicon name={copied ? "check" : "copy"} />
      </button>
    </div>
  );
}
