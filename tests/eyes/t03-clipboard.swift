// Local, in-memory pasteboard transaction for the packaged Command+V test.
// Do not log or persist the previous clipboard, or restore over another app.
import AppKit
let board = NSPasteboard.general
let count = board.changeCount
let saved = (board.pasteboardItems ?? []).map { item -> NSPasteboardItem in
    let copy = NSPasteboardItem()
    for type in item.types {
        guard let data = item.data(forType: type), copy.setData(data, forType: type) else { exit(2) }
    }
    return copy
}
let image = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
guard board.changeCount == count else { exit(3) }
board.clearContents()
guard board.setData(image, forType: .png) else { exit(4) }
let own = board.changeCount
print("ready")
fflush(stdout)
_ = readLine()
let copied = (board.types ?? []).contains { type in
    type.rawValue.contains("chromium") && (board.data(forType: type)?.range(
        of: "application/x-eyes-nodes".data(using: .utf16LittleEndian)!
    ) != nil)
}
if board.changeCount == own || copied {
    board.clearContents()
    if !saved.isEmpty && !board.writeObjects(saved) { exit(5) }
} else { exit(6) }
