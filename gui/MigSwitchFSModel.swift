import AppKit
import Foundation
import Combine

@MainActor final class MigSwitchFSModel: ObservableObject, SaveKitToolsModel {
    enum Phase: Equatable { case idle, opening, ready, stopping, complete, failed }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var status = ""
    @Published private(set) var log = ""
    @Published private(set) var errorMessage: String?
    @Published private(set) var progress: Double?
    @Published private(set) var diagnosticLogURL: URL?
    @Published private(set) var runDirectory: URL?

    @Published private(set) var savekitBusy = false
    @Published private(set) var savekitMessage = "Open the held session, then list titles or back up and write a save."
    @Published private(set) var savekitAccounts: [String] = []
    @Published private(set) var savekitTitles: [String] = []
    @Published private(set) var savekitTitleNames: [String: String] = [:]
    @Published private(set) var savekitEntries: [SaveKitListedEntry] = []
    @Published private(set) var savekitArchives: [SaveKitArchiveEntry] = []
    @Published private(set) var savekitBundled: [SaveKitBundledEntry] = []
    @Published private(set) var savekitArchiveTotal = 0
    @Published private(set) var savekitInventoryFolder: URL?
    @Published private(set) var savekitListingTruncated = false
    @Published private(set) var savekitBackupFolder: URL?
    @Published private(set) var savekitReturnBlocked = false

    var isRunning: Bool { process != nil }
    var isSessionReady: Bool { ready && isRunning && !stopRequested && runDirectory != nil }
    var canUseSaveKitTools: Bool { isSessionReady && !savekitBusy && !savekitReturnBlocked }
    var canOpenAnotherSave: Bool { canUseSaveKitTools }
    var savekitChoiceStarted: Bool { false }
    var savekitSaveOperationUsed: Bool { false }
    var savekitChoiceFinished: Bool { false }
    var canFinishSaveKit: Bool { false }

    private var process: Process?
    private var attempt = UUID()
    private var stopRequested = false
    private var ready = false
    private var runtimeRoot: URL?
    private var savekitProcess: Process?
    private var savekitAttempt = UUID()

    private struct SaveKitEvent: Decodable {
        let type: String
        let message: String?
        let users: [String]?
        let titles: [String]?
        let names: [String: String]?
        let inventory: [SaveKitArchiveEntry]?
        let bundled: [SaveKitBundledEntry]?
        let inventoryTotal: Int?
        let truncated: Bool?
        let entries: [SaveKitListedEntry]?
        let backupPath: String?
        let reportPath: String?
        let safeToContinue: Bool?
    }

    func start(consoleAddress: String, runtimeRoot: URL?) {
        guard !isRunning else { return }
        guard CivSwitchModel.validIPv4(consoleAddress) else {
            fail("Enter a valid Switch IPv4 address")
            return
        }
        guard let runtimeRoot else {
            fail("Wait for the bundled runtime to finish preparing")
            return
        }
        let node = runtimeRoot.appendingPathComponent("node")
        let script = runtimeRoot.appendingPathComponent("integrations/cv7sw2-migswitch/launch.cjs")
        guard FileManager.default.isExecutableFile(atPath: node.path),
              FileManager.default.fileExists(atPath: script.path) else {
            fail("The cv7sw2-migswitch engine is missing from this app")
            return
        }
        diagnosticLogURL = Self.makeDiagnosticLog()
        guard diagnosticLogURL != nil else {
            fail("Could not create a private cv7sw2-migswitch session log")
            return
        }

        let task = Process()
        let output = Pipe()
        task.executableURL = node
        task.arguments = [script.path, "open", consoleAddress, runtimeRoot.path]
        task.currentDirectoryURL = runtimeRoot
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = output
        task.standardError = output

        log = ""
        ready = false
        phase = .opening
        status = "Opening the fsp-srv filesystem session"
        errorMessage = nil
        progress = nil
        stopRequested = false
        self.runtimeRoot = runtimeRoot
        runDirectory = nil
        resetSaveKit()
        attempt = UUID()
        let current = attempt
        process = task
        do { try task.run() }
        catch {
            process = nil
            fail("Could not start cv7sw2-migswitch: \(error.localizedDescription)")
            return
        }

        Task.detached(priority: .userInitiated) { [weak self] in
            var pending = ""
            while true {
                let bytes = output.fileHandleForReading.availableData
                if bytes.isEmpty { break }
                pending += String(decoding: bytes, as: UTF8.self)
                while let end = pending.firstIndex(of: "\n") {
                    let line = String(pending[..<end])
                    pending = String(pending[pending.index(after: end)...])
                    await self?.receive(line, attempt: current)
                }
                if pending.utf8.count > 32768 { pending = String(pending.suffix(4096)) }
            }
            if !pending.isEmpty { await self?.receive(pending, attempt: current) }
            task.waitUntilExit()
            await self?.finished(code: task.terminationStatus, attempt: current)
        }
    }

