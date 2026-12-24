import { useEffect, useState } from "react";
import type { editor } from "monaco-editor";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";

type DiffNavigationProps = {
  /** Null until the diff editor has mounted. */
  diffEditor: editor.IStandaloneDiffEditor | null;
};

const NO_TARGETS = { previous: false, next: false };

/** Which directions have a change to go to, seen from the cursor in the modified (right) editor. */
function readTargets(diffEditor: editor.IStandaloneDiffEditor) {
  const changes = diffEditor.getLineChanges();
  const modified = diffEditor.getModifiedEditor();
  const cursorLine = modified.getPosition()?.lineNumber;
  const lineCount = modified.getModel()?.getLineCount();
  if (!changes || changes.length === 0 || !cursorLine || !lineCount) return NO_TARGETS;

  // The line `goToDiff` puts the cursor on. A pure deletion is reported as the line before it
  // (end line 0), and one at the end of the file points past the last line.
  const lines = changes.map((change) =>
    Math.min(
      change.modifiedEndLineNumber === 0
        ? change.modifiedStartLineNumber + 1
        : change.modifiedStartLineNumber,
      lineCount,
    ),
  );
  return {
    previous: lines.some((line) => line < cursorLine),
    next: lines.some((line) => line > cursorLine),
  };
}

/** Previous/next change buttons, disabled when there is no change in that direction. */
function DiffNavigation({ diffEditor }: DiffNavigationProps) {
  const { t } = useI18n();
  const [targets, setTargets] = useState(NO_TARGETS);

  useEffect(() => {
    if (!diffEditor) {
      setTargets(NO_TARGETS);
      return;
    }
    const update = () => setTargets(readTargets(diffEditor));
    update();
    const subscriptions = [
      diffEditor.onDidUpdateDiff(update),
      diffEditor.getModifiedEditor().onDidChangeCursorPosition(update),
    ];
    return () => subscriptions.forEach((subscription) => subscription.dispose());
  }, [diffEditor]);

  return (
    <div className="plsql-save-dialog__diff-nav">
      <button
        type="button"
        className="explorer-mutation-dialog__button"
        title={t("app.plsql.previousDiff")}
        aria-label={t("app.plsql.previousDiff")}
        disabled={!targets.previous}
        onClick={() => diffEditor?.goToDiff("previous")}
      >
        <Codicon name="arrow-up" />
      </button>
      <button
        type="button"
        className="explorer-mutation-dialog__button"
        title={t("app.plsql.nextDiff")}
        aria-label={t("app.plsql.nextDiff")}
        disabled={!targets.next}
        onClick={() => diffEditor?.goToDiff("next")}
      >
        <Codicon name="arrow-down" />
      </button>
    </div>
  );
}

export default DiffNavigation;
