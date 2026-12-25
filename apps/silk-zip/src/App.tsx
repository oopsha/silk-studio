import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { isTauri } from "@tauri-apps/api/core";
// The version shown in the About dialog comes from package.json, which is bumped with each release.
import packageInfo from "../package.json";
import { CompressionIssues } from "./components/CompressionIssues";
import { CompressEachSummary, type CompletedArchive } from "./components/CompressEachSummary";
import { averageSpeed, JobProgress, JobTarget, useProgressDetailed } from "./components/JobProgress";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import ActivityBar from "@silk-studio/workbench/components/layout/ActivityBar/index.ts";
import type { ActivityViewContribution } from "@silk-studio/workbench/services/view/viewService.ts";
import { startWindowLayoutSync } from "@silk-studio/workbench/services/layout/windowLayoutSync.ts";
import TitleBar from "@silk-studio/workbench/components/layout/TitleBar/index.ts";
import Menubar from "@silk-studio/workbench/components/menubar/index.ts";
import { detectWorkbenchPlatform } from "@silk-studio/ui/platform/fonts.ts";
import "./activityBar";
import "./menubar";
import { canOpenAdminWindow } from "./adminWindow";
import LicensesDialog from "./components/LicensesDialog";
import { WEBSITE_LINKS, websiteUrl } from "./websiteLinks";
import { CommandsRegistry } from "@silk-studio/workbench/platform/commands/commandRegistry.ts";
import { ContextKeyService } from "@silk-studio/workbench/platform/context/contextKeyService.ts";
import { KeybindingsRegistry } from "@silk-studio/workbench/platform/keybinding/keybindingRegistry.ts";
import AppToast from "@silk-studio/workbench/components/diagnostics/AppToast.tsx";
import AboutDialog from "@silk-studio/workbench/components/diagnostics/AboutDialog.tsx";
import { AboutDialogService } from "@silk-studio/workbench/services/diagnostics/aboutDialogService.ts";
import ConfirmDialog from "@silk-studio/workbench/components/dialogs/ConfirmDialog.tsx";
import { ConfirmDialogService } from "@silk-studio/workbench/services/dialog/confirmDialogService.ts";
import { getCurrentWindow, ProgressBarStatus, LogicalSize } from "@tauri-apps/api/window";
import { cancelArchive, createArchive, openInstallFolder, openWebsite, openOutputFolder, revealInFolder, openNewWindow, exitApp, takeOpenedFiles, saveArchiveAs, clipboardPrepareDir, clipboardCopyDir, clipboardReadFiles, isElevated, reportArchiveProgressDiagnostic, takeLaunchRequest, showJobWindow, uniquePath, waitExtractFolder, type ArchiveListing, type CreateProgress } from "./archive";
import { startNativeMenubar } from "@silk-studio/workbench/services/nativeMenubar/nativeMenubarService.ts";
import CommandPalette from "@silk-studio/workbench/components/commands/index.ts";
import ZipSettingsPage from "./components/ZipSettingsPage";
import ZipKeybindingsPage from "./components/ZipKeybindingsPage";
import { HistoryService } from "@silk-studio/editor/services/history/historyService.ts";
import { UserKeybindingsService } from "@silk-studio/workbench/platform/keybinding/userKeybindingsService.ts";
import { getZipSettings, setPage, updateZipSettings, useZipSettings, usePage, ZIP_COLUMNS, ZIP_VIEW_MODES, type ZipPage } from "./zipSettings";
import ArchiveExplorer, { type RenameEntry } from "./components/ArchiveExplorer";
import { findDropFolder, highlightDropTarget } from "./dropTarget";
import { FOCUS_SEARCH_EVENT } from "./components/ArchiveSearchView";
import { ViewService } from "@silk-studio/workbench/services/view/viewService.ts";
import { LayoutService } from "@silk-studio/workbench/services/layout/layoutService.ts";
import RenameDialog from "./components/RenameDialog";
import { siblingNames } from "./archiveSource";
import { usePendingChanges, type PendingState } from "./pendingChanges";
import CommandBar from "./components/CommandBar";
import Codicon from "@silk-studio/ui/components/icons/Codicon.tsx";
import { ExtractDialog, useExtraction } from "./components/ExtractDialog";
import { PasswordDialog } from "./components/PasswordDialog";
import { openListing, rememberPassword } from "./archivePasswords";
import { editFocusedText } from "./editFocusedText";
import { useCompressionDraft } from "./components/useCompressionDraft";
import { startRecentArchives } from "./recentArchives";
import { archiveStem, joinPath, parentFolder, type ExtractTarget } from "./extractTargets";
import { quickArchivePath } from "./launchRequest";
import { pickExtractFolder } from "./pickExtractFolder";
import { dialogContentHeight } from "./dialogContentHeight";
import { formatDuration } from "./formatDuration";
import { formatFileSize } from "./formatFileSize";
import { tr } from "./i18n";
import { useI18n } from "@silk-studio/workbench/platform/i18n/useI18n.ts";
import { trError } from "./errorMessages";

/** The icon toolbar under the menu bar is kept but hidden; extraction lives in the explorer title row. */
const SHOW_COMMAND_BAR = false;

const ARCHIVE_FILE_FILTERS = [
  { get name() { return tr("압축 파일"); }, extensions: ["zip", "zipx", "tar", "tgz", "taz", "gz", "gzip", "bz2", "xz", "txz", "lz", "lzma", "lzh", "lha", "iso", "7z", "zpaq", "rar", "rar5"] },
  { get name() { return tr("모든 파일"); }, extensions: ["*"] },
];

const activityViews: readonly ActivityViewContribution[] = [
  { id: "explorer", icon: "files", get label() { return tr("탐색기"); }, render: () => null },
  { id: "search", icon: "search", get label() { return tr("검색"); }, render: () => null },
];

/**
 * How far a compression is, from 0 to 1. The time goes partly into the bytes and partly into each
 * item (opening it, the virus scanner, its header), so the two shares are averaged: by bytes alone
 * thousands of small files would show hardly any progress.
 */
function compressionShare(progress: CreateProgress, folders: number): number {
  const bytes = progress.totalBytes > 0 ? progress.completedBytes / progress.totalBytes : null;
  // Folders count as done from the start, so only the files make up the item share (it starts at 0).
  const files = progress.totalEntries - folders;
  const items = files > 0 ? Math.max(0, progress.completedEntries - folders) / files : null;
  if (bytes === null) return items ?? 0;
  if (items === null) return bytes;
  return (bytes + items) / 2;
}