    func stop() {
        guard let process, !stopRequested else { return }
        stopRequested = true
        phase = .stopping
        status = "Closing the fsp-srv session and restoring the console"
        savekitProcess?.terminate()
        process.terminate()
    }

    func dismiss() {
        guard !isRunning, phase != .idle else { return }
        phase = .idle
        ready = false
    }

    func finishSaveKit() {}

    func revealSaveKitBackup() {
        if let savekitBackupFolder { NSWorkspace.shared.open(savekitBackupFolder) }
    }

    func revealSaveKitInventory() {
        if let savekitInventoryFolder { NSWorkspace.shared.open(savekitInventoryFolder) }
    }

    private func resetSaveKit() {
        savekitBusy = false
        savekitAccounts = []; savekitTitles = []; savekitTitleNames = [:]
        savekitEntries = []; savekitArchives = []; savekitArchiveTotal = 0
        savekitInventoryFolder = nil; savekitListingTruncated = false
        savekitBackupFolder = nil; savekitReturnBlocked = false
        savekitMessage = "Open the held session, then list titles or back up and write a save."
    }

    func runSaveKitTool(_ request: [String: Any]) {
        guard canUseSaveKitTools, let runtimeRoot, let runDirectory,
              let action = request["action"] as? String,
              let data = try? JSONSerialization.data(withJSONObject: request), data.count <= 8192 else { return }
        let node = runtimeRoot.appendingPathComponent("node")
        let script = runtimeRoot.appendingPathComponent("scripts/gui-savekit-tools.cjs")
        guard FileManager.default.isExecutableFile(atPath: node.path),
              FileManager.default.fileExists(atPath: script.path) else {
            savekitMessage = "SaveKit tools are missing from this app"
            return
        }
        let task = Process()
        let input = Pipe()
        let output = Pipe()
        task.executableURL = node
        task.arguments = [script.path, runDirectory.path]
        task.currentDirectoryURL = runtimeRoot
        task.standardInput = input
        task.standardOutput = output
        task.standardError = output
        savekitBusy = true
        savekitMessage = "Starting \(action)"
        if action == "inspect" { savekitEntries = []; savekitListingTruncated = false }
        let current = UUID()
        savekitAttempt = current
        savekitProcess = task
        do { try task.run() }
        catch {
            savekitProcess = nil; savekitBusy = false
            savekitMessage = "Could not start SaveKit: \(error.localizedDescription)"
            return
        }
        try? input.fileHandleForWriting.write(contentsOf: data)
        try? input.fileHandleForWriting.close()
        Task.detached(priority: .userInitiated) { [weak self] in
            var pending = ""
            while true {
                let bytes = output.fileHandleForReading.availableData
                if bytes.isEmpty { break }
                pending += String(decoding: bytes, as: UTF8.self)
                while let end = pending.firstIndex(of: "\n") {
                    let line = String(pending[..<end])
                    pending = String(pending[pending.index(after: end)...])
                    await self?.receiveSaveKit(line, attempt: current)
                }
                if pending.utf8.count > 65536 { pending = String(pending.suffix(8192)) }
            }
            if !pending.isEmpty { await self?.receiveSaveKit(pending, attempt: current) }
            task.waitUntilExit()
            await self?.savekitFinished(attempt: current)
        }
    }

