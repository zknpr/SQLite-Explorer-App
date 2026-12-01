import CoreGraphics
import Foundation
// Print "id x y w h" for every on-screen window whose owner name matches argv[1],
// or, with `--pid <n>`, whose owner is process n: a bare `cargo build` binary is
// not named "SQLite Explorer", and a name also matches other instances.
// `--all` prints every one, each with its owner's pid last: the positive control
// that shows an empty answer means "no window", not "this query sees nothing".
//
// `--serve` answers queries for as long as its stdin stays open, over ONE
// WindowServer connection: a line "pid <n>" or "all" gets that query's lines,
// then "--end" ("--error <why>" before it when WindowServer gave no list). The
// bench's no-window proof polls through it (viewer/scripts/bench/window-watch.mjs)
// and must never start a process per poll: on macOS 27.2.1 every process that
// connects to WindowServer leaves one Mach port behind in it for good, and the
// kernel kills WindowServer, logging the user out, when its port table fills
// (about 305,000). A winid per 100 ms poll did exactly that on 2026-11-29.

enum Query {
    case all
    case pid(Int)
    case name(String)
}

/// The query's on-screen windows, one line each; nil when WindowServer gives no list.
func windows(_ query: Query) -> [String]? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    var lines: [String] = []
    for w in list {
        let owner = w[kCGWindowOwnerName as String] as? String ?? ""
        switch query {
        case .all:
            break
        case .pid(let pid):
            guard w[kCGWindowOwnerPID as String] as? Int == pid else { continue }
        case .name(let want):
            guard owner.contains(want) else { continue }
        }
        let id = w[kCGWindowNumber as String] as? Int ?? 0
        let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
        // Every on-screen window the app owns, with its layer, so a caller can count
        // them (main window + any alert) and pick the one it wants: layer 0 is an
        // ordinary window; an app-modal NSAlert did NOT show up under the expected
        // NSModalPanelWindowLevel (8) on macOS 26, so no layer is filtered here —
        // consumers grep "layer=0" for the document window.
        let layer = w[kCGWindowLayer as String] as? Int ?? -1
        let line = "\(id) \(Int(b["X"] ?? 0)) \(Int(b["Y"] ?? 0)) \(Int(b["Width"] ?? 0)) \(Int(b["Height"] ?? 0)) \(owner) layer=\(layer)"
        if case .all = query {
            lines.append("\(line) pid=\(w[kCGWindowOwnerPID as String] as? Int ?? -1)")
        } else {
            lines.append(line)
        }
    }
    return lines
}

let noList = "CGWindowListCopyWindowInfo gave no window list (no WindowServer session?)"
let args = CommandLine.arguments
if args.count > 1 && args[1] == "--serve" {
    while let request = readLine() {
        var query: Query?
        if request == "all" {
            query = .all
        } else if request.hasPrefix("pid "), let pid = Int(request.dropFirst(4)) {
            query = .pid(pid)
        }
        if let query = query {
            if let lines = windows(query) {
                for line in lines { print(line) }
            } else {
                print("--error \(noList)")
            }
        } else {
            print("--error unknown request: \(request)")
        }
        print("--end")
        fflush(stdout)
    }
    exit(0)
}

let all = args.count > 1 && args[1] == "--all"
let pid: Int? = args.count > 2 && args[1] == "--pid" ? Int(args[2]) : nil
let query: Query = all ? .all : pid.map { .pid($0) } ?? .name(args.count > 1 ? args[1] : "SQLite Explorer")
guard let lines = windows(query) else {
    FileHandle.standardError.write(("winid: " + noList + "\n").data(using: .utf8)!)
    exit(2)
}
for line in lines { print(line) }
