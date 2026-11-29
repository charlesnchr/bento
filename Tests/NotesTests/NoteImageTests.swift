import AppKit
import UniformTypeIdentifiers
import Testing
@testable import BentoCore
@testable import Notes

@Suite struct NoteImageTests {
    let a = String(repeating: "a", count: 64)
    let b = String(repeating: "0123456789abcdef", count: 4)

    /// A `w`×`h` image encoded as `type` (with an alpha channel when `alpha`).
    func image(_ w: Int, _ h: Int, type: UTType, alpha: Bool = false) -> Data {
        let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: alpha ? CGImageAlphaInfo.premultipliedLast.rawValue : CGImageAlphaInfo.noneSkipLast.rawValue)!
        ctx.setFillColor(CGColor(red: 0, green: 0.6, blue: 0.7, alpha: alpha ? 0.5 : 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w / 2, height: h))
        let out = NSMutableData()
        let dest = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
        CGImageDestinationFinalize(dest)
        return out as Data
    }

    @Test func imageLines() {
        #expect(NoteImage.hash(inLine: "![](bento-image:\(a))") == a)
        #expect(NoteImage.hash(inLine: "  ![a cat](bento-image:\(b)) \t") == b)
        #expect(NoteImage.markdown(a) == "![](bento-image:\(a))")
        #expect(NoteImage.hash(inLine: NoteImage.markdown(b)) == b)
        // only a line that is one image
        #expect(NoteImage.hash(inLine: "x ![](bento-image:\(a))") == nil)
        #expect(NoteImage.hash(inLine: "![](bento-image:\(a)) x") == nil)
        #expect(NoteImage.hash(inLine: "- ![](bento-image:\(a))") == nil)
        #expect(NoteImage.hash(inLine: "![](bento-image:\(a.uppercased()))") == nil)
        #expect(NoteImage.hash(inLine: "![](bento-image:\(a.dropLast()))") == nil)
        #expect(NoteImage.hash(inLine: "![](https://example.com/\(a).png)") == nil)
        #expect(NoteImage.hash(inLine: "![a]b](bento-image:\(a))") == nil)
        let body = "# T\n\(NoteImage.markdown(a))\ntext\n\(NoteImage.markdown(b))\n\(NoteImage.markdown(a))"
        #expect(NoteImage.hashes(in: body) == [a, b])
        #expect(NoteImage.hashes(in: "no images") == [])
    }

    @Test func insertingPutsEachImageOnItsOwnLine() {
        func insert(_ text: String, _ sel: NSRange, _ hashes: [String]) -> (String, Int) {
            let r = NoteImage.insertion(text as NSString, selection: sel, hashes: hashes)
            return (r.apply(to: text), r.selection.location)
        }
        let img = NoteImage.markdown(a), img2 = NoteImage.markdown(b)
        #expect(insert("", NSRange(location: 0, length: 0), [a]) == ("\(img)\n", (img as NSString).length + 1))
        let (t1, c1) = insert("abc", NSRange(location: 3, length: 0), [a])
        #expect(t1 == "abc\n\(img)\n" && c1 == (t1 as NSString).length)
        let (t2, c2) = insert("abc\ndef", NSRange(location: 4, length: 0), [a, b])
        #expect(t2 == "abc\n\(img)\n\(img2)\ndef" && c2 == (t2 as NSString).length - 3)
        // replaces the selection
        let (t3, _) = insert("abXYcd", NSRange(location: 2, length: 2), [a])
        #expect(t3 == "ab\n\(img)\ncd")
    }

    @Test func formats() {
        #expect(NoteImage.mimeType(image(4, 4, type: .png)) == "image/png")
        #expect(NoteImage.mimeType(image(4, 4, type: .jpeg)) == "image/jpeg")
        #expect(NoteImage.mimeType(image(4, 4, type: .gif)) == "image/gif")
        #expect(NoteImage.mimeType(image(4, 4, type: .tiff)) == nil)
        #expect(NoteImage.mimeType(Data("<html>".utf8)) == nil)
        #expect(NoteImage.sha256(Data("abc".utf8)) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }

    @Test func preparingKeepsWhatTheServerTakesAndConvertsTheRest() throws {
        let png = image(20, 10, type: .png)
        #expect(NoteImage.prepare(png) == png)
        let jpeg = image(20, 10, type: .jpeg)
        #expect(NoteImage.prepare(jpeg) == jpeg)
        // TIFF (macOS's pasteboard format): PNG when it has transparency, JPEG otherwise
        let clear = try #require(NoteImage.prepare(image(20, 10, type: .tiff, alpha: true)))
        #expect(NoteImage.mimeType(clear) == "image/png")
        let opaque = try #require(NoteImage.prepare(image(20, 10, type: .tiff)))
        #expect(NoteImage.mimeType(opaque) == "image/jpeg")
        #expect(NSImage(data: opaque)?.representations.first?.pixelsWide == 20)
        // too large: scaled down to 4096 px
        let big = try #require(NoteImage.prepare(image(5000, 100, type: .png)))
        #expect(NSBitmapImageRep(data: big)?.pixelsWide == 4096)
        #expect(NoteImage.prepare(Data("not an image".utf8)) == nil)
    }

    @Test func storeKeepsImagesAndTheirUploads() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bento-images-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = NoteImageStore(dir: dir)
        let png = image(30, 20, type: .png)
        let hash = try #require(store.add(png))
        #expect(hash == NoteImage.sha256(png))
        #expect(store.has(hash) && store.data(hash) == png)
        #expect(store.size(hash) == NSSize(width: 30, height: 20))
        #expect(store.pendingUploads == [hash])
        store.uploaded(hash)
        #expect(store.pendingUploads.isEmpty)
        // a fetched image must match its hash
        let other = image(5, 5, type: .png)
        #expect(!store.store(other, hash: hash))
        #expect(store.store(other, hash: NoteImage.sha256(other)))
        #expect(store.has(NoteImage.sha256(other)) && store.pendingUploads.isEmpty)
        #expect(store.add(Data("nope".utf8)) == nil)
    }

    @Test func aConflictedCopyKeepsImageOnlyText() {
        let img = NoteImage.markdown(a)
        #expect(NoteText.conflictCopyBody(img, device: "Pixel") == "Untitled (conflicted copy, Pixel)\n\(img)")
        #expect(NoteText.conflictCopyBody("\n\(img)\n", device: "") == "Untitled (conflicted copy)\n\n\(img)\n")
        #expect(NoteText.conflictCopyBody("Hi\n\(img)", device: "Pixel") == "Hi (conflicted copy, Pixel)\n\(img)")
        #expect(NoteText.conflictCopyBody("  \n", device: "Pixel") == nil)
        // in a code block it's text
        #expect(NoteImage.hashes(in: "```\n\(img)\n```\n\(NoteImage.markdown(b))") == [b])
    }

    @Test func titlesAndCountsSkipImages() {
        let body = "\(NoteImage.markdown(a))\n# Trip\nsome words"
        #expect(NoteText.title(of: body) == "Trip")
        #expect(NoteText.title(of: NoteImage.markdown(a)) == "")
        #expect(NoteText.wordCount(of: body) == 3)
        #expect(!NoteText.searchText(of: body).contains("bento-image"))
    }

    // MARK: Styling

    func deco(_ s: NSTextStorage, _ loc: Int) -> BlockDecoration.Kind? {
        (s.attribute(.notesBlock, at: loc, effectiveRange: nil) as? BlockDecoration)?.kind
    }

    @Test func imageLinesAreDrawnAndTheirMarkdownStaysHidden() {
        let line = NoteImage.markdown(a)
        let text = "intro\n\(line)\nafter"
        let s = NSTextStorage(string: text)
        let st = MarkdownStyler()
        st.imageMaxWidth = 300
        var sizes: [String: NSSize] = [:]
        st.imageSize = { sizes[$0] }
        st.selectionChanged(s, to: NSRange(location: 0, length: 0))
        st.styleAll(s)
        let start = 6, len = (line as NSString).length
        // not here yet: a placeholder
        #expect(deco(s, start) == .image(hash: a, width: 240, height: 0))
        #expect(s.attribute(.notesHidden, at: start, effectiveRange: nil) != nil)
        #expect(deco(s, start + len + 1) == .paragraph(empty: false))

        // it arrives: scaled to the width, at most 420 high
        sizes[a] = NSSize(width: 600, height: 200)
        st.restyleImages(s, hash: a)
        #expect(deco(s, start) == .image(hash: a, width: 300, height: 100))
        sizes[a] = NSSize(width: 100, height: 2000)
        st.restyleImages(s)
        #expect(deco(s, start) == .image(hash: a, width: 21, height: 420))
        sizes[a] = NSSize(width: 100, height: 200)
        st.imageMaxWidth = 50
        st.restyleImages(s)
        #expect(deco(s, start) == .image(hash: a, width: 50, height: 100))

        // selecting the image never reveals the raw bento-image markdown path
        st.selectionChanged(s, to: NSRange(location: start, length: len))
        #expect(deco(s, start) == .image(hash: a, width: 50, height: 100))
        #expect(s.attribute(.notesHidden, at: start, effectiveRange: nil) != nil)
        #expect(s.attribute(.notesLink, at: start + 2, effectiveRange: nil) == nil)
        st.selectionChanged(s, to: NSRange(location: 0, length: 0))
        #expect(deco(s, start) == .image(hash: a, width: 50, height: 100))
        #expect(s.attribute(.notesHidden, at: start, effectiveRange: nil) != nil)
    }

    @Test func anImageInsideCodeIsText() {
        let s = NSTextStorage(string: "```\n\(NoteImage.markdown(a))\n```")
        let st = MarkdownStyler()
        st.styleAll(s)
        #expect(deco(s, 4) == .code)
    }

    @Test func removingImageLinesLeavesCleanNewlines() {
        let img = NoteImage.markdown(a)
        func remove(_ text: String, lineAt loc: Int) -> (String, Int) {
            let ns = text as NSString
            let full = ns.lineRange(for: NSRange(location: loc, length: 0))
            let content = MarkdownParser.contentRange(full, in: ns)
            let r = NoteImage.removal(ns, fullRange: full, contentRange: content)
            return (r.apply(to: text), r.selection.location)
        }
        #expect(remove("above\n\(img)\nbelow", lineAt: 6) == ("above\nbelow", 6))
        #expect(remove("\(img)\nbelow", lineAt: 0) == ("below", 0))
        #expect(remove("above\n\(img)", lineAt: 6) == ("above", 5))
        #expect(remove(img, lineAt: 0) == ("", 0))
    }

    @Test func formattingSkipsImageLines() {
        let img = NoteImage.markdown(a)
        let text = "hello\n\(img)\nworld" as NSString
        let all = NSRange(location: 0, length: text.length)
        let heading = MarkdownCommands.setBlock(text, selection: all, format: .heading(1))
        #expect(heading?.apply(to: text as String) == "# hello\n\(img)\n# world")
        let bold = MarkdownCommands.toggleInline(text, selection: all, format: .bold)
        #expect(bold.apply(to: text as String) == "**hello**\n\(img)\n**world**")
        let imgOnly = NSRange(location: 6, length: (img as NSString).length)
        #expect(MarkdownCommands.setBlock(text, selection: imgOnly, format: .bullet) == nil)
    }

    @Test func atomicSelectionAroundImages() {
        let img1 = NoteImage.markdown(a), img2 = NoteImage.markdown(b)
        let len = (img1 as NSString).length
        let text = "hi\n\(img1)\n\(img2)\nbye" as NSString
        let img1Range = NSRange(location: 3, length: len)
        let img2Range = NSRange(location: 3 + len + 1, length: len)
        let isImg: (Int) -> Bool = { $0 == img1Range.location || $0 == img2Range.location }

        // Caret landing anywhere inside img1 selects the whole image.
        #expect(NotesWindowController.adjustImageSelection(NSRange(location: 10, length: 0), from: NSRange(location: 0, length: 0), in: text, isImageLine: isImg) == img1Range)
        // Pressing Left from selected img1 moves to end of "hi".
        #expect(NotesWindowController.adjustImageSelection(NSRange(location: img1Range.location, length: 0), from: img1Range, in: text, isImageLine: isImg) == NSRange(location: 2, length: 0))
        // Pressing Right from selected img1 selects consecutive img2.
        #expect(NotesWindowController.adjustImageSelection(NSRange(location: NSMaxRange(img1Range), length: 0), from: img1Range, in: text, isImageLine: isImg) == img2Range)
        // Pressing Right from selected img2 lands at start of "bye".
        #expect(NotesWindowController.adjustImageSelection(NSRange(location: NSMaxRange(img2Range), length: 0), from: img2Range, in: text, isImageLine: isImg) == NSRange(location: NSMaxRange(img2Range) + 1, length: 0))
        // Partial range selection expands to cover the whole image.
        let partial = NSRange(location: 0, length: 15)
        #expect(NotesWindowController.adjustImageSelection(partial, from: NSRange(location: 0, length: 0), in: text, isImageLine: isImg) == NSRange(location: 0, length: NSMaxRange(img1Range)))
    }

    @MainActor
    @Test func copyToPasteboardPreservesBytesAndProvidesTiff() throws {
        let png = image(40, 25, type: .png)
        let pb = NSPasteboard(name: NSPasteboard.Name("com.charles.bento.test.img.\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        #expect(NoteImage.copyToPasteboard(data: png, pasteboard: pb))
        #expect(pb.data(forType: .png) == png)
        #expect(pb.data(forType: .tiff) != nil)
        // Round-trip through NoteTextView.images(from:) keeps exact original bytes (same SHA-256).
        let read = try #require(NoteTextView.images(from: pb))
        #expect(read.count == 1)
        let bytes = try #require(read.first?.data)
        #expect(NoteImage.sha256(bytes) == NoteImage.sha256(png))

        // HEIF (mif1 brand) also round-trips without falling back to TIFF re-encoding.
        let heif = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6D, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00])
        #expect(NoteImage.mimeType(heif) == "image/heif")
        #expect(NoteImage.copyToPasteboard(data: heif, pasteboard: pb))
        let heifRead = try #require(NoteTextView.images(from: pb))
        #expect(heifRead.first?.data == heif)
    }

    @Test func exportURLCreatesIsolatedCopyWithMatchingExtension() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("bento-export-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = NoteImageStore(dir: dir)
        let jpg = image(24, 16, type: .jpeg)
        let hash = try #require(store.add(jpg))
        let url = try #require(store.exportURL(hash))
        #expect(url.pathExtension == "jpg")
        #expect(try Data(contentsOf: url) == jpg)
        // Mutating the exported file IN PLACE must not alter the content-addressed blob in the store.
        let fh = try FileHandle(forUpdating: url)
        try fh.seek(toOffset: 0)
        try fh.write(contentsOf: Data("corrupted!".utf8))
        try fh.close()
        #expect(store.data(hash) == jpg)
        // Re-exporting restores the unmodified blob bytes.
        let refreshed = try #require(store.exportURL(hash))
        #expect(try Data(contentsOf: refreshed) == jpg)
        // A pre-existing hard link at the export path is replaced with an independent copy.
        try FileManager.default.removeItem(at: refreshed)
        try FileManager.default.linkItem(at: dir.appendingPathComponent(hash), to: refreshed)
        let unlinked = try #require(store.exportURL(hash))
        let fh2 = try FileHandle(forUpdating: unlinked)
        try fh2.seek(toOffset: 0)
        try fh2.write(contentsOf: Data("corrupted2".utf8))
        try fh2.close()
        #expect(store.data(hash) == jpg)
    }

    @Test func occurrencesPreserveOrderAndRepeats() {
        let mA = NoteImage.markdown(a), mB = NoteImage.markdown(b)
        let body = "\(mA)\n\(mB)\n\(mA)\ntext"
        let occs = NoteImage.occurrences(in: body)
        #expect(occs.map(\.hash) == [a, b, a])
        #expect(occs[0].lineStart == 0)
        #expect(occs[2].lineStart == (mA as NSString).length + 1 + (mB as NSString).length + 1)
    }

    @MainActor
    @Test func layoutReservesExactSpaceWithoutOccludingOnFirstOrMiddleLine() throws {
        _ = NSApplication.shared
        let imgLine = NoteImage.markdown(a)
        let imgLineB = NoteImage.markdown(b)
        let text = "\(imgLine)\nafter\n\(imgLineB)\ntail\n"
        let storage = NSTextStorage(string: text)
        let lm = NotesLayoutManager()
        let tc = NSTextContainer(size: NSSize(width: 300, height: CGFloat.greatestFiniteMagnitude))
        tc.lineFragmentPadding = 0
        lm.addTextContainer(tc)
        storage.addLayoutManager(lm)

        let st = MarkdownStyler()
        st.imageMaxWidth = 300
        var sizes: [String: NSSize] = [a: NSSize(width: 200, height: 120)]
        st.imageSize = { sizes[$0] }
        lm.imageAvailable = { sizes[$0] != nil }
        st.styleAll(storage)
        lm.ensureLayout(for: tc)

        // First-line image (paragraph 0) reserves its full height and does not occlude "after".
        let firstImg = try #require(lm.imageLayout(forParagraphAt: 0))
        #expect(firstImg.rect == NSRect(x: 0, y: 4, width: 200, height: 120))
        let afterLoc = (imgLine as NSString).length + 1
        let afterLine = try #require(lm.firstLine(ofParagraphAt: afterLoc))
        #expect(afterLine.rect.minY >= firstImg.rect.maxY + 5.5)

        // Second image starts as placeholder (72pt tall), then shifts "tail" down when loaded.
        let secondLoc = afterLoc + 6
        let tailLoc = secondLoc + (imgLineB as NSString).length + 1
        let placeholder = try #require(lm.imageLayout(forParagraphAt: secondLoc))
        let tailBefore = try #require(lm.firstLine(ofParagraphAt: tailLoc))
        #expect(placeholder.rect.height == 72)
        #expect(placeholder.rect.minY >= afterLine.rect.maxY)
        #expect(tailBefore.rect.minY >= placeholder.rect.maxY + 5.5)

        sizes[b] = NSSize(width: 300, height: 180)
        st.restyleImages(storage, hash: b)
        lm.ensureLayout(for: tc)
        let loaded = try #require(lm.imageLayout(forParagraphAt: secondLoc))
        let tailAfter = try #require(lm.firstLine(ofParagraphAt: tailLoc))
        #expect(loaded.rect.height == 180)
        #expect(tailAfter.rect.minY >= loaded.rect.maxY + 5.5)
        #expect(abs((tailAfter.rect.minY - tailBefore.rect.minY) - (180 - 72)) < 1.0)

        // Extra line fragment immediately following an image + trailing newline keeps normal body height.
        let trailingStorage = NSTextStorage(string: "\(imgLineB)\n")
        let trailingLM = NotesLayoutManager()
        let trailingTC = NSTextContainer(size: NSSize(width: 300, height: CGFloat.greatestFiniteMagnitude))
        trailingTC.lineFragmentPadding = 0
        trailingLM.addTextContainer(trailingTC)
        trailingStorage.addLayoutManager(trailingLM)
        st.styleAll(trailingStorage)
        trailingLM.ensureLayout(for: trailingTC)
        #expect(trailingLM.extraLineFragmentRect.height > 10 && trailingLM.extraLineFragmentRect.height < 40)
    }

    @MainActor
    @Test func clickDoubleClickContextMenuAndKeyboardWorkOnImages() throws {
        _ = NSApplication.shared
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("bento-img-ui-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let imgStore = NoteImageStore(dir: home.appendingPathComponent("Images", isDirectory: true))
        let c = NotesController(store: NoteStore(url: home.appendingPathComponent("notes.sqlite")),
                                config: ConfigStore(url: home.appendingPathComponent("config.json")),
                                images: imgStore)
        c.updateSettings { $0 = NotesSettings() }
        let png = image(180, 120, type: .png)
        let hash = try #require(c.images.add(png))
        let imgLine = NoteImage.markdown(hash)
        c.createNote(body: "top\n\(imgLine)\n\nbottom")
        let w = try #require(c.debugWindow)
        w.show(focus: false)
        defer { c.flushPendingSave(); w.hide() }

        let tv = w.textView
        let lm = w.layoutManager
        lm.ensureLayout(for: tv.textContainer!)
        let imgLoc = 4
        let imgContent = NSRange(location: imgLoc, length: (imgLine as NSString).length)
        let layout = try #require(lm.imageLayout(forParagraphAt: imgLoc))
        let centerInView = NSPoint(x: layout.rect.midX + tv.textContainerOrigin.x, y: layout.rect.midY + tv.textContainerOrigin.y)
        let centerInWin = tv.convert(centerInView, to: nil)

        // Overlay buttons are not hit-testable when the image isn't hovered.
        let copyBtn = try #require(lm.imageOverlayButtons(for: layout.rect).first(where: { $0.button == .copy }))
        let copyPtInView = NSPoint(x: copyBtn.rect.midX + tv.textContainerOrigin.x, y: copyBtn.rect.midY + tv.textContainerOrigin.y)
        #expect(tv.imageOverlayHit(at: copyPtInView) == nil)
        lm.hoveredImage = layout.paragraphStart
        #expect(tv.imageOverlayHit(at: copyPtInView)?.button == .copy)
        lm.hoveredImage = nil

        // Single-click selects the image cleanly and keeps markdown hidden.
        let click1 = try #require(NSEvent.mouseEvent(with: .leftMouseDown, location: centerInWin, modifierFlags: [],
                                                     timestamp: ProcessInfo.processInfo.systemUptime,
                                                     windowNumber: w.panel.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        tv.mouseDown(with: click1)
        #expect(tv.selectedRange() == imgContent)
        #expect(tv.selectedSingleImage()?.hash == hash)
        #expect(tv.textStorage?.attribute(.notesHidden, at: imgLoc, effectiveRange: nil) != nil)

        // Copying a selected image writes image bytes to the pasteboard, not markdown text.
        let pb = NSPasteboard(name: NSPasteboard.Name("com.charles.bento.test.sel.\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        #expect(tv.writeSelection(to: pb, types: tv.writablePasteboardTypes))
        #expect(pb.data(forType: .png) == png)
        #expect(pb.string(forType: .string) == nil)

        // Link formatting (single image and mixed selection) and URL paste never wrap image markdown.
        w.runFormatting(.link)
        #expect(tv.string == "top\n\(imgLine)\n\nbottom")
        tv.setSelectedRange(NSRange(location: 0, length: NSMaxRange(imgContent) + 4))
        w.runFormatting(.link)
        #expect(tv.string == "top\n\(imgLine)\n\nbottom")
        tv.setSelectedRange(imgContent)
        let urlPB = NSPasteboard(name: NSPasteboard.Name("com.charles.bento.test.url.\(UUID().uuidString)"))
        defer { urlPB.releaseGlobally() }
        urlPB.clearContents()
        urlPB.setString("https://example.com", forType: .string)
        tv.pastePlain(from: urlPB)
        #expect(tv.string == "top\nhttps://example.com\n\nbottom")
        tv.undoManager?.undo()
        #expect(tv.string == "top\n\(imgLine)\n\nbottom")
        tv.setSelectedRange(imgContent)

        // Cut refuses to delete the image if copying fails.
        let originalCopy = tv.onCopyImage
        tv.onCopyImage = { _ in false }
        tv.cut(nil)
        #expect(tv.string == "top\n\(imgLine)\n\nbottom")
        tv.onCopyImage = originalCopy

        // Right-click menu exposes Copy Image, Cut Image, and Delete Image.
        let rclick = try #require(NSEvent.mouseEvent(with: .rightMouseDown, location: centerInWin, modifierFlags: [],
                                                     timestamp: ProcessInfo.processInfo.systemUptime,
                                                     windowNumber: w.panel.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        let menu = try #require(tv.menu(for: rclick))
        let titles = menu.items.map(\.title)
        #expect(titles.contains("Copy Image"))
        #expect(titles.contains("Cut Image"))
        #expect(titles.contains("View Full Size"))
        #expect(titles.contains("Save Image…"))
        #expect(titles.contains("Delete Image"))

        // Double-click invokes preview with exact occurrence start instead of revealing markdown.
        var previewed: (String, Int)?
        tv.onPreviewImage = { previewed = ($0, $1) }
        let click2 = try #require(NSEvent.mouseEvent(with: .leftMouseDown, location: centerInWin, modifierFlags: [],
                                                     timestamp: ProcessInfo.processInfo.systemUptime,
                                                     windowNumber: w.panel.windowNumber, context: nil, eventNumber: 0, clickCount: 2, pressure: 1))
        tv.mouseDown(with: click2)
        #expect(previewed?.0 == hash && previewed?.1 == imgLoc)
        #expect(tv.textStorage?.attribute(.notesHidden, at: imgLoc, effectiveRange: nil) != nil)

        // Backspace on the blank line after an image deletes the blank line first.
        let blankLoc = NSMaxRange(imgContent) + 1
        tv.setSelectedRange(NSRange(location: blankLoc, length: 0))
        tv.doCommand(by: #selector(NSResponder.deleteBackward(_:)))
        #expect(tv.string == "top\n\(imgLine)\nbottom")
        // Next Backspace at start of "bottom" selects the image instead of corrupting markdown.
        tv.doCommand(by: #selector(NSResponder.deleteBackward(_:)))
        #expect(tv.selectedRange() == imgContent)
        #expect(tv.string == "top\n\(imgLine)\nbottom")
        // Next Backspace deletes the selected image cleanly.
        tv.doCommand(by: #selector(NSResponder.deleteBackward(_:)))
        #expect(tv.string == "top\nbottom")
        #expect(tv.selectedRange() == NSRange(location: 4, length: 0))

        // Forward Delete on a leading blank line (`\nIMG`) removes the blank line cleanly.
        tv.apply(EditResult(edits: [TextEdit(range: NSRange(location: 0, length: (tv.string as NSString).length), replacement: "\n\(imgLine)")],
                            selection: NSRange(location: 0, length: 0)))
        tv.doCommand(by: #selector(NSResponder.deleteForward(_:)))
        #expect(tv.string == imgLine)

        // Vim mode around images: `r`, `gUU`, and `J` into text don't corrupt images; `x` + `p` round-trips
        // the full image; `dd` works on lines immediately above and below an image.
        tv.apply(EditResult(edits: [TextEdit(range: NSRange(location: 0, length: (tv.string as NSString).length), replacement: "top\n\(imgLine)\nbottom")],
                            selection: NSRange(location: 0, length: 0)))
        c.updateSettings { $0.vimMode = true }
        // `J` on "top" above the image is refused.
        tv.setSelectedRange(NSRange(location: 0, length: 0))
        tv.vimFeed("J")
        #expect(tv.string == "top\n\(imgLine)\nbottom")
        // Click image -> normal mode; `r`, `gUU`, and `J` on image followed by text leave it intact.
        tv.mouseDown(with: click1)
        #expect(w.vim.mode == .normal)
        tv.vimFeed("rz")
        #expect(tv.string == "top\n\(imgLine)\nbottom")
        tv.vimFeed("gUU")
        #expect(tv.string == "top\n\(imgLine)\nbottom")
        tv.vimFeed("J")
        #expect(tv.string == "top\n\(imgLine)\nbottom")
        // `x` deletes the whole image and yanks it linewise so `p` restores it.
        tv.vimFeed("x")
        #expect(tv.string == "top\nbottom")
        tv.setSelectedRange(NSRange(location: 0, length: 0))
        tv.vimFeed("p")
        #expect(tv.string == "top\n\(imgLine)\nbottom")
        // `dd` on the line above an image works.
        tv.setSelectedRange(NSRange(location: 0, length: 0))
        tv.vimFeed("dd")
        #expect(tv.string == "\(imgLine)\nbottom")
        // `dd` on the last line after an image (no trailing newline) works.
        tv.setSelectedRange(NSRange(location: (imgLine as NSString).length + 1, length: 0))
        tv.vimFeed("dd")
        #expect(tv.string == imgLine)

        // `3J` across a blank line onto an image is refused (combined edits cannot join onto image).
        tv.apply(EditResult(edits: [TextEdit(range: NSRange(location: 0, length: (tv.string as NSString).length), replacement: "top\n\n\(imgLine)")],
                            selection: NSRange(location: 0, length: 0)))
        tv.vimFeed("3J")
        #expect(tv.string == "top\n\n\(imgLine)")

        // `gUU` with `ß` in alt text leaves the image reference intact.
        let altImg = "![straße](bento-image:\(hash))"
        tv.apply(EditResult(edits: [TextEdit(range: NSRange(location: 0, length: (tv.string as NSString).length), replacement: altImg)],
                            selection: NSRange(location: 0, length: 0)))
        tv.vimFeed("gUU")
        #expect(tv.string == altImg)
        tv.vimFeed("~")
        #expect(tv.string == altImg)

        // `x` on an image deletes it whole, `.` repeats `x` (single char) on the next text line,
        // and `"ax` stores the full image line in register `a`.
        tv.apply(EditResult(edits: [TextEdit(range: NSRange(location: 0, length: (tv.string as NSString).length), replacement: "\(imgLine)\nbottom\nkeep")],
                            selection: NSRange(location: 0, length: 0)))
        tv.vimFeed("x.")
        #expect(tv.string == "ottom\nkeep")
        tv.apply(EditResult(edits: [TextEdit(range: NSRange(location: 0, length: (tv.string as NSString).length), replacement: "\(imgLine)\nbottom")],
                            selection: NSRange(location: 0, length: 0)))
        tv.vimFeed("\"ax\"ap")
        #expect(tv.string == "bottom\n\(imgLine)")
    }
}