    private func receiveSaveKit(_ line: String, attempt current: UUID) {
        guard current == savekitAttempt else { return }
        writeDiagnostic(line)
        let prefix = "MAC2JB_SAVEKIT "
        guard line.hasPrefix(prefix), line.utf8.count <= 1_000_000,
              let bytes = line.dropFirst(prefix.count).data(using: .utf8),
              let event = try? JSONDecoder().decode(SaveKitEvent.self, from: bytes) else { return }
        if let message = event.message { savekitMessage = message }
        switch event.type {
        case "accounts":
            if let users = event.users { savekitAccounts = users }
        case "titles":
            if let titles = event.titles { savekitTitles = titles }
            if let names = event.names { savekitTitleNames = names }
        case "inventory":
            if let inventory = event.inventory { savekitArchives = inventory }
            if let total = event.inventoryTotal { savekitArchiveTotal = total }
            if let report = event.reportPath {
                savekitInventoryFolder = URL(fileURLWithPath: report).deletingLastPathComponent()
            }
        case "bundled":
            if let bundled = event.bundled { savekitBundled = bundled }
        case "listing":
            savekitEntries = event.entries ?? []
            savekitListingTruncated = event.truncated == true
        case "backup":
            if let backup = event.backupPath { savekitBackupFolder = URL(fileURLWithPath: backup) }
        case "complete":
            if let backup = event.backupPath, backup.contains("/savekit-exports/") {
                savekitBackupFolder = URL(fileURLWithPath: backup)
            }
        case "failed":
            savekitReturnBlocked = event.safeToContinue != true
            if let backup = event.backupPath, backup.contains("/savekit-exports/") {
                savekitBackupFolder = URL(fileURLWithPath: backup)
            }
        default: break
        }
    }

    private func savekitFinished(attempt current: UUID) {
        guard current == savekitAttempt else { return }
        savekitProcess = nil
        savekitBusy = false
    }

    private func receive(_ line: String, attempt current: UUID) {
        guard current == attempt else { return }
        writeDiagnostic(line)
        let prefix = "MAC2JB_CIV_MIGSWITCH "
        guard line.hasPrefix(prefix), line.utf8.count <= 8192,
              let bytes = line.dropFirst(prefix.count).data(using: .utf8),
              let event = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let type = event["type"] as? String else {
            append(line)
            return
        }
        let message = event["message"] as? String
        if let message, type != "log", type != "run", !stopRequested { status = message }
        if let message { append(message) }
        if let current = event["current"] as? Double, let total = event["total"] as? Double, total > 0 {
            progress = min(1, current / total)
        }
        switch type {
        case "run":
            if let directory = event["runDirectory"] as? String { runDirectory = URL(fileURLWithPath: directory) }
        case "ready":
            ready = true
            progress = 1
        case "complete":
            ready = true
        case "failed":
            errorMessage = message ?? "cv7sw2-migswitch did not open the session"
        default: break
        }
    }

    private func finished(code: Int32, attempt current: UUID) {
        guard current == attempt else { return }
        process = nil
        progress = nil
        runDirectory = nil
        savekitProcess?.terminate()
        if stopRequested {
            phase = .complete
            status = "fsp-srv session closed. Restart the console when finished."
        } else if code == 0 && ready && errorMessage == nil {
            phase = .complete
            status = "fsp-srv session finished. Restart the console when finished."
        } else {
            fail(errorMessage ?? "cv7sw2-migswitch stopped before the session was ready. See session details.")
        }
    }

    private func fail(_ message: String) {
        errorMessage = message
        status = message
        phase = .failed
        append(message)
        writeDiagnostic(message)
    }

    private func append(_ line: String) {
        log = String((log + line + "\n").suffix(50000))
    }

    private func writeDiagnostic(_ line: String) {
        guard let diagnosticLogURL,
              let handle = try? FileHandle(forWritingTo: diagnosticLogURL) else { return }
        defer { try? handle.close() }
        do {
            try handle.seekToEnd()
            try handle.write(contentsOf: Data((line + "\n").utf8))
        } catch { }
    }

    private static func makeDiagnosticLog() -> URL? {
        guard let support = FileManager.default.urls(for: .applicationSupportDirectory,
                                                     in: .userDomainMask).first else { return nil }
        let directory = support.appendingPathComponent("mac2jb/Sessions/\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            let file = directory.appendingPathComponent("cv7sw2-migswitch.log")
            guard FileManager.default.createFile(atPath: file.path, contents: nil,
                                                 attributes: [.posixPermissions: 0o600]) else { return nil }
            return file
        } catch { return nil }
    }
}
