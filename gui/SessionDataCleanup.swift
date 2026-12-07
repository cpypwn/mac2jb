import Foundation
import Darwin

struct SessionDataCleanup {
    struct Result {
        let sessions: Int
        let entries: Int
    }

    enum CleanupError: LocalizedError {
        case invalidSessionDirectory

        var errorDescription: String? {
            "The current session directory could not be verified. No session data was cleared."
        }
    }

    static let retainedLogSessions = 10
    private static let retainedEntries: Set<String> = ["savekit-exports", "dumps"]

    static func clearPastSessions(in sessionsDirectory: URL, keeping currentSession: URL, live: Set<String> = [],
                                  manager: FileManager = .default) throws -> Result {
        var sessionsCleared = 0
        var entriesCleared = 0
        for candidate in try pastSessions(in: sessionsDirectory, keeping: currentSession, live: live, manager: manager) {
            let removed = try clear(candidate, keepingLogs: false, manager: manager)
            if removed > 0 {
                sessionsCleared += 1
                entriesCleared += removed
            }
        }
        return Result(sessions: sessionsCleared, entries: entriesCleared)
    }

    static func pruneEarlierSessions(in sessionsDirectory: URL, keeping currentSession: URL, live: Set<String> = [],
                                     manager: FileManager = .default) throws -> Result {
        let currentCreated = created(currentSession)
        let candidates = try pastSessions(in: sessionsDirectory, keeping: currentSession, live: live, manager: manager)
            .filter { created($0) < currentCreated }
            .sorted { created($0) > created($1) }
        var sessionsCleared = 0
        var entriesCleared = 0
        var kept = 0
        for candidate in candidates {
            let removed = try clear(candidate, keepingLogs: kept < retainedLogSessions, manager: manager)
            if manager.fileExists(atPath: candidate.path) { kept += 1 }
            if removed > 0 {
                sessionsCleared += 1
                entriesCleared += removed
            }
        }
        return Result(sessions: sessionsCleared, entries: entriesCleared)
    }

    static func liveSessions(in sessionsDirectory: URL) -> Set<String> {
        guard let resolved = realpath(sessionsDirectory.path, nil) else { return [] }
        let prefix = String(cString: resolved) + "/"
        free(resolved)
        let count = proc_listallpids(nil, 0)
        guard count > 0 else { return [] }
        var pids = [pid_t](repeating: 0, count: Int(count) + 64)
        let filled = pids.withUnsafeMutableBytes { proc_listallpids($0.baseAddress, Int32($0.count)) }
        var path = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        var live = Set<String>()
        for pid in pids.prefix(Int(max(filled, 0))) where pid > 0 {
            guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { continue }
            let executable = String(cString: path)
            guard executable.hasPrefix(prefix) else { continue }
            live.insert(String(executable.dropFirst(prefix.count).prefix { $0 != "/" }))
        }
        return live
    }

    private static func pastSessions(in sessionsDirectory: URL, keeping currentSession: URL, live: Set<String>,
                                     manager: FileManager) throws -> [URL] {
        let sessions = sessionsDirectory.standardizedFileURL.resolvingSymlinksInPath()
        let current = currentSession.standardizedFileURL.resolvingSymlinksInPath()
        guard sessions.lastPathComponent == "Sessions",
              sessions.deletingLastPathComponent().lastPathComponent == "mac2jb",
              current.deletingLastPathComponent() == sessions,
              UUID(uuidString: current.lastPathComponent) != nil,
              currentSession.standardizedFileURL.path == current.path,
              (try? manager.destinationOfSymbolicLink(atPath: current.path)) == nil,
              isDirectory(current) else {
            throw CleanupError.invalidSessionDirectory
        }
        return try manager.contentsOfDirectory(at: sessions,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey, .creationDateKey], options: []).filter {
            $0.standardizedFileURL.path != current.path &&
                UUID(uuidString: $0.lastPathComponent) != nil &&
                !live.contains($0.lastPathComponent) &&
                (try? manager.destinationOfSymbolicLink(atPath: $0.path)) == nil &&
                isDirectory($0) &&
                $0.standardizedFileURL.resolvingSymlinksInPath().deletingLastPathComponent() == sessions
        }
    }

    private static func clear(_ session: URL, keepingLogs: Bool, manager: FileManager) throws -> Int {
        var removed = 0
        for entry in try manager.contentsOfDirectory(at: session, includingPropertiesForKeys: nil, options: [])
            where !retainedEntries.contains(entry.lastPathComponent) {
            if keepingLogs {
                if try prune(entry, manager: manager) { removed += 1 }
            } else {
                try manager.removeItem(at: entry)
                removed += 1
            }
        }
        if try manager.contentsOfDirectory(at: session, includingPropertiesForKeys: nil, options: []).isEmpty {
            try manager.removeItem(at: session)
        }
        return removed
    }

    private static func prune(_ entry: URL, manager: FileManager) throws -> Bool {
        guard isDirectory(entry) else {
            if entry.pathExtension == "log" && isNonEmptyFile(entry) { return false }
            try manager.removeItem(at: entry)
            return true
        }
        if entry.lastPathComponent == "runs" { return false }
        var removed = false
        for child in try manager.contentsOfDirectory(at: entry, includingPropertiesForKeys: nil, options: []) {
            if try prune(child, manager: manager) { removed = true }
        }
        if try manager.contentsOfDirectory(at: entry, includingPropertiesForKeys: nil, options: []).isEmpty {
            try manager.removeItem(at: entry)
            removed = true
        }
        return removed
    }

    private static func created(_ url: URL) -> Date {
        (try? url.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantFuture
    }

    private static func isDirectory(_ url: URL) -> Bool {
        guard let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else { return false }
        return values.isDirectory == true && values.isSymbolicLink != true
    }

    private static func isNonEmptyFile(_ url: URL) -> Bool {
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]) else {
            return false
        }
        return values.isRegularFile == true && values.isSymbolicLink != true && (values.fileSize ?? 0) > 0
    }
}
