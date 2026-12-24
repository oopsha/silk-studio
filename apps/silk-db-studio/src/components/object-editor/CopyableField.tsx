import { useEffect, useState, type ReactNode } from "react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { AppNotificationService } from "@silk-studio/workbench/services/notifications/appNotificationService.ts";

type CopyableFieldProps = {
  value: string;
  label: string;
  className?: string;
  /** Shown instead of the read-only input, e.g. an editable input or a multi-line comment. */
  children?: ReactNode;
};

/** Selectable value (read-only by default) with a copy button on the right while hovered. */
function CopyableField({ value, label, className = "", children }: CopyableFieldProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch (error) {
      console.warn("[object-editor] copy failed", error);
      AppNotificationService.show(t("app.query.copyFailed"), "error");
    }
  }

  return (
    <div className="object-editor-header__copyable">
      {children ?? (
        <input
          className={`object-editor-header__input object-editor-header__input--readonly ${className}`}
          value={value}
          aria-label={label}
          readOnly
          spellCheck={false}
        />
      )}
      {value ? (
        <button
          type="button"
          className="object-editor-header__copy"
          title={t("common.copy")}
          aria-label={`${label} ${t("common.copy")}`}
          onClick={() => void copy()}
        >
          <Codicon name={copied ? "check" : "copy"} />
        </button>
      ) : null}
    </div>
  );
}

export default CopyableField;
