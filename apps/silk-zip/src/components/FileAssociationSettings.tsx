import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { detectWorkbenchPlatform } from "@silk-studio/ui/platform/fonts.ts";
import { tr } from "../i18n";
import { trError } from "../errorMessages";

type Association = { extension: string; registered: boolean; isDefault: boolean };

/** Extensions picked by "필수 선택": the archive types people open most. */
const ESSENTIAL = ["zip", "7z", "rar", "tar", "tgz", "gz", "bz2", "xz"];

function sameSet(a: Set<string>, b: Set<string>) {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

/** 설정 > 파일 연결: which archive types open in Silk Zip (Windows and macOS). */
export default function FileAssociationSettings() {
  const windows = detectWorkbenchPlatform() === "windows";
  const mac = detectWorkbenchPlatform() === "mac";
  const [items, setItems] = useState<Association[]>([]);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  // Windows 10 cannot open this app's own page of the default apps settings; say where to go.
  const [byFileType, setByFileType] = useState(false);

  const show = (list: Association[]) => {
    setItems(list);
    setChecked(new Set(list.filter((item) => item.registered).map((item) => item.extension)));
  };

  useEffect(() => {
    if (!windows && !mac) return;
    // macOS always lists the app; there the checks are the types to make it the default for.
    void invoke<Association[]>("file_associations").then((list) => {
      if (windows) { show(list); return; }
      setItems(list);
      setChecked(new Set(ESSENTIAL));
    });
    if (windows) void invoke<boolean>("default_apps_by_file_type").then(setByFileType).catch(() => undefined);
    // The default app is changed outside the app: refresh the badges on return, keeping unsaved checks.
    const refresh = () => void invoke<Association[]>("file_associations").then(setItems);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [windows, mac]);

  const saved = useMemo(() => new Set(items.filter((item) => item.registered).map((item) => item.extension)), [items]);
  const changed = !sameSet(saved, checked);

  if (!windows && !mac) {
    return (
      <section className="settings-section">
        <h2 className="settings-section__title">{tr("파일 연결")}</h2>
        <p className="zip-assoc__note">{tr("이 운영체제에서는 시스템 설정에서 기본 앱을 지정하세요.")}</p>
      </section>
    );
  }

  const toggle = (extension: string, on: boolean) => {
    setChecked((current) => {
      const next = new Set(current);
      if (on) next.add(extension);
      else next.delete(extension);
      return next;
    });
  };

  const apply = async () => {
    setBusy(true);
    setMessage("");
    try {
      show(await invoke<Association[]>("set_file_associations", { extensions: [...checked] }));
      setMessage(tr("파일 연결을 저장했습니다."));
    } catch (error) {
      setMessage(trError(String(error)));
    } finally {
      setBusy(false);
    }
  };

  const makeDefault = async () => {
    setBusy(true);
    setMessage("");
    try {
      const list = await invoke<Association[]>("set_file_associations", { extensions: [...checked] });
      setItems(list);
      // The user may have kept the other app when macOS asked.
      const kept = list.filter((item) => checked.has(item.extension) && !item.isDefault).map((item) => `.${item.extension}`);
      setMessage(kept.length ? tr("바뀌지 않은 형식: {0}", kept.join(", ")) : tr("기본 앱으로 지정했습니다."));
    } catch (error) {
      setMessage(trError(String(error)));
      // Some types may have been changed before the refusal.
      void invoke<Association[]>("file_associations").then(setItems);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section">
      <h2 className="settings-section__title">{tr("파일 연결")}</h2>
      {mac ? <p className="zip-assoc__note">{tr("선택한 형식을 더블클릭하면 Silk Zip으로 열리도록 기본 앱으로 지정합니다. macOS가 형식마다 확인 창을 띄우면 Silk Zip 사용을 선택하세요.")}</p> : <p className="zip-assoc__note">
        {tr("선택한 형식을 Silk Zip으로 열도록 등록합니다. 다른 앱이 이미 기본 앱인 형식은 Windows 정책상 직접 바꿀 수 없으니, 등록 후")}{" "}<b>{tr("Windows 기본 앱 설정")}</b>{tr("에서 Silk Zip을 선택하세요.")}
      </p>}
      <div className="zip-assoc__actions">
        <button type="button" className="settings-button" onClick={() => setChecked(new Set(ESSENTIAL.filter((ext) => items.some((item) => item.extension === ext))))}>
          {tr("필수 선택")}
        </button>
        <button type="button" className="settings-button" onClick={() => setChecked(new Set(items.map((item) => item.extension)))}>
          {tr("모두 선택")}
        </button>
        <button type="button" className="settings-button" onClick={() => setChecked(new Set())}>
          {tr("모두 해제")}
        </button>
      </div>
      <div className="zip-assoc__grid">
        {items.map((item) => (
          <label key={item.extension} className="settings-checkbox zip-assoc__item" title={item.isDefault ? tr("Silk Zip이 기본 앱입니다.") : undefined}>
            <input type="checkbox" checked={checked.has(item.extension)} onChange={(event) => toggle(item.extension, event.target.checked)} />
            <span>.{item.extension}</span>
            {item.isDefault && <span className="zip-assoc__badge">{tr("기본")}</span>}
          </label>
        ))}
      </div>
      <div className="zip-assoc__actions">
        {mac ? (
          <button type="button" className="settings-button" disabled={busy || !items.some((item) => checked.has(item.extension) && !item.isDefault)} onClick={() => void makeDefault()}>
            {tr("기본 앱으로 지정")}
          </button>
        ) : (
          <>
            <button type="button" className="settings-button" disabled={busy || !changed} onClick={() => void apply()}>
              {tr("적용")}
            </button>
            <button type="button" className="settings-button" onClick={() => void invoke("open_default_apps_settings")}>
              {tr("Windows 기본 앱 설정 열기")}
            </button>
          </>
        )}
        {message && <span className="zip-assoc__message">{message}</span>}
      </div>
      {mac ? <p className="zip-assoc__note">{tr("다른 앱으로 되돌리거나 지정되지 않을 때는 Finder에서 파일을 선택하고 파일 > 정보 가져오기 > 다음으로 열기에서 앱을 고른 뒤 \"모두 변경...\"을 누르세요.")}</p> : null}
      {byFileType ? <p className="zip-assoc__note">{tr("Windows 10에서는 열린 화면 아래의 \"파일 형식별 기본 앱 선택\"에서 확장자마다 Silk Zip을 선택하세요.")}</p> : null}
    </section>
  );
}
