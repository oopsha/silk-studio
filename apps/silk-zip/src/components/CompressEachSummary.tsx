import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import type { CreateResult } from "../archive";
import { formatDuration } from "../formatDuration";
import { formatFileSize } from "../formatFileSize";
import { tr } from "../i18n";
import { CompressionIssues } from "./CompressionIssues";

export type CompletedArchive = CreateResult & { elapsedMs: number; inputBytes: number };

/** The result of "compress each": every archive made, and how many items a cancel left out. */
export function CompressEachSummary({ items, notRun, onOpenFolder, onClose }: {
  items: CompletedArchive[];
  notRun: number;
  onOpenFolder: () => void;
  onClose: () => void;
}) {
  const elapsedMs = items.reduce((total, item) => total + item.elapsedMs, 0);
  return (
    <div className="workbench-confirm-dialog__backdrop" role="presentation">
      <div className="workbench-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="zip-each-title">
        <header className="workbench-confirm-dialog__header" data-tauri-drag-region>
          <h2 id="zip-each-title">{tr("압축 완료")}</h2>
          <button type="button" className="workbench-confirm-dialog__close" aria-label={tr("닫기")} onClick={onClose}><Codicon name="close" /></button>
        </header>
        <div className="workbench-confirm-dialog__body zip-extract-body">
          <p>{[
            tr("압축 파일 {0}개를 만들었습니다. ({1})", items.length.toLocaleString(), formatDuration(elapsedMs)),
            ...(notRun ? [tr("취소하여 압축하지 않은 항목: {0}개", notRun.toLocaleString())] : []),
          ].join("\n")}</p>
          <ul className="zip-batch">
            {items.map((item) => (
              <li key={item.path}>
                <strong title={item.path}>{item.path.slice(Math.max(item.path.lastIndexOf("\\"), item.path.lastIndexOf("/")) + 1)}</strong>
                <span>{`${item.entries.toLocaleString()}${tr("개 항목")} · ${tr("원본 {0} → 압축 파일 {1}", formatFileSize(item.inputBytes), formatFileSize(item.size))}`}</span>
              </li>
            ))}
          </ul>
          <CompressionIssues issues={items.flatMap((item) => item.issues)} />
        </div>
        <footer className="workbench-confirm-dialog__footer">
          <button type="button" className="workbench-confirm-dialog__button" onClick={onOpenFolder}>{tr("폴더 열기")}</button>
          <button type="button" className="workbench-confirm-dialog__button workbench-confirm-dialog__button--primary" autoFocus onClick={onClose}>{tr("확인")}</button>
        </footer>
      </div>
    </div>
  );
}
