import { useEffect, useState } from "react";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { onPasswordRequest, type PasswordRequest } from "../archivePasswords.ts";
import { trError } from "../errorMessages";
import { tr } from "../i18n";

/** Asks for the password of an archive that cannot even be listed without it. */
export function PasswordDialog() {
  const [request, setRequest] = useState<PasswordRequest | null>(null);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => onPasswordRequest((next) => { setPassword(""); setRequest(next); }), []);
  useEffect(() => { if (!request) setShowPassword(false); }, [request]);
  if (!request) return null;

  const cancel = () => request.answer(null);
  const name = request.path.slice(Math.max(request.path.lastIndexOf("\\"), request.path.lastIndexOf("/")) + 1);
  return (
    <div className="workbench-confirm-dialog__backdrop" role="presentation">
      <form className="workbench-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="zip-password-title" onSubmit={(event) => { event.preventDefault(); if (password) request.answer(password); }} onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Escape") cancel(); }}>
        <header className="workbench-confirm-dialog__header" data-tauri-drag-region>
          <h2 id="zip-password-title">{tr("암호 입력")}</h2>
          <button type="button" className="workbench-confirm-dialog__close" aria-label={tr("닫기")} onClick={cancel}><Codicon name="close" /></button>
        </header>
        <div className="workbench-confirm-dialog__body zip-extract-body">
          <strong>{name}</strong>
          <p role={request.error ? "alert" : undefined}>{request.error ? trError(request.error) : tr("암호가 걸린 압축 파일입니다. 암호를 입력하세요.")}</p>
          <input className="zip-extract-password" type={showPassword ? "text" : "password"} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={tr("암호")} aria-label={tr("암호")} autoFocus />
          <label className="zip-extract-show"><input type="checkbox" checked={showPassword} onChange={(event) => setShowPassword(event.target.checked)} />{" "}{tr("암호 표시")}</label>
        </div>
        <footer className="workbench-confirm-dialog__footer">
          <button type="button" className="workbench-confirm-dialog__button" onClick={cancel}>{tr("취소")}</button>
          <button type="submit" className="workbench-confirm-dialog__button workbench-confirm-dialog__button--primary" disabled={!password}>{tr("확인")}</button>
        </footer>
      </form>
    </div>
  );
}
