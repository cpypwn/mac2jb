import AppKit
import Combine
import Foundation

@MainActor final class ShareBridgeModel: ObservableObject {
    @Published private(set) var status = ""
    @Published private(set) var isDeploying = false

    private var process: Process?

    func startServer(runtimeRoot: URL?) {
        guard let runtimeRoot else {
            status = "The mac2jb runtime is unavailable"
            return
        }
        let command = runtimeRoot.appendingPathComponent("integrations/sharebridge/upstream/pc/Start ShareBridge (Mac).command")
        guard FileManager.default.fileExists(atPath: command.path) else {
            status = "The ShareBridge server is missing from this app"
            return
        }
        let terminal = URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app")
        NSWorkspace.shared.open([command], withApplicationAt: terminal,
                                configuration: NSWorkspace.OpenConfiguration()) { [weak self] _, error in
            Task { @MainActor in
                self?.status = error == nil
                    ? "ShareBridge server opened in Terminal"
                    : "Could not open the server: \(error!.localizedDescription)"
            }
        }
    }

    func deploy(runtimeRoot: URL?, sdCard: URL) {
        guard !isDeploying else { return }
        guard let runtimeRoot else {
            status = "The mac2jb runtime is unavailable"
            return
        }
        let node = runtimeRoot.appendingPathComponent("node")
        let script = runtimeRoot.appendingPathComponent("integrations/sharebridge/launch.cjs")
        guard FileManager.default.isExecutableFile(atPath: node.path),
              FileManager.default.fileExists(atPath: script.path) else {
            status = "The ShareBridge deployer is missing from this app"
            return
        }

        let task = Process()
        let output = Pipe()
        task.executableURL = node
        task.arguments = [script.path, "--deploy", sdCard.path]
        task.currentDirectoryURL = runtimeRoot
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = output
        task.standardError = output
        process = task
        status = "Copying ShareBridge to the SD card"
        isDeploying = true
        do { try task.run() }
        catch {
            process = nil
            isDeploying = false
            status = "Could not start deployer: \(error.localizedDescription)"
            return
        }

        Task.detached(priority: .userInitiated) { [weak self] in
            let data = output.fileHandleForReading.readDataToEndOfFile()
            task.waitUntilExit()
            await self?.finishDeploy(exitCode: task.terminationStatus,
                                     text: String(decoding: data, as: UTF8.self))
        }
    }

    private func finishDeploy(exitCode: Int32, text: String) {
        process = nil
        isDeploying = false
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        status = exitCode == 0
            ? (trimmed.isEmpty ? "ShareBridge copied to the SD card" : trimmed)
            : (trimmed.isEmpty ? "Copy did not complete" : trimmed)
    }
}
