import Foundation
import CryptoKit

enum RootCommand {
    static let driverFiles = ["scripts/install-driver.sh", "drivers/SHA256SUMS"]
    static let offlineEthernetFiles = ["node", "scripts/gui-offline-ethernet.cjs",
                                       "integrations/offline-ethernet/helper.sh",
                                       "integrations/offline-ethernet/Responder.pl"]

    static func digests(root: URL) -> [String: String] {
        var result: [String: String] = [:]
        for path in driverFiles + offlineEthernetFiles {
            guard let data = try? Data(contentsOf: root.appendingPathComponent(path), options: .mappedIfSafe) else { continue }
            result[path] = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        }
        return result
    }

    static func quoted(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    static func script(root: URL, digests: [String: String], directory: String, files: [String],
                       folders: [String] = [], run: String, removeAfter: Bool = false) -> String? {
        let sums = files.compactMap { path in digests[path].map { "\($0)  \(path)" } }
        guard sums.count == files.count else { return nil }
        let target = quoted(directory)
        var lines = [
            "set -eu",
            "umask 022",
            "/bin/rm -rf \(target)",
            "/bin/mkdir -p \(target)",
        ]
        if removeAfter { lines.append("trap \"/bin/rm -rf \(target)\" EXIT") }
        for path in files + folders {
            lines.append("/usr/bin/ditto \(quoted(root.appendingPathComponent(path).path)) \(quoted(directory + "/" + path))")
        }
        lines += [
            "/usr/sbin/chown -R root:wheel \(target)",
            "/bin/chmod -R go-w \(target)",
            "if /usr/bin/find \(target) -type l | /usr/bin/grep -q .; then echo 'Links are not permitted.' >&2; exit 1; fi",
            "cd \(target)",
            "/usr/bin/shasum -a 256 -s -c <<'MAC2JB_SUMS' || { echo 'A privileged file changed after mac2jb unpacked it.' >&2; exit 1; }",
        ]
        lines += sums
        lines += ["MAC2JB_SUMS", run]
        return lines.joined(separator: "\n")
    }

    static func osascriptArguments(_ script: String) -> [String] {
        ["-e", "on run argv", "-e", "do shell script (item 1 of argv) with administrator privileges",
         "-e", "end run", script]
    }
}
