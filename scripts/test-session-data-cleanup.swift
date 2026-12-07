import Foundation

@main enum TestSessionDataCleanup {
    static let manager = FileManager.default

    static func folder(_ sessions: URL, _ name: String = UUID().uuidString, age: TimeInterval = 0) throws -> URL {
        let url = sessions.appendingPathComponent(name, isDirectory: true)
        try manager.createDirectory(at: url, withIntermediateDirectories: false)
        try manager.setAttributes([.creationDate: Date().addingTimeInterval(-age)], ofItemAtPath: url.path)
        return url
    }

    static func file(_ path: String, in folder: URL, contents: String = "data") throws {
        let url = folder.appendingPathComponent(path)
        try manager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(contents.utf8).write(to: url)
    }

    static func exists(_ path: String, in folder: URL) -> Bool {
        manager.fileExists(atPath: folder.appendingPathComponent(path).path)
    }

    static func sessionsFolder(_ parent: URL) throws -> URL {
        let sessions = parent.appendingPathComponent("mac2jb/Sessions")
        try manager.createDirectory(at: sessions, withIntermediateDirectories: true)
        return sessions
    }

    static func manualClear(_ parent: URL) throws {
        let sessions = try sessionsFolder(parent.appendingPathComponent("manual"))
        let current = try folder(sessions)
        try file("active.log", in: current)
        let past = try folder(sessions)
        for path in ["gui-session.log", "node", "source/LICENSE", "vendor/ns2jb/runs/switch2-abcdef/result.json",
                     "savekit-exports/keep", "dumps/keep"] {
            try file(path, in: past)
        }
        let runtimeOnly = try folder(sessions)
        try file("node", in: runtimeOnly)
        let live = try folder(sessions)
        try file("gui-session.log", in: live)
        let unrelated = try folder(sessions, "not-a-session")
        try file("keep", in: unrelated)
        let external = parent.appendingPathComponent("external", isDirectory: true)
        try manager.createDirectory(at: external, withIntermediateDirectories: false)
        try file("keep", in: external)
        try manager.createSymbolicLink(at: past.appendingPathComponent("external-link"), withDestinationURL: external)
        try manager.createSymbolicLink(at: sessions.appendingPathComponent(UUID().uuidString), withDestinationURL: external)

        let result = try SessionDataCleanup.clearPastSessions(in: sessions, keeping: current,
                                                              live: [live.lastPathComponent])
        precondition(result.sessions == 2 && result.entries == 6)
        precondition(exists("active.log", in: current))
        for path in ["gui-session.log", "node", "source", "vendor", "external-link"] {
            precondition(!exists(path, in: past), path)
        }
        precondition(exists("savekit-exports/keep", in: past) && exists("dumps/keep", in: past))
        precondition(!manager.fileExists(atPath: runtimeOnly.path))
        precondition(exists("gui-session.log", in: live))
        precondition(exists("keep", in: unrelated) && exists("keep", in: external))

        do {
            _ = try SessionDataCleanup.clearPastSessions(in: sessions,
                keeping: sessions.appendingPathComponent(UUID().uuidString))
            fatalError("missing current session should be rejected")
        } catch SessionDataCleanup.CleanupError.invalidSessionDirectory {}
    }

    static func automaticPrune(_ parent: URL) throws {
        let sessions = try sessionsFolder(parent.appendingPathComponent("automatic"))
        let current = try folder(sessions, age: 60)
        try file("gui-session.log", in: current)
        try file("node", in: current)
        let newer = try folder(sessions, age: 0)
        try file("node", in: newer)

        let recent = try folder(sessions, age: 100)
        for path in ["selected-host.json", "node", "source/LICENSE", "vendor/ns2jb/run.cjs", "vendor/libusbd/libusbd.dylib",
                     "vendor/ns2jb/runs/switch2-abcdef/result.json", "vendor/ns2jb-hosts/kurumuz/hen.cjs",
                     "vendor/ns2jb-hosts/kurumuz/runs/switch2-mnopqr/switch2/retained/find-metadata.log",
                     "dumps/firmware.bin", "savekit-exports/backup.zip", "gui-session.log"] {
            try file(path, in: recent)
        }
        try file("host-session.log", in: recent, contents: "")
        let empty = try folder(sessions, age: 110)
        try file("selected-host.json", in: empty)
        for name in ["gui-session.log", "host-session.log", "usb-session.log"] { try file(name, in: empty, contents: "") }
        var older: [URL] = []
        for index in 0..<10 {
            let session = try folder(sessions, age: 200 + Double(index) * 10)
            try file("gui-session.log", in: session)
            try file("node", in: session)
            older.append(session)
        }
        try file("savekit-exports/backup.zip", in: older[9])

        let live = try folder(sessions, age: 500)
        try file("gui-session.log", in: live)
        try manager.copyItem(at: URL(fileURLWithPath: "/bin/sleep"), to: live.appendingPathComponent("node"))
        let sleeper = Process()
        sleeper.executableURL = live.appendingPathComponent("node")
        sleeper.arguments = ["30"]
        try sleeper.run()
        defer { sleeper.terminate(); sleeper.waitUntilExit() }
        let running = SessionDataCleanup.liveSessions(in: sessions)
        precondition(running == [live.lastPathComponent])

        let result = try SessionDataCleanup.pruneEarlierSessions(in: sessions, keeping: current, live: running)
        precondition(result.sessions == 12)
        for path in ["gui-session.log", "vendor/ns2jb/runs/switch2-abcdef/result.json",
                     "vendor/ns2jb-hosts/kurumuz/runs/switch2-mnopqr/switch2/retained/find-metadata.log",
                     "dumps/firmware.bin", "savekit-exports/backup.zip"] {
            precondition(exists(path, in: recent), path)
        }
        for path in ["selected-host.json", "node", "source", "vendor/ns2jb/run.cjs", "vendor/libusbd",
                     "vendor/ns2jb-hosts/kurumuz/hen.cjs", "host-session.log"] {
            precondition(!exists(path, in: recent), path)
        }
        precondition(!manager.fileExists(atPath: empty.path))
        for session in older.prefix(9) {
            precondition(exists("gui-session.log", in: session) && !exists("node", in: session))
        }
        precondition(!exists("gui-session.log", in: older[9]) && !exists("node", in: older[9]))
        precondition(exists("savekit-exports/backup.zip", in: older[9]))
        precondition(exists("gui-session.log", in: live) && exists("node", in: live))
        precondition(exists("gui-session.log", in: current) && exists("node", in: current))
        precondition(exists("node", in: newer))
    }

    static func main() throws {
        let parent = manager.temporaryDirectory.appendingPathComponent("mac2jb-cleanup-\(UUID().uuidString)")
        try manager.createDirectory(at: parent, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: parent) }
        try manualClear(parent)
        try automaticPrune(parent)
        print("session data cleanup: passed")
    }
}
