import Foundation
import Combine

enum CivSwitchHost: String, CaseIterable, Identifiable {
    case s8n, nerisma, migswitch

    static let defaultsKey = "civSwitchHost"

    var id: String { rawValue }
    var label: String {
        switch self {
        case .s8n: return "s8n"
        case .nerisma: return "Nerisma"
        case .migswitch: return "MIG Switch"
        }
    }
}

@MainActor final class NerismaCivSwitchModel: ObservableObject {
    enum Phase: Equatable { case idle, escalating, escalated, installing, stopping, complete, failed }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var status = ""
    @Published private(set) var log = ""
    @Published private(set) var errorMessage: String?
    @Published private(set) var progress: Double?
    @Published private(set) var escalated = false
    @Published private(set) var diagnosticLogURL: URL?

    var isRunning: Bool { process != nil }
    var canInstallKaiHEN: Bool { escalated && !isRunning && phase != .complete }

    private var process: Process?
    private var attempt = UUID()
    private var stopRequested = false
    private var completed = false
    private var consoleAddress: String?
    private var runtimeRoot: URL?

    func start(consoleAddress: String, runtimeRoot: URL?) {
        guard !isRunning else { return }
        escalated = false
        diagnosticLogURL = nil
        log = ""
        launch(command: "escalate", consoleAddress: consoleAddress, runtimeRoot: runtimeRoot)
    }

    func installKaiHEN() {
        guard canInstallKaiHEN, let consoleAddress else { return }
        launch(command: "kaihen", consoleAddress: consoleAddress, runtimeRoot: runtimeRoot)
    }

    func stop() {
        guard let process, !stopRequested else { return }
        stopRequested = true
        phase = .stopping
        status = "Disconnecting from the CivSwitch loader"
        process.terminate()
    }

    func dismiss() {
        guard !isRunning, phase != .idle else { return }
        phase = .idle
        escalated = false
    }

    private func launch(command: String, consoleAddress: String, runtimeRoot: URL?) {
        guard CivSwitchModel.validIPv4(consoleAddress) else {
            fail("Enter a valid Switch IPv4 address")
            return
        }
        guard let runtimeRoot else {
            fail("The mac2jb runtime is unavailable")
            return
        }
        let node = runtimeRoot.appendingPathComponent("node")
        let script = runtimeRoot.appendingPathComponent("integrations/civswitchfs-nerisma/launch.cjs")
        guard FileManager.default.isExecutableFile(atPath: node.path),
              FileManager.default.fileExists(atPath: script.path) else {
            fail("The CivSwitchFS launcher is missing from this app")
            return
        }
        if diagnosticLogURL == nil { diagnosticLogURL = Self.makeDiagnosticLog() }
        guard diagnosticLogURL != nil else {
            fail("Could not create a private CivSwitchFS session log")
            return
        }

        let task = Process()
        let output = Pipe()
        task.executableURL = node
        task.arguments = [script.path, command, consoleAddress, runtimeRoot.path]
        task.currentDirectoryURL = runtimeRoot
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = output
        task.standardError = output

        self.consoleAddress = consoleAddress
        self.runtimeRoot = runtimeRoot
        let installing = command == "kaihen"
        phase = installing ? .installing : .escalating
        status = installing ? "Preparing kaiHEN" : "Running CivSwitchFS"
        errorMessage = nil
        progress = nil
        stopRequested = false
        completed = false
        attempt = UUID()
        let current = attempt
        process = task
        do { try task.run() }
        catch {
            process = nil
            fail("Could not start CivSwitchFS: \(error.localizedDescription)")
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
            await self?.finished(code: task.terminationStatus, installing: installing, attempt: current)
        }
    }

    private func receive(_ line: String, attempt current: UUID) {
        guard current == attempt else { return }
        writeDiagnostic(line)
        let prefix = "MAC2JB_CIV_NERISMA "
        guard line.hasPrefix(prefix), line.utf8.count <= 8192,
              let bytes = line.dropFirst(prefix.count).data(using: .utf8),
              let event = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let type = event["type"] as? String else {
            append(line)
            return
        }
        let message = event["message"] as? String
        if let message, type != "log", !stopRequested { status = message }
        if let message { append(message) }
        if let current = event["current"] as? Double, let total = event["total"] as? Double, total > 0 {
            progress = min(1, current / total)
        } else if type == "progress" {
            progress = nil
        }
        switch type {
        case "escalated":
            escalated = true
            completed = true
        case "complete":
            completed = true
        case "failed":
            errorMessage = message ?? "CivSwitchFS did not complete"
        default: break
        }
    }

    private func finished(code: Int32, installing: Bool, attempt current: UUID) {
        guard current == attempt else { return }
        process = nil
        progress = nil
        if stopRequested {
            if escalated {
                phase = .escalated
                status = "kaiHEN install stopped. CivSwitchFS access stays active until the Switch restarts."
            } else {
                phase = .failed
                status = "CivSwitchFS stopped"
                errorMessage = status
            }
        } else if code == 0 && completed && errorMessage == nil {
            phase = installing ? .complete : .escalated
            status = installing ? "kaiHEN is running" : "File system access is ready"
        } else {
            fail(errorMessage ?? (installing ? "kaiHEN did not start. See session details." :
                                  "CivSwitchFS stopped before file system access was ready. See session details."))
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
            let file = directory.appendingPathComponent("civswitchfs-nerisma.log")
            guard FileManager.default.createFile(atPath: file.path, contents: nil,
                                                 attributes: [.posixPermissions: 0o600]) else { return nil }
            return file
        } catch { return nil }
    }
}
