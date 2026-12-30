import Combine
import Foundation

@MainActor protocol SaveKitToolsModel: ObservableObject {
    var canOpenAnotherSave: Bool { get }
    var canUseSaveKitTools: Bool { get }
    var savekitArchives: [SaveKitArchiveEntry] { get }
    var savekitBundled: [SaveKitBundledEntry] { get }
    var savekitArchiveTotal: Int { get }
    var savekitInventoryFolder: URL? { get }
    var savekitAccounts: [String] { get }
    var savekitTitles: [String] { get }
    var savekitTitleNames: [String: String] { get }
    var savekitEntries: [SaveKitListedEntry] { get }
    var savekitListingTruncated: Bool { get }
    var savekitBackupFolder: URL? { get }
    var savekitBusy: Bool { get }
    var savekitMessage: String { get }
    var savekitChoiceStarted: Bool { get }
    var savekitSaveOperationUsed: Bool { get }
    var savekitChoiceFinished: Bool { get }
    var canFinishSaveKit: Bool { get }
    var savekitReturnBlocked: Bool { get }
    func revealSaveKitInventory()
    func revealSaveKitBackup()
    func finishSaveKit()
    func runSaveKitTool(_ request: [String: Any])
}
