// Finder's right-click menu for Silk Zip: a "Silk Zip" submenu whose entries start the app as
// `silk-zip --action=<action> <paths>` (see `src-tauri/src/launch.rs`), the same command line the
// Windows Explorer menu uses. Entries follow `crates/silk-zip-menu`.
import Cocoa
import FinderSync
import os

private let logger = Logger(subsystem: "com.oopsha.silk-zip.finder", category: "menu")

private let archiveExtensions: Set<String> = [
    "zip", "zipx", "tar", "tgz", "taz", "gz", "gzip", "bz2", "xz", "txz", "lz", "lzma", "lzh", "lha", "iso", "7z",
    "zpaq", "rar", "rar5",
]

private let korean = Locale.preferredLanguages.first?.hasPrefix("ko") ?? false

private func text(_ ko: String, _ en: String) -> String { korean ? ko : en }

/// Finder shows the menu through a proxy that keeps `tag` but drops `representedObject`, so an
/// entry's action is looked up by its tag.
private let actions = ["open", "extract-here", "extract-folder", "extract-dialog", "compress-zip", "compress-7z", "compress-each", "compress-dialog"]

class FinderSync: FIFinderSync {
    override init() {
        super.init()
        FIFinderSyncController.default().directoryURLs = [URL(fileURLWithPath: "/")]
    }

    /// The app that holds this extension: `Silk Zip.app/Contents/PlugIns/SilkZipFinder.appex`.
    private var appURL: URL {
        Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    private func isArchive(_ url: URL) -> Bool {
        let directory = (try? url.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory ?? false
        return !directory && archiveExtensions.contains(url.pathExtension.lowercased())
    }

    override func menu(for menuKind: FIMenuKind) -> NSMenu? {
        guard menuKind == .contextualMenuForItems,
              let items = FIFinderSyncController.default().selectedItemURLs(), !items.isEmpty else { return nil }
        let single = items.count == 1
        var entries: [(String, String)] = []  // (label, action)
        if items.allSatisfy(isArchive) {
            if single { entries.append((text("실크집으로 열기", "Open with Silk Zip"), "open")) }
            entries.append((text("여기에 풀기", "Extract Here"), "extract-here"))
            entries.append((single ? text("파일명 폴더에 풀기", "Extract to Archive-Named Folder")
                                   : text("각각 파일명 폴더에 풀기", "Extract Each to Its Own Folder"), "extract-folder"))
            entries.append((text("실크집으로 압축 풀기…", "Extract with Silk Zip…"), "extract-dialog"))
        }
        if !(single && items.allSatisfy(isArchive)) {
            entries.append((text("ZIP으로 압축하기", "Compress to ZIP"), "compress-zip"))
            entries.append((text("7z로 압축하기", "Compress to 7z"), "compress-7z"))
            if !single { entries.append((text("각각 ZIP으로 압축하기", "Compress Each to ZIP"), "compress-each")) }
            entries.append((text("실크집으로 압축하기…", "Compress with Silk Zip…"), "compress-dialog"))
        }

        let submenu = NSMenu(title: "Silk Zip")
        for (label, action) in entries {
            let item = NSMenuItem(title: label, action: #selector(run(_:)), keyEquivalent: "")
            item.target = self
            item.tag = actions.firstIndex(of: action) ?? -1
            submenu.addItem(item)
        }
        let parent = NSMenuItem(title: "Silk Zip", action: nil, keyEquivalent: "")
        let icon = NSWorkspace.shared.icon(forFile: appURL.path)
        icon.size = NSSize(width: 16, height: 16)
        parent.image = icon
        parent.submenu = submenu
        let menu = NSMenu(title: "")
        menu.addItem(parent)
        return menu
    }

    @objc func run(_ sender: NSMenuItem) {
        guard actions.indices.contains(sender.tag),
              let items = FIFinderSyncController.default().selectedItemURLs(), !items.isEmpty else { return }
        let action = actions[sender.tag]
        // Passing arguments to the app is not allowed from the sandbox, so leave the command line in a
        // file the app reads when it starts (`finderRequest` in `src-tauri/src/launch.rs`).
        guard let home = getpwuid(getuid()).map({ String(cString: $0.pointee.pw_dir) }) else { return }
        let directory = URL(fileURLWithPath: home).appendingPathComponent("Library/Application Support/com.oopsha.silk-zip/requests")
        let lines = ["--action=\(action)", "--batch"] + items.map { $0.path }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try lines.joined(separator: "\n").write(to: directory.appendingPathComponent("\(UUID().uuidString).request"), atomically: true, encoding: .utf8)
        } catch {
            logger.error("could not write the request: \(String(describing: error), privacy: .public)")
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        // One process per request, as on Windows: the app has no single-instance handling.
        configuration.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: appURL, configuration: configuration) { _, error in
            if let error = error { logger.error("could not start the app: \(String(describing: error), privacy: .public)") }
        }
    }
}