function App() {
  // Re-renders everything when the display language changes.
  const { locale } = useI18n();
  // The Explorer menu and the folder dialog follow the same language.
  useEffect(() => { void invoke("set_native_language", { language: locale }).catch(() => undefined); }, [locale]);
  const { viewMode, visibleColumns } = useZipSettings();
  useEffect(() => startWindowLayoutSync(), []);
  const [licensesOpen, setLicensesOpen] = useState(false);
  const closeLicenses = useCallback(() => setLicensesOpen(false), []);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef<HTMLDivElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [format, setFormat] = useState("zip");
  const [outputPath, setOutputPath] = useState(tr("새 압축.zip"));
  // The saved language is applied after the first render, so a still-default name follows it.
  useEffect(() => {
    setOutputPath((current) => current.replace(/^(?:새 압축|New Archive)(?=\.[^.\\/]+$)/, tr("새 압축")));
  }, [locale]);
  const draft = useCompressionDraft(outputPath.split(/[\\/]/).pop() || tr("새 압축.zip"));
  const files = draft.entries.map((entry) => entry.archivePath);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [splitSize, setSplitSize] = useState("none");
  const [customSplitSize, setCustomSplitSize] = useState("100");
  const [compressionMethod, setCompressionMethod] = useState("normal");
  const [outputConfirmed, setOutputConfirmed] = useState(false);
  // A one-click compression asked for from outside (Explorer menu); it starts once the items are scanned.
  const [quickCompress, setQuickCompress] = useState<{ paths: string[]; extension: "zip" | "7z" } | null>(null);
  const [preparationMessage, setPreparationMessage] = useState("");
  const [compressionProgress, setCompressionProgress] = useState<CreateProgress | null>(null);
  const [compressionError, setCompressionError] = useState<string | null>(null);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [completedArchive, setCompletedArchive] = useState<CompletedArchive | null>(null);
  // "Compress each" stops at a cancel; the archives made until then are still reported.
  const [eachCancelled, setEachCancelled] = useState(false);
  const [archive, setArchive] = useState<ArchiveListing | null>(null);
  const [loading, setLoading] = useState(false);
  // True until the launch request is read, and while a file given on the command line is being opened:
  // the empty "new archive" screen is not drawn meanwhile, so the window goes straight to the file.
  const [launching, setLaunching] = useState(true);
  const launchOpenRef = useRef(false);
  /** The archive being read; its (empty) view is shown meanwhile so the window does not change layout. */
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [elevated, setElevated] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ entry: RenameEntry; siblings: string[]; inArchive: boolean } | null>(null);
  const archiveSelection = useRef<RenameEntry | null>(null);
  const folderRef = useRef("");
  const selectedPathsRef = useRef<string[]>([]);
  const pending = usePendingChanges(archive);
  const shownArchive: ArchiveListing | null = archive ?? (opening ? { path: opening, format: "", engine: "", entries: [], warnings: [] } : null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  // Archives left through back/forward are kept as they were (listing, unapplied edits, open folder),
  // so coming back neither reads the file again nor loses the edits.
  const visited = useRef(new Map<string, { archive: ArchiveListing; state: PendingState | null; folder: string }>());
  const lastFolders = useRef(new Map<string, string>());
  const [startFolder, setStartFolder] = useState("");
  const rememberFolder = useCallback((archivePath: string, folder: string) => { lastFolders.current.set(archivePath, folder); }, []);
  useEffect(() => {
    if (!archive) return;
    return () => {
      visited.current.delete(archive.path);
      visited.current.set(archive.path, { archive, state: pendingRef.current.snapshot(), folder: lastFolders.current.get(archive.path) ?? "" });
      // Only the most recent few stay in memory; a big listing is large.
      while (visited.current.size > 5) visited.current.delete(visited.current.keys().next().value as string);
    };
  }, [archive]);
  // Edit commands act on the opened archive, or on the new archive while none is open.
  const activeRef = useRef(pending);
  activeRef.current = archive ? pending : draft.pending;
  const [folderPrompt, setFolderPrompt] = useState<{ folder: string; siblings: string[] } | null>(null);
  const addActions = useRef({ files: () => {}, folder: () => {}, paste: () => {}, copy: () => {}, addPaths: async (_paths: string[], _folder: string) => {} });
  const page = usePage();
  const pageRef = useRef(page);
  pageRef.current = page;
  // A settings page replaces the explorer; the folder that was open comes back with it.
  useEffect(() => {
    if (page && archive) setStartFolder(lastFolders.current.get(archive.path) ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);
  const [settingsOpen, setSettingsOpen] = useState(true);
  const busy = useRef(false);
  const creating = useRef(false);
  const activeCreateId = useRef<string | null>(null);
  const extractionController = useExtraction();
  const extraction = useRef(extractionController);
  extraction.current = extractionController;
  const createDraft = useRef({ archive, files, format, outputPath, password, confirmPassword, splitSize, customSplitSize, compressionMethod, outputConfirmed, preparationMessage, resetDraft: draft.reset });
  createDraft.current = { archive, files, format, outputPath, password, confirmPassword, splitSize, customSplitSize, compressionMethod, outputConfirmed, preparationMessage, resetDraft: draft.reset };

  useEffect(() => {
    if (!addMenuOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (!addMenuRef.current?.contains(event.target as Node)) setAddMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAddMenuOpen(false);
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [addMenuOpen]);

  useEffect(() => { if (isTauri()) void isElevated().then(setElevated).catch(() => undefined); }, []);

  // macOS: the shared title bar has no in-window menu, so install the system menu bar.
  useEffect(() => startNativeMenubar({ appName: "Silk Zip" }), []);

  useEffect(() => {
    if (!page) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setPage(null); };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [page]);

  // Navigation history: every screen (create form, open archive, settings pages) is a location.
  useEffect(() => {
    const uri = page ? `zip:page:${page}` : archive ? `zip:archive:${archive.path}` : "zip:create";
    if ((HistoryService.current()?.uri ?? "zip:create") === uri) return;
    const name = archive?.path.split(/[\/]/).pop() ?? "";
    // A file opened at start replaces the first screen instead of leaving "new archive" behind it.
    const record = archive && launchOpenRef.current ? (location: Parameters<typeof HistoryService.push>[0]) => HistoryService.replace(location) : (location: Parameters<typeof HistoryService.push>[0]) => HistoryService.push(location);
    if (archive) launchOpenRef.current = false;
    record({ uri, label: page === "settings" ? tr("설정") : page === "keybindings" ? tr("키보드 단축키") : archive ? name : tr("새 압축 만들기") });
  }, [archive, page]);

  // Suppress the browser's own context menu; text fields keep it for copy/paste.
  useEffect(() => {
    const block = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      event.preventDefault();
    };
    document.addEventListener("contextmenu", block);
    return () => document.removeEventListener("contextmenu", block);
  }, []);

  useEffect(() => {
    ContextKeyService.set("canAddEntries", page === null && (archive ? pending.editable : compressionProgress === null));
  }, [archive, page, compressionProgress, pending.editable]);

  useEffect(() => {
    for (const mode of ZIP_VIEW_MODES) ContextKeyService.set(`silkZip.viewMode.${mode.id}`, viewMode === mode.id);
  }, [viewMode]);

  useEffect(() => {
    for (const column of ZIP_COLUMNS) ContextKeyService.set(`silkZip.column.${column.id}`, visibleColumns.includes(column.id));
  }, [visibleColumns]);

  useEffect(() => {
    ContextKeyService.set("hasOpenArchive", archive !== null);
    ContextKeyService.set("hasArchiveEntrySelection", false);
  }, [archive]);

  // Files dropped on the window are added to the shown folder; a folder row or tree item under the pointer wins.
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const locate = (position: { x: number; y: number }) => findDropFolder(position, activeRef.current.view, folderRef.current);
    void getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (pageRef.current !== null) return;
      if (payload.type === "enter" || payload.type === "over") {
        setDragActive(true);
        highlightDropTarget(locate(payload.position).element);
      } else if (payload.type === "leave") {
        setDragActive(false);
        highlightDropTarget(null);
      } else if (payload.type === "drop") {
        setDragActive(false);
        const { folder } = locate(payload.position);
        highlightDropTarget(null);
        const paths = payload.paths ?? [];
        if (!paths.length || creating.current) return;
        if (!activeRef.current.editable) { setError(tr("이 형식의 압축 파일은 수정할 수 없습니다. (zip, 7z, tar만 가능)")); return; }
        void addActions.current.addPaths(paths, folder);
      }
    }).then((stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    }).catch((reason) => console.warn("[silkZip.fileDrop] 드롭 이벤트 연결 실패:", reason));
    return () => { cancelled = true; setDragActive(false); highlightDropTarget(null); unlisten?.(); };
  }, []);

  const recentRef = useRef<ReturnType<typeof startRecentArchives> | null>(null);
  const openPathRef = useRef<(path: string) => Promise<void>>(async () => {});
  // The recent list follows use: whichever way an archive gets opened, it moves to the top.
  useEffect(() => { if (archive) recentRef.current?.record(archive.path); }, [archive?.path]);

  useEffect(() => {
    let disposed = false;
    const openPath = async (path: string) => {
      if (busy.current) return;
      if (!(await confirmDiscard())) return;
      busy.current = true;
      try {
        setOpening(path);
        setLoading(true);
        setError(null);
        const result = await openListing(path);
        if (!result) launchOpenRef.current = false;
        else if (!disposed) setArchive(result);
      } catch (reason) {
        launchOpenRef.current = false;
        if (!disposed) setError(String(reason));
      } finally {
        busy.current = false;
        if (!disposed) { setLoading(false); setOpening(null); }
      }
    };
    openPathRef.current = openPath;
    const recentArchives = startRecentArchives(openPath);
    recentRef.current = recentArchives;
    const confirmDiscard = async (): Promise<boolean> => {
      if (!pendingRef.current.dirty) return true;
      return ConfirmDialogService.confirm({
        title: tr("변경 사항이 적용되지 않았습니다"),
        message: tr("대기 중인 변경 {0}개가 압축 파일에 아직 반영되지 않았습니다. 버리고 계속할까요?", pendingRef.current.count.toLocaleString()),
        confirmLabel: tr("버리고 계속"),
        cancelLabel: tr("취소"),
        danger: true,
      });
    };
    const openArchive = async () => {
      if (busy.current) return;
      busy.current = true;
      try {
        const path = await open({ multiple: false, directory: false, filters: ARCHIVE_FILE_FILTERS });
        if (disposed || !path || Array.isArray(path)) return;
        if (!(await confirmDiscard())) return;
        setOpening(path);
        setLoading(true);
        setError(null);
        const result = await openListing(path);
        if (result && !disposed) setArchive(result);
      } catch (reason) {
        if (!disposed) setError(String(reason));
      } finally {
        busy.current = false;
        if (!disposed) { setLoading(false); setOpening(null); }
      }
    };
    const newArchive = async () => {
      if (creating.current) return;
      if (!(await confirmDiscard())) return;
      const draft = createDraft.current;
      const hasUnsavedWork = draft.files.length > 0
        || draft.format !== "zip"
        || draft.outputPath !== tr("새 압축.zip")
        || draft.password !== ""
        || draft.confirmPassword !== ""
        || draft.splitSize !== "none"
        || draft.compressionMethod !== "normal"
        || draft.outputConfirmed;
      if (draft.archive === null && hasUnsavedWork) {
        const confirmed = await ConfirmDialogService.confirm({
          title: tr("새 압축"),
          message: tr("현재 작업은 저장되지 않습니다. 새 압축을 시작할까요?"),
          confirmLabel: tr("새 압축"),
          cancelLabel: tr("취소"),
        });
        if (!confirmed) return;
      }
      setArchive(null);
      setError(null);
      draft.resetDraft();
      setFormat("zip");
      setOutputPath(tr("새 압축.zip"));
      setPassword("");
      setConfirmPassword("");
      setShowPassword(false);
      setSplitSize("none");
      setCustomSplitSize("100");
      setCompressionMethod("normal");
      setOutputConfirmed(false);
      setPreparationMessage("");
      setCompletedArchive(null);
    };
    const extractCurrentArchive = (target: ExtractTarget) => () => {
      const current = createDraft.current.archive;
      if (current) void extraction.current.start(current.path, target);
    };
    const closeArchive = async () => {
      if (!createDraft.current.archive || busy.current) return;
      if (!(await confirmDiscard())) return;
      setArchive(null);
      setError(null);
    };
    const openArchiveFolder = async () => {
      const current = createDraft.current.archive;
      if (!current) return;
      try { await revealInFolder(current.path); }
      catch (reason) { setError(String(reason)); }
    };
    const unregisterOpenFolder = CommandsRegistry.registerCommand("silkZip.file.openFolder", openArchiveFolder);
    const unregisterTest = CommandsRegistry.registerCommand("silkZip.file.test", () => {
      const current = createDraft.current.archive;
      if (current) void extraction.current.startTest(current.path);
    });
    const unregisterTestKey = KeybindingsRegistry.registerKeybinding("silkZip.file.test", detectWorkbenchPlatform() === "mac" ? "Cmd+T" : "Ctrl+T");
    const newWindow = (admin: boolean) => async () => {
      try { await openNewWindow(admin); }
      catch (reason) { setError(String(reason)); }
    };
    const unregisterNewWindow = CommandsRegistry.registerCommand("silkZip.file.newFolder", newWindow(false));
    const unregisterNewWindowAdmin = canOpenAdminWindow ? CommandsRegistry.registerCommand("silkZip.file.newFolderAdmin", newWindow(true)) : () => {};
    const unregisterNewWindowKeys = [
      KeybindingsRegistry.registerKeybinding("silkZip.file.newFolder", detectWorkbenchPlatform() === "mac" ? "Cmd+Shift+N" : "Ctrl+Shift+N"),
      ...(canOpenAdminWindow ? [KeybindingsRegistry.registerKeybinding("silkZip.file.newFolderAdmin", "Ctrl+Alt+N")] : []),
    ];
    const saveArchiveCopy = async () => {
      const current = createDraft.current.archive;
      if (!current) return;
      const extension = /\.([^.\\/]+)$/.exec(current.path)?.[1];
      const target = await save({
        defaultPath: current.path,
        filters: extension ? [{ name: extension.toUpperCase(), extensions: [extension] }, { name: tr("모든 파일"), extensions: ["*"] }] : undefined,
      });
      if (!target) return;
      try {
        await saveArchiveAs(current.path, target);
        const openSaved = await ConfirmDialogService.confirm({ title: tr("다른 이름으로 저장"), message: tr("저장했습니다.\n{0}\n\n저장한 파일을 열까요?", target), confirmLabel: tr("열기"), cancelLabel: tr("닫기") });
        if (openSaved && !busy.current) {
          busy.current = true;
          try {
            setLoading(true);
            setError(null);
            const result = await openListing(target);
            if (result && !disposed) setArchive(result);
          } catch (reason) {
            if (!disposed) setError(String(reason));
          } finally {
            busy.current = false;
            if (!disposed) setLoading(false);
          }
        }
      } catch (reason) {
        await ConfirmDialogService.confirm({ title: tr("저장 실패"), message: trError(String(reason)), confirmLabel: tr("확인"), hideCancel: true });
      }
    };
    const unregisterSaveAs = CommandsRegistry.registerCommand("silkZip.file.saveAs", saveArchiveCopy);
    const quit = async () => {
      if (!(await confirmDiscard())) return;
      const busyNow = creating.current || extraction.current.state?.phase === "running";
      if (busyNow) {
        const confirmed = await ConfirmDialogService.confirm({
          title: tr("종료"),
          message: tr("작업이 진행 중입니다. 지금 종료하면 작업이 중단됩니다. 종료할까요?"),
          confirmLabel: tr("종료"),
          cancelLabel: tr("취소"),
          danger: true,
        });
        if (!confirmed) return;
      }
      try { await exitApp(); }
      catch (reason) { setError(String(reason)); }
    };
    const unregisterExit = CommandsRegistry.registerCommand("silkZip.file.exit", quit);
    const unregisterExitKey = KeybindingsRegistry.registerKeybinding("silkZip.file.exit", detectWorkbenchPlatform() === "mac" ? "Cmd+W" : "Ctrl+W");
    const unregisterAdd = [
      CommandsRegistry.registerCommand("silkZip.edit.addFiles", () => addActions.current.files()),
      CommandsRegistry.registerCommand("silkZip.edit.addFolder", () => addActions.current.folder()),
      KeybindingsRegistry.registerKeybinding("silkZip.edit.addFiles", "Insert"),
      CommandsRegistry.registerCommand("silkZip.edit.find", () => {
        // Opens the search view; when it is already shown, only moves focus to its input.
        if (ViewService.getActiveViewId() !== "search" || !LayoutService.isSidebarVisible()) ViewService.openView("search");
        setTimeout(() => window.dispatchEvent(new Event(FOCUS_SEARCH_EVENT)), 0);
      }),
      KeybindingsRegistry.registerKeybinding("silkZip.edit.find", "Ctrl+F"),
      KeybindingsRegistry.registerKeybinding("silkZip.edit.find", "Ctrl+Shift+F"),
      CommandsRegistry.registerCommand("silkZip.help.openInstallFolder", () => { void openInstallFolder().catch((error) => ConfirmDialogService.confirm({ title: tr("설치 위치를 열지 못했습니다"), message: trError(String(error)), confirmLabel: tr("확인"), hideCancel: true })); }),
      CommandsRegistry.registerCommand("silkZip.help.about", () => AboutDialogService.show()),
      ...WEBSITE_LINKS.map(({ id, path }) => CommandsRegistry.registerCommand(id, () => { void openWebsite(websiteUrl(path)).catch((error) => ConfirmDialogService.confirm({ title: tr("페이지를 열지 못했습니다"), message: trError(String(error)), confirmLabel: tr("확인"), hideCancel: true })); })),
      KeybindingsRegistry.registerKeybinding("silkZip.help.about", "F1"),
      CommandsRegistry.registerCommand("silkZip.tools.repair", async () => {
        if (busy.current || extraction.current.state !== null) return;
        const source = await open({ multiple: false, directory: false, title: tr("복구할 압축 파일 선택"), filters: ARCHIVE_FILE_FILTERS });
        if (!source || Array.isArray(source)) return;
        const folder = parentFolder(source);
        const target = await save({
          title: tr("복구한 압축 파일 저장"),
          defaultPath: folder ? joinPath(folder, tr("{0}_복구.zip", archiveStem(source))) : tr("{0}_복구.zip", archiveStem(source)),
          filters: [{ name: "ZIP", extensions: ["zip"] }, { name: "7z", extensions: ["7z"] }],
        });
        if (!target) return;
        void extraction.current.startRepair(source, target, (path) => { void openPathRef.current(path); });
      }),
      ...ZIP_COLUMNS.map((column) => CommandsRegistry.registerCommand(`silkZip.column.${column.id}`, () => {
        const current = getZipSettings().visibleColumns;
        const next = current.includes(column.id) ? current.filter((id) => id !== column.id) : [...current, column.id];
        updateZipSettings({ visibleColumns: ZIP_COLUMNS.map((item) => item.id).filter((id) => next.includes(id)) });
      })),
      ...ZIP_VIEW_MODES.map((mode) => CommandsRegistry.registerCommand(`silkZip.viewMode.${mode.id}`, () => updateZipSettings({ viewMode: mode.id }))),
      CommandsRegistry.registerCommand("silkZip.edit.copy", () => { if (!editFocusedText(false)) addActions.current.copy(); }),
      KeybindingsRegistry.registerKeybinding("silkZip.edit.copy", "Ctrl+C"),
      CommandsRegistry.registerCommand("silkZip.edit.paste", () => { if (!editFocusedText(true)) addActions.current.paste(); }),
      KeybindingsRegistry.registerKeybinding("silkZip.edit.paste", "Ctrl+V"),
    ];
    const removeSelected = () => {
      const active = activeRef.current;
      if (active.editable && selectedPathsRef.current.length) active.remove(selectedPathsRef.current);
    };
    const unregisterDelete = [
      CommandsRegistry.registerCommand("silkZip.edit.delete", removeSelected),
      KeybindingsRegistry.registerKeybinding("silkZip.edit.delete", "Delete"),
    ];
    const unregisterRename = CommandsRegistry.registerCommand("silkZip.edit.rename", () => {
      const active = activeRef.current;
      const entry = archiveSelection.current;
      if (entry && active.editable && active.view) setRenameTarget({ entry, siblings: siblingNames(active.view, entry.path), inArchive: true });
    });
    const unregisterRenameKey = KeybindingsRegistry.registerKeybinding("silkZip.edit.rename", "F2");
    const unregisterClose = CommandsRegistry.registerCommand("silkZip.file.closeArchive", closeArchive);
    const unregisterCloseKey = KeybindingsRegistry.registerKeybinding("silkZip.file.closeArchive", "F4");
    const unregisterExtract = CommandsRegistry.registerCommand("silkZip.file.extract", () => extractCurrentArchive(getZipSettings().extractTarget)());
    const openSettings = () => setPage("settings");
    const restoreLocation = async () => {
      const uri = HistoryService.current()?.uri ?? "zip:create";
      if (uri === "zip:create") { setArchive(null); setPage(null); return; }
      if (uri.startsWith("zip:page:")) { setPage(uri.slice("zip:page:".length) as ZipPage); return; }
      const path = uri.slice("zip:archive:".length);
      if (createDraft.current.archive?.path === path) { setPage(null); return; }
      const kept = visited.current.get(path);
      if (kept) {
        if (kept.state) pendingRef.current.restore(kept.state);
        setStartFolder(kept.folder);
        setError(null);
        setArchive(kept.archive);
        setPage(null);
        return;
      }
      setStartFolder("");
      try {
        setOpening(path);
        setLoading(true);
        setError(null);
        const result = await openListing(path);
        if (result) setArchive(result);
        setPage(null);
      } catch (reason) {
        setError(String(reason));
      } finally {
        setLoading(false);
        setOpening(null);
      }
    };
    const stopHistory = HistoryService.onDidChange(() => { void restoreLocation(); });
    const unregisterSettings = [
      CommandsRegistry.registerCommand("workbench.action.openSettings", openSettings),
      KeybindingsRegistry.registerKeybinding("workbench.action.openSettings", "Ctrl+,"),
      CommandsRegistry.registerCommand("workbench.action.navigateBack", () => HistoryService.goBack()),
      CommandsRegistry.registerCommand("workbench.action.navigateForward", () => HistoryService.goForward()),
      KeybindingsRegistry.registerKeybinding("workbench.action.navigateBack", "Alt+Left"),
      KeybindingsRegistry.registerKeybinding("workbench.action.navigateForward", "Alt+Right"),
      CommandsRegistry.registerCommand("workbench.action.openGlobalKeybindings", () => setPage("keybindings")),
      KeybindingsRegistry.registerKeybinding("workbench.action.openGlobalKeybindings", "Ctrl+K Ctrl+S"),
    ];
    const unregisterExtractHere = CommandsRegistry.registerCommand("silkZip.file.extractHere", extractCurrentArchive("here"));
    const unregisterExtractNamed = CommandsRegistry.registerCommand("silkZip.file.extractNamed", extractCurrentArchive("named"));
    const mac = detectWorkbenchPlatform() === "mac";
    const unregisterExtractKeys = [
      KeybindingsRegistry.registerKeybinding("silkZip.file.extract", mac ? "Cmd+E" : "Ctrl+E"),
      KeybindingsRegistry.registerKeybinding("silkZip.file.extractHere", mac ? "Cmd+Shift+C" : "Ctrl+Shift+C"),
      KeybindingsRegistry.registerKeybinding("silkZip.file.extractNamed", mac ? "Cmd+Shift+S" : "Ctrl+Shift+S"),
    ];
    const unregister = CommandsRegistry.registerCommand("silkZip.file.openArchive", openArchive);
    const unregisterNew = CommandsRegistry.registerCommand("silkZip.file.newArchive", newArchive);
    const unregisterKey = KeybindingsRegistry.registerKeybinding("silkZip.file.openArchive", detectWorkbenchPlatform() === "mac" ? "Cmd+O" : "Ctrl+O");
    const unregisterNewKey = KeybindingsRegistry.registerKeybinding("silkZip.file.newArchive", detectWorkbenchPlatform() === "mac" ? "Cmd+N" : "Ctrl+N");
    // Re-apply the user's shortcut changes now that every default is registered.
    UserKeybindingsService.reapply();
    const onKeyDown = (event: KeyboardEvent) => { KeybindingsRegistry.handleKeyboardEvent(event); };
    window.addEventListener("keydown", onKeyDown);
    return () => { disposed = true; recentArchives.stop(); unregisterNewKey(); unregisterNew(); unregisterDelete.forEach((stop) => stop()); unregisterAdd.forEach((stop) => stop()); unregisterSaveAs(); unregisterRename(); unregisterRenameKey(); unregisterExit(); unregisterExitKey(); stopHistory(); unregisterSettings.forEach((stop) => stop()); unregisterNewWindow(); unregisterNewWindowAdmin(); unregisterNewWindowKeys.forEach((stop) => stop()); unregisterTest(); unregisterTestKey(); unregisterOpenFolder(); unregisterClose(); unregisterCloseKey(); unregisterExtract(); unregisterExtractHere(); unregisterExtractNamed(); unregisterExtractKeys.forEach((stop) => stop()); unregisterKey(); unregister(); window.removeEventListener("keydown", onKeyDown); };
  }, []);
  const addToArchive = async (paths: string[], folder: string = folderRef.current) => {
    try {
      const message = archive ? await pending.add(paths, folder) : await draft.add(paths, folder);
      if (message) setError(message);
    } catch (reason) {
      setError(String(reason));
    }
  };
  const addFiles = async () => {
    setAddMenuOpen(false);
    const selected = await open({ multiple: true, directory: false });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    await addToArchive(paths);
  };
  /** Selected archive entries go to the clipboard as real files (extracted into a temporary folder). */
  const copyToClipboard = async () => {
    if (!archive || page !== null || !selectedPathsRef.current.length) return;
    try {
      const dir = await clipboardPrepareDir();
      await extractionController.startCopy(archive.path, dir, selectedPathsRef.current, () => {
        clipboardCopyDir(dir).catch((reason) => setError(String(reason)));
      });
    } catch (reason) {
      setError(String(reason));
    }
  };
  /** Files on the clipboard are added like dropped files. */
  const pasteFromClipboard = async () => {
    if (page !== null) return;
    if (archive && !pending.editable) { setError(tr("이 형식의 압축 파일은 수정할 수 없습니다. (zip, 7z, tar만 가능)")); return; }
    try {
      const paths = await clipboardReadFiles();
      if (!paths.length) { setError(tr("클립보드에 붙여넣을 파일이 없습니다.")); return; }
      await addToArchive(paths);
    } catch (reason) {
      setError(String(reason));
    }
  };
  addActions.current = { files: () => { void addFiles(); }, folder: () => { void addFolder(); }, paste: () => { void pasteFromClipboard(); }, copy: () => { void copyToClipboard(); }, addPaths: addToArchive };
  const addFolder = async () => {
    setAddMenuOpen(false);
    const selected = await open({ multiple: true, directory: true });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    await addToArchive(paths);
  };
  const applyPending = () => {
    if (!archive) return;
    const archivePath = archive.path;
    const { changes, adds } = pending.request();
    void extractionController.startUpdate(archivePath, changes, adds, () => {
      void openListing(archivePath).then((result) => { if (result) setArchive(result); setError(null); }).catch((reason) => setError(String(reason)));
    });
  };
  const chooseOutputPath = async (): Promise<string | null> => {
    const selected = await save({
      defaultPath: outputPath,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (selected) {
      setOutputPath(selected);
      setOutputConfirmed(true);
      setPreparationMessage("");
      return selected;
    }
    return null;
  };
  const runCompression = async (destination: string) => {
    const operationId = crypto.randomUUID();
    creating.current = true;
    activeCreateId.current = operationId;
    setCancelRequested(false);
    setCompressionError(null);
    setQuickPreparing(false);
    // Starts as "preparing": the engine reads the files' details first, so the dialog does not
    // flip from "compressing" back to "checking" a moment later.
    setCompressionProgress({ phase: "preparing", completedBytes: 0, totalBytes: draft.entries.reduce((total, entry) => total + (entry.size ?? 0), 0), completedEntries: 0, totalEntries: files.length });
    setPreparationMessage("");
    const compressionLevel = compressionMethod === "fast" ? 1 : compressionMethod === "maximum" ? 9 : 6;
    const progressDiagnostics = {
      receivedCount: 0,
      reportedCount: 0,
      lastReportedAt: performance.now(),
      lastMessageAt: performance.now(),
      latest: { completedBytes: 0, totalBytes: 0, completedEntries: 0, totalEntries: files.length },
      reporting: false,
    };
    const reportProgressDiagnostic = async () => {
      if (progressDiagnostics.reporting) return;
      progressDiagnostics.reporting = true;
      const now = performance.now();
      const receivedSinceLastSample = progressDiagnostics.receivedCount - progressDiagnostics.reportedCount;
      const sampleIntervalMs = Math.max(1, Math.round(now - progressDiagnostics.lastReportedAt));
      progressDiagnostics.reportedCount = progressDiagnostics.receivedCount;
      progressDiagnostics.lastReportedAt = now;
      const latest = progressDiagnostics.latest;
      try {
        await reportArchiveProgressDiagnostic(operationId, {
          receivedCount: progressDiagnostics.receivedCount,
          receivedSinceLastSample,
          sampleIntervalMs,
          ...latest,
          lastMessageAgeMs: Math.max(0, Math.round(now - progressDiagnostics.lastMessageAt)),
        });
      } catch {
        // Diagnostics must not interrupt archive creation.
      } finally {
        progressDiagnostics.reporting = false;
      }
    };
    const diagnosticTimer = window.setInterval(() => { void reportProgressDiagnostic(); }, 1000);
    try {
      const splitSizeMb = splitSize === "none"
        ? null
        : splitSize === "custom"
          ? Number(customSplitSize)
          : Number(splitSize);
      const splitSizeBytes = splitSizeMb === null ? null : splitSizeMb * 1024 * 1024;
      const inputEntrySizes = draft.entries.map((entry) => entry.directory ? 0 : entry.size ?? 0);
      // Items added a moment ago keep the size and time read then, so the engine does not read them again.
      const knownStats = draft.entries.map((entry) => entry.sourcePath && entry.scannedAt !== undefined && entry.scannedModified !== undefined && Date.now() - entry.scannedAt < 120_000
        ? { size: entry.directory ? 0 : entry.size ?? 0, modified: entry.scannedModified, directory: entry.directory }
        : null);
      const compressionStartedAt = performance.now();
      const result = await createArchive(operationId, draft.entries, knownStats, inputEntrySizes, destination, format, compressionLevel, (format === "zip" || format === "7z") ? password : "", (format === "zip" || format === "7z") ? splitSizeBytes : null, (progress) => {
        progressDiagnostics.receivedCount += 1;
        progressDiagnostics.lastMessageAt = performance.now();
        progressDiagnostics.latest = {
          completedBytes: progress.completedBytes,
          totalBytes: progress.totalBytes,
          completedEntries: progress.completedEntries,
          totalEntries: progress.totalEntries,
        };
        setCompressionProgress(progress);
      });
      rememberPassword(result.path, password);
      setCompletedArchive({ ...result, elapsedMs: performance.now() - compressionStartedAt, inputBytes: progressDiagnostics.latest.totalBytes });
      setOutputConfirmed(false);
    } catch (reason) {
      const message = String(reason);
      if (message.includes("취소")) {
        setPreparationMessage(tr("압축 작업을 취소했습니다."));
        setEachCancelled(true);
      } else setCompressionError(message);
    } finally {
      window.clearInterval(diagnosticTimer);
      void reportProgressDiagnostic();
      creating.current = false;
      activeCreateId.current = null;
      setCompressionProgress(null);
      setCancelRequested(false);
    }
  };
  const prepareCompression = async () => {
    if (files.length === 0) return;
    if (!["zip", "tar", "gz", "tgz", "xz", "7z"].includes(format)) {
      setPreparationMessage(tr("현재 압축 생성은 ZIP, TAR, GZ, TGZ, XZ, 7z 형식만 지원합니다."));
      return;
    }
    if ((format === "gz" || format === "xz") && (draft.entries.length !== 1 || draft.entries[0].directory)) {
      await ConfirmDialogService.confirm({
        title: tr("{0} 압축", format.toUpperCase()),
        message: tr("{0}는 파일 하나만 압축할 수 있습니다. 여러 파일이나 폴더는 TGZ 또는 TAR을 사용하세요.", format.toUpperCase()),
        confirmLabel: tr("확인"),
        hideCancel: true,
      });
      return;
    }
    if (splitSize !== "none") {
      const splitSizeMb = splitSize === "custom" ? Number(customSplitSize) : Number(splitSize);
      if (!Number.isSafeInteger(splitSizeMb) || splitSizeMb < 1 || !Number.isSafeInteger(splitSizeMb * 1024 * 1024)) {
        setPreparationMessage(tr("분할 크기는 1MB 이상의 정수로 입력하세요."));
        return;
      }
    }
    if (password !== confirmPassword) {
      setPreparationMessage(tr("암호가 일치하는지 확인하세요."));
      return;
    }
    setPreparationMessage("");
    let destination = outputPath;
    if (!outputConfirmed) {
      const selected = await chooseOutputPath();
      if (!selected) return;
      destination = selected;
    }
    await runCompression(destination);
  };
  useEffect(() => {
    if (!quickCompress || draft.scanning || draft.entries.length === 0) return;
    const { paths, extension } = quickCompress;
    setQuickCompress(null);
    setFormat(extension);
    const wanted = quickArchivePath(paths, extension, draft.entries[0]?.directory === true && paths.length === 1);
    // Never write over (or into) something that exists, e.g. compressing "a.zip" beside itself.
    void uniquePath(wanted).catch(() => wanted).then((output) => {
      setOutputPath(output);
      setOutputConfirmed(true);
      setStartQuick(true);
    });
  }, [quickCompress, draft.scanning, draft.entries]);
  const [startQuick, setStartQuick] = useState(false);
  useEffect(() => {
    if (!startQuick) return;
    setStartQuick(false);
    void prepareCompression();
  }, [startQuick]);
  // Quick mode (a one-shot Explorer job): only the progress/result dialog shows, and the app
  // quits once that dialog has been dismissed.
  const [quickMode, setQuickMode] = useState(false);
  // A quick compression is reading its files or choosing its name: the progress dialog shows
  // already, so the job window is never empty and never closes between the steps.
  const [quickPreparing, setQuickPreparing] = useState(false);
  const quickSeen = useRef(false);
  // "Compress each": the items still waiting after the one being compressed.
  const [eachQueue, setEachQueue] = useState<string[]>([]);
  const [eachRunning, setEachRunning] = useState(false);
  // The archives already made, reported together at the end.
  const eachDone = useRef<CompletedArchive[]>([]);
  const [eachSummary, setEachSummary] = useState<{ items: CompletedArchive[]; notRun: number } | null>(null);
  const finishEach = (notRun: number) => {
    const items = eachDone.current;
    eachDone.current = [];
    setEachRunning(false);
    setEachQueue([]);
    // A single archive keeps the ordinary result dialog.
    if (items.length === 0 || (items.length === 1 && notRun === 0)) return;
    setCompletedArchive(null);
    setEachSummary({ items, notRun });
  };
  useEffect(() => {
    if (!eachRunning) return;
    if (compressionError) { setEachRunning(false); eachDone.current = []; return; }
    if (eachCancelled) { setEachCancelled(false); finishEach(eachQueue.length + 1); return; }
    if (!completedArchive) return;
    eachDone.current.push(completedArchive);
    if (eachQueue.length === 0) { finishEach(0); return; }
    const [next, ...rest] = eachQueue;
    setEachQueue(rest);
    setCompletedArchive(null);
    draft.reset();
    setOutputConfirmed(false);
    void addLaunchPaths([next]).then((added) => { if (added) setQuickCompress({ paths: [next], extension: "zip" }); });
  }, [eachRunning, eachQueue, completedArchive, compressionError, eachCancelled]);
  const quickDialogOpen = eachRunning || quickPreparing || extractionController.state !== null || compressionProgress !== null || completedArchive !== null || eachSummary !== null || compressionError !== null;
  // The job window starts hidden and appears with its first dialog already drawn.
  useEffect(() => {
    if (!quickMode || !quickDialogOpen) return;
    const timer = window.setTimeout(() => { void showJobWindow(); }, 100);
    return () => window.clearTimeout(timer);
  }, [quickMode, quickDialogOpen]);
  useEffect(() => {
    if (!quickMode) return;
    if (quickDialogOpen) { quickSeen.current = true; return; }
    if (!quickSeen.current) return;
    // Hide first so nothing of the window stays on screen while the app shuts down.
    void getCurrentWindow().hide().catch(() => undefined).finally(() => { void exitApp(); });
  }, [quickMode, quickDialogOpen]);
  // The "file already exists" question needs more room than the small job window has.
  // Every other dialog (progress, password, result) gets exactly the height its content needs;
  // the multi-archive list is wider.
  const progressDetailed = useProgressDetailed();
  const quickConflict = extractionController.state?.phase === "conflict";
  const quickSummary = eachSummary !== null || (extractionController.state?.phase === "done" && extractionController.state.kind === "batch");
  // Changes whenever a different dialog is drawn.
  const quickView = `${extractionController.state?.phase ?? ""} ${compressionProgress !== null || quickPreparing} ${compressionProgress?.phase ?? ""} ${Boolean(compressionProgress?.currentFile)} ${progressDetailed} ${extractionController.state?.phase === "running" ? `${extractionController.state.progress?.phase ?? ""} ${Boolean(extractionController.state.progress?.currentFile)}` : ""} ${completedArchive !== null} ${eachSummary !== null} ${compressionError !== null}`;
  // Centred when it first appears; afterwards it stays where the user moved it.
  const quickPlaced = useRef(false);
  useEffect(() => {
    if (!quickMode) return;
    const appWindow = getCurrentWindow();
    const resize = async () => {
      let sized = quickConflict;
      const width = quickConflict || quickSummary ? 520 : 460;
      if (quickConflict || quickSummary) await appWindow.setSize(new LogicalSize(width, 440));
      if (!quickConflict) {
        // Measure after the new width has been laid out: long paths wrap.
        await new Promise((resolve) => window.setTimeout(resolve, 50));
        const height = dialogContentHeight();
        if (height) await appWindow.setSize(new LogicalSize(width, Math.min(520, Math.max(140, height))));
        sized = Boolean(height);
      }
      if (!quickPlaced.current) {
        await appWindow.center();
        quickPlaced.current = sized;
      }
    };
    void resize().catch(() => undefined);
  }, [quickMode, quickConflict, quickSummary, quickView]);
  // Reading the chosen items can fail (no access, too many items): say so in the error dialog,
  // or the job window would stay empty with nothing to close it.
  const addLaunchPaths = async (paths: string[]) => {
    setQuickPreparing(true);
    try { await draft.add(paths); return true; }
    catch (reason) { setCompressionError(String(reason)); setQuickPreparing(false); return false; }
  };
  // Started from an Explorer/Finder menu: do what was asked with the given paths.
  // No cleanup flag: the request is handed out once, so dropping it when StrictMode re-runs the
  // effect (development) would lose it.
  useEffect(() => {
    void takeLaunchRequest().then(async (request) => {
      if (!request) { setLaunching(false); return; }
      const { action, paths } = request;
      if (action !== "open") setLaunching(false);
      // Never stay invisible: if no dialog has appeared after a while, show the window anyway.
      const showLater = () => window.setTimeout(() => { void showJobWindow(); }, 3000);
      // Opening a file shows the reading message and waits as long as it takes; no timer is needed.
      if (action !== "extract-dialog" && action !== "open") showLater();
      if (action === "extract-here" || action === "extract-folder" || action === "compress-zip" || action === "compress-7z" || action === "compress-each") setQuickMode(true);
      if (action === "compress-each") {
        // One archive per selected item: start with the first, the rest follow one by one.
        setEachQueue(paths.slice(1));
        setEachRunning(true);
        if (!await addLaunchPaths([paths[0]])) return;
        setQuickCompress({ paths: [paths[0]], extension: "zip" });
        return;
      }
      if (action === "open") {
        launchOpenRef.current = true;
        // The flag is cleared by the history effect once the archive shows (state is applied after this resolves).
        try { await openPathRef.current(paths[0]); } finally { setLaunching(false); }
        return;
      }
      if (action === "extract-dialog") {
        setQuickMode(true);
        // On Windows the folder dialog opened with the process, before this page; elsewhere it opens now.
        const windows = detectWorkbenchPlatform() === "windows";
        // The macOS folder dialog is a sheet of this window: in the small job window it would be cut off.
        const sheet = detectWorkbenchPlatform() === "mac";
        const jobWindow = getCurrentWindow();
        if (sheet) { await jobWindow.setSize(new LogicalSize(960, 620)); await jobWindow.center(); }
        const picked: Exclude<ExtractTarget, string> | null = await (windows ? waitExtractFolder() : pickExtractFolder(paths[0], paths.length))
          .catch((reason) => { console.warn("[silkZip.launch] 폴더 선택 실패:", reason); return null; });
        if (sheet && picked) { await jobWindow.setSize(new LogicalSize(460, 230)); await jobWindow.center(); }
        if (picked && windows) updateZipSettings({ extractNamedFolder: picked.named });
        if (!picked) { await exitApp(); return; }
        showLater();
        await extraction.current.startMany(paths, picked);
        return;
      }
      if (action === "extract-here" || action === "extract-folder") {
        await extraction.current.startMany(paths, action === "extract-here" ? "here" : "named");
        return;
      }
      if (action === "compress-zip" || action === "compress-7z" || action === "compress-dialog") {
        if (!await addLaunchPaths(paths)) return;
        if (action !== "compress-dialog") setQuickCompress({ paths, extension: action === "compress-7z" ? "7z" : "zip" });
      }
    }).catch((reason) => { console.warn("[silkZip.launch] 시작 요청 처리 실패:", reason); setLaunching(false); void showJobWindow(); })
      .finally(() => { if (detectWorkbenchPlatform() === "mac") void watchOpenedFiles(); });
  }, []);
  // macOS hands a double-clicked file to the app that is already running. An unused window shows it;
  // otherwise it gets a window of its own, as on Windows.
  const watchOpenedFiles = async () => {
    const openFiles = async () => {
      for (const path of await takeOpenedFiles()) {
        const draft = createDraft.current;
        if (draft.archive?.path === path) continue;
        const unused = !busy.current && !creating.current && draft.archive === null && draft.files.length === 0;
        if (unused) await openPathRef.current(path);
        else await openNewWindow(false, path);
      }
    };
    const run = () => void openFiles().catch((reason) => setError(String(reason)));
    await listen("silk-zip-opened-files", run);
    run();
  };
  const cancelCompression = async () => {
    const operationId = activeCreateId.current;
    if (!operationId || cancelRequested) return;
    setCancelRequested(true);
    try {
      const accepted = await cancelArchive(operationId);
      if (!accepted) setCancelRequested(false);
    }
    catch (reason) { setPreparationMessage(tr("취소 요청을 전달하지 못했습니다: {0}", trError(String(reason)))); setCancelRequested(false); }
  };
  const openCompletedArchive = async () => {
    if (!completedArchive) return;
    // The small job window cannot show an archive: another window opens it and this one closes.
    if (quickMode) {
      try { await openNewWindow(false, completedArchive.path); }
      catch (reason) { setCompressionError(String(reason)); }
      setCompletedArchive(null);
      return;
    }
    try {
      const listing = await openListing(completedArchive.path);
      if (listing) setArchive(listing);
      setCompletedArchive(null);
    } catch (reason) {
      setCompletedArchive(null);
      setError(String(reason));
    }
  };
  const openCompletedFolder = async () => {
    if (!completedArchive) return;
    try { await openOutputFolder(completedArchive.path); }
    catch (reason) { setCompletedArchive(null); setError(String(reason)); }
  };
  const methods = format === "tar"
    ? [{ value: "store", label: tr("압축 안 함") }]
    : [
        { value: "fast", label: tr("빠름") },
        { value: "normal", label: tr("보통") },
        { value: "maximum", label: tr("최대") },
      ];
  // Every file has been read; the last ones are still being compressed and the archive written.
  const compressionFinishing = compressionProgress?.phase === "writing" && compressionProgress.totalEntries > 0
    && compressionProgress.completedEntries >= compressionProgress.totalEntries;
  const progressPercent = compressionProgress
    ? compressionProgress.phase === "preparing"
      ? 0
      : compressionProgress.phase === "finalizing"
      ? 100
      : Math.min(99, Math.floor(compressionShare(compressionProgress, draft.entries.filter((entry) => entry.directory).length) * 100))
    : 0;
  // The percent also shows in the window title and on the taskbar button, for a minimized window.
  const windowTitle = useRef<string | null>(null);
  const titlePercent = compressionProgress && compressionProgress.phase !== "preparing" ? progressPercent : null;
  useEffect(() => {
    const appWindow = getCurrentWindow();
    const show = async () => {
      if (titlePercent === null) {
        if (windowTitle.current === null) return;
        await appWindow.setTitle(windowTitle.current);
        await appWindow.setProgressBar({ status: ProgressBarStatus.None });
        return;
      }
      windowTitle.current ??= await appWindow.title();
      await appWindow.setTitle(`${tr("{0}% 압축 중", titlePercent)} - ${windowTitle.current}`);
      await appWindow.setProgressBar({ status: ProgressBarStatus.Normal, progress: titlePercent });
    };
    void show().catch(() => undefined);
  }, [titlePercent]);

  const settingsPanel = (
    <div className="zip-create-form zip-draft-settings">
      <button type="button" className="zip-draft-settings__summary" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((open) => !open)}>
        <span className="codicon codicon-chevron-down zip-draft-settings__chevron" data-open={settingsOpen} aria-hidden="true" />
        <strong>{tr("압축 설정")}</strong>
        <span className="zip-draft-settings__status">{trError(preparationMessage) || tr("{0}개 항목{1}", files.length, files.length ? ` · ${outputPath || tr("저장 파일명을 입력하세요")}` : "")}</span>
      </button>
      {settingsOpen ? <div className="zip-create-settings">
              <section className="zip-setting-group"><h2>{tr("압축 파일 설정")}</h2>
                <label className="zip-field"><span>{tr("압축 형식")}</span><select value={format} onChange={(event) => { const next = event.target.value; setFormat(next); if (next !== "zip" && next !== "7z") setSplitSize("none"); if (next !== "zip" && next !== "7z") { setPassword(""); setConfirmPassword(""); } setOutputPath((current) => current.replace(/\.[^.\\/]+$/, `.${next}`)); setCompressionMethod("normal"); setOutputConfirmed(false); setPreparationMessage(""); }}><option value="zip">ZIP</option><option value="tar">TAR</option><option value="gz">GZ</option><option value="tgz">TGZ</option><option value="xz">XZ</option><option value="7z">7z</option></select></label>
                <label className="zip-field"><span>{tr("파일 이름")}</span><div className="zip-output-control"><input value={outputPath} onChange={(event) => { setOutputPath(event.target.value); setOutputConfirmed(false); setPreparationMessage(""); }} aria-label={tr("저장 파일 이름 및 경로")} /><button type="button" className="zip-button" onClick={() => { void chooseOutputPath(); }} disabled={compressionProgress !== null}>{tr("찾아보기…")}</button></div></label>
                <div className="zip-field"><span>{tr("분할 압축")}</span><div className="zip-split-control"><select value={splitSize} disabled={format !== "zip" && format !== "7z"} onChange={(event) => setSplitSize(event.target.value)}><option value="none">{tr("분할하지 않음")}</option><option value="100">100 MB</option><option value="700">700 MB</option><option value="4096">4 GB</option><option value="custom">{tr("사용자 지정")}</option></select>{splitSize === "custom" ? <div className="zip-custom-size"><input type="number" min="1" value={customSplitSize} onChange={(event) => setCustomSplitSize(event.target.value)} aria-label={tr("분할 크기")} /><span>MB</span></div> : null}</div></div>
                <label className="zip-field"><span>{tr("압축 방법")}</span><select value={compressionMethod} disabled={methods.length === 1} onChange={(event) => setCompressionMethod(event.target.value)}>{methods.map((method) => <option value={method.value} key={method.value}>{method.label}</option>)}</select></label>
              </section>
              <section className="zip-setting-group"><h2>{tr("암호 설정")}</h2>
                <label className="zip-field"><span>{tr("암호")}</span><input type={showPassword ? "text" : "password"} disabled={format !== "zip" && format !== "7z"} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={tr("암호 입력")} /></label>
                <label className="zip-field"><span>{tr("암호 확인")}</span><input type={showPassword ? "text" : "password"} disabled={format !== "zip" && format !== "7z"} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} placeholder={tr("암호 다시 입력")} /></label>
                <label className="zip-show-password"><input type="checkbox" checked={showPassword} onChange={(event) => setShowPassword(event.target.checked)} />{tr("암호 표시")}</label>
                {password && confirmPassword && password !== confirmPassword ? <p className="zip-password-error" role="alert">{tr("암호가 일치하지 않습니다.")}</p> : <p className="zip-setting-hint">{format === "zip" ? tr("ZIP은 호환성을 위해 ZipCrypto를 사용합니다. 민감한 자료에는 사용하지 마세요.") : format === "7z" ? tr("7z는 AES-256으로 암호화하며 파일 이름도 숨깁니다.") : tr("이 형식은 암호와 분할 압축을 지원하지 않습니다.")}</p>}
              </section>
            </div> : null}
    </div>
  );
  return (
    <main className={quickMode ? (detectWorkbenchPlatform() === "mac" ? "zip-app zip-app--quick zip-app--mac" : "zip-app zip-app--quick") : "zip-app"}>
      {detectWorkbenchPlatform() === "windows" || detectWorkbenchPlatform() === "mac" ? <TitleBar /> : <div className="zip-menubar"><Menubar /></div>}
      {SHOW_COMMAND_BAR ? (
        <CommandBar
          archivePath={archive?.path ?? null}
          onOpen={() => { void CommandsRegistry.getCommand("silkZip.file.openArchive")?.handler(); }}
          onNew={() => { void CommandsRegistry.getCommand("silkZip.file.newArchive")?.handler(); }}
          onExtract={(target) => { if (archive) void extractionController.start(archive.path, target); }}
        />
      ) : null}
      <div className="zip-workbench">
        <div className="zip-activity-bar">
          <ActivityBar views={activityViews} />
        </div>
        <div className="zip-workbench__main">
          {page === "settings" ? <ZipSettingsPage /> : page === "keybindings" ? <ZipKeybindingsPage /> : <>
          {elevated && !archive ? <div className="zip-message" role="note">{tr("관리자 권한으로 실행 중이라 일반 탐색기에서 이 창으로 파일을 끌어놓을 수 없습니다(끌 때 금지 표시가 나옵니다). 탐색기도 관리자 권한으로 실행하거나 '추가' 버튼을 사용하세요.")}</div> : null}
          {loading && !(shownArchive && !archive) ? <div className="zip-message" role="status">{tr("압축 파일을 읽고 있습니다…")}</div> : null}
          {error ? <div className="zip-message zip-message--error" role="alert">{trError(error)}</div> : null}
          {launching && !shownArchive ? null : shownArchive ? <ArchiveExplorer archive={pending.view ?? shownArchive} loadingMessage={archive ? undefined : tr("압축 파일을 읽고 있습니다…")} startFolder={startFolder} onFolderChange={rememberFolder} folderRef={folderRef} selectedPathsRef={selectedPathsRef} editor={{ canEdit: pending.editable, addFiles: () => { void addFiles(); }, addFolder: () => { void addFolder(); }, newFolder: (folder) => setFolderPrompt({ folder, siblings: siblingNames(pending.view ?? shownArchive, `${folder ? `${folder}/` : ""}x`) }), remove: (paths) => pending.remove(paths), pendingCount: pending.count, apply: applyPending, discard: pending.discard }} onExtract={(target, entries) => { void extractionController.start(shownArchive.path, target, entries); }} onTest={() => { void extractionController.startTest(shownArchive.path); }} onRename={(entry) => setRenameTarget({ entry, siblings: siblingNames(shownArchive, entry.path), inArchive: true })} selectionRef={archiveSelection} /> : <ArchiveExplorer archive={draft.view} dragging={dragActive} folderRef={folderRef} selectedPathsRef={selectedPathsRef} editor={{ canEdit: true, addFiles: () => { void addFiles(); }, addFolder: () => { void addFolder(); }, newFolder: (folder) => setFolderPrompt({ folder, siblings: siblingNames(draft.view, `${folder ? `${folder}/` : ""}x`) }), remove: (paths) => draft.pending.remove(paths), pendingCount: 0, apply: () => {}, discard: () => {} }} onExtract={() => {}} onTest={() => {}} onRename={() => {}} selectionRef={archiveSelection} draft={{ title: tr("새 압축"), subtitle: tr("파일이나 폴더를 추가하고 압축 설정을 지정하세요."), emptyMessage: <><strong>{tr("파일이나 폴더를 여기로 끌어오세요")}</strong>{tr("또는 추가를 눌러 선택")}</>, action: { label: compressionProgress ? tr("압축 중…") : tr("압축 시작"), disabled: files.length === 0 || draft.scanning || compressionProgress !== null, onClick: () => { void prepareCompression(); } }, settings: settingsPanel }} />}
          </>}
        </div>
      </div>
      <div className="zip-status"><span>{archive?.engine ?? tr("압축 파일을 열려면 파일 메뉴 또는 Ctrl+O를 사용하세요.")}</span><span>{elevated ? <b className="zip-status__admin">{tr("관리자 권한")}</b> : null}Silk Studio</span></div>
      {compressionProgress || (quickMode && quickPreparing) ? (
        <div className="workbench-confirm-dialog__backdrop" role="presentation">
          <div className="workbench-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="zip-progress-title">
            <header className="workbench-confirm-dialog__header" data-tauri-drag-region>
              <h2 id="zip-progress-title">{tr("압축 중")}</h2>
            </header>
            <div className="workbench-confirm-dialog__body zip-extract-body">
              {cancelRequested ? <p>{tr("취소 요청을 처리하고 있습니다…")}</p>
                : !compressionProgress || compressionProgress.phase === "preparing" ? <p>{tr("압축할 파일을 확인하고 있습니다.")}</p>
                : compressionFinishing ? <p>{tr("압축 파일을 마무리하고 있습니다.")}</p>
                : <JobTarget message="{0} 파일로 압축하고 있습니다." path={outputPath} />}
              <div className="zip-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}><div style={{ width: `${progressPercent}%` }} /></div>
              {compressionProgress && compressionProgress.phase !== "preparing"
                ? <JobProgress progress={compressionProgress} folders={draft.entries.filter((entry) => entry.directory).length} percent={progressPercent} formatSize={formatFileSize} />
                : <span className="zip-progress-detail">{compressionProgress
                  ? `${compressionProgress.completedEntries.toLocaleString()} / ${compressionProgress.totalEntries.toLocaleString()}${tr("개 항목 확인")}`
                  : `${draft.scanned.toLocaleString()}${tr("개 항목 확인")}`}</span>}
            </div>
            <footer className="workbench-confirm-dialog__footer">
              {/* Reading the files cannot be stopped half-way; the one-shot job just ends. */}
              <button type="button" className="workbench-confirm-dialog__button" onClick={() => { if (compressionProgress) void cancelCompression(); else void exitApp(); }} disabled={cancelRequested}>{cancelRequested ? tr("취소 중…") : tr("취소")}</button>
            </footer>
          </div>
        </div>
      ) : null}
      {compressionError ? <div className="zip-operation-backdrop"><section className="zip-operation-dialog zip-error-dialog" role="alertdialog" aria-modal="true" aria-labelledby="zip-error-title" aria-describedby="zip-error-message"><h2 id="zip-error-title" data-tauri-drag-region>{tr("압축 오류")}</h2><p id="zip-error-message">{trError(compressionError)}</p><footer><button className="zip-button primary" autoFocus onClick={() => setCompressionError(null)}>{tr("확인")}</button></footer></section></div> : null}
      {completedArchive ? (
        <div className="workbench-confirm-dialog__backdrop" role="presentation">
          <div className="workbench-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="zip-complete-title">
            <header className="workbench-confirm-dialog__header" data-tauri-drag-region>
              <h2 id="zip-complete-title">{tr("압축 완료")}</h2>
              <button type="button" className="workbench-confirm-dialog__close" aria-label={tr("닫기")} onClick={() => setCompletedArchive(null)}><Codicon name="close" /></button>
            </header>
            <div className="workbench-confirm-dialog__body zip-extract-body">
              <p>{[
                `${completedArchive.entries.toLocaleString()}${tr("개 항목을 압축했습니다.")}`,
                tr("원본 {0} → 압축 파일 {1}", formatFileSize(completedArchive.inputBytes), formatFileSize(completedArchive.size)),
                `${tr("소요 시간")}: ${formatDuration(completedArchive.elapsedMs)}${averageSpeed(completedArchive.inputBytes, completedArchive.elapsedMs, formatFileSize)}`,
                completedArchive.path,
              ].join("\n")}</p>
              <CompressionIssues issues={completedArchive.issues} />
            </div>
            <footer className="workbench-confirm-dialog__footer">
              <button type="button" className="workbench-confirm-dialog__button" onClick={() => { void openCompletedFolder(); }}>{tr("폴더 열기")}</button>
              <button type="button" className="workbench-confirm-dialog__button" onClick={() => { void openCompletedArchive(); }}>{tr("압축 파일 열기")}</button>
              <button type="button" className="workbench-confirm-dialog__button workbench-confirm-dialog__button--primary" autoFocus onClick={() => setCompletedArchive(null)}>{tr("확인")}</button>
            </footer>
          </div>
        </div>
      ) : null}
      {eachSummary ? <CompressEachSummary items={eachSummary.items} notRun={eachSummary.notRun} onClose={() => setEachSummary(null)} onOpenFolder={() => {
        void openOutputFolder(eachSummary.items[0].path).catch((reason) => { setEachSummary(null); setError(String(reason)); });
      }} /> : null}
      {renameTarget ? <RenameDialog request={{ name: renameTarget.entry.name, directory: renameTarget.entry.directory }} siblings={renameTarget.siblings} onCancel={() => setRenameTarget(null)} onSubmit={(name) => {
        const target = renameTarget;
        setRenameTarget(null);
        activeRef.current.rename(target.entry.path, name);
      }} /> : null}
      {folderPrompt ? <RenameDialog title={tr("새 폴더")} suggested request={{ name: tr("새 폴더"), directory: true }} siblings={folderPrompt.siblings} onCancel={() => setFolderPrompt(null)} onSubmit={(name) => {
        const target = folderPrompt;
        setFolderPrompt(null);
        const message = activeRef.current.newFolder(target.folder, name);
        if (message) setError(message);
      }} /> : null}
      <CommandPalette />
      <ConfirmDialog />
      <AboutDialog appName="Silk Zip" appVersion={packageInfo.version} fetchRuntimeInfo={false} showDatabaseRuntimeInfo={false} showLogFolderAction={false} showAiCallLogAction={false} extraAction={{ label: tr("오픈 소스 라이선스"), onClick: () => setLicensesOpen(true) }} />
      {licensesOpen ? <LicensesDialog onClose={closeLicenses} /> : null}
      <ExtractDialog controller={extractionController} />
      <PasswordDialog />
      <AppToast />
    </main>
  );
}

export default App;
