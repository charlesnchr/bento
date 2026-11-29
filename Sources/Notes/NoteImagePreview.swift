import AppKit
import BentoCore

/// Floating full-size viewer for note images (double-click, Space, or "View Full Size").
/// Supports Copy (`⌘C`), Save (`⌘S`), Open in Preview (`⌘O`), and stepping between
/// images in the same note (`←` / `→`).
final class NoteImagePreviewController: NSObject, NSWindowDelegate {
    var onCopy: ((String) -> Void)?
    var onSave: ((String) -> Void)?
    var onOpenExternally: ((String) -> Void)?
    var onClose: (() -> Void)?

    private let panel: ImagePreviewPanel
    private let background = ThemedBackgroundView(material: .hudWindow)
    private let tint = TintView()
    private let header = NSView()
    private let infoLabel = NSTextField(labelWithString: "")
    private let navStack = NSStackView()
    private let actionStack = NSStackView()
    private let prevButton: ClosureButton
    private let nextButton: ClosureButton
    private let copyButton: ClosureButton
    private let saveButton: ClosureButton
    private let openButton: ClosureButton
    private let imageView = ImagePreviewCanvas()
    private let placeholderLabel = NSTextField(labelWithString: "")

    private var hashes: [String] = []
    private var index = 0
    private var imageProvider: ((String) -> NSImage?)?
    private var dataProvider: ((String) -> Data?)?

    var isVisible: Bool { panel.isVisible }
    var window: NSWindow { panel }
    var currentHash: String? { hashes.indices.contains(index) ? hashes[index] : nil }

    override init() {
        panel = ImagePreviewPanel(contentRect: NSRect(x: 0, y: 0, width: 640, height: 480),
                                  styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
                                  backing: .buffered, defer: true)
        prevButton = ClosureButton(symbol: "chevron.left", help: "Previous Image  ←", pointSize: 13, weight: .medium) {}
        nextButton = ClosureButton(symbol: "chevron.right", help: "Next Image  →", pointSize: 13, weight: .medium) {}
        copyButton = ClosureButton(symbol: "doc.on.doc", help: "Copy Image  ⌘C", pointSize: 13, weight: .regular) {}
        saveButton = ClosureButton(symbol: "square.and.arrow.down", help: "Save Image…  ⌘S", pointSize: 13, weight: .regular) {}
        openButton = ClosureButton(symbol: "arrow.up.forward.app", help: "Open in Preview  ⌘O", pointSize: 13, weight: .regular) {}
        super.init()
        setUpPanel()
    }

    private func setUpPanel() {
        panel.title = "Image Preview"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.minSize = NSSize(width: 320, height: 240)
        panel.tabbingMode = .disallowed
        panel.delegate = self

        panel.onKeyAction = { [weak self] action in
            guard let self else { return }
            switch action {
            case .close: self.close()
            case .copy: if let h = self.currentHash { self.onCopy?(h) }
            case .save: if let h = self.currentHash { self.onSave?(h) }
            case .openExternally: if let h = self.currentHash { self.onOpenExternally?(h) }
            case .previous: self.step(-1)
            case .next: self.step(1)
            }
        }

        background.onChange = { [weak self] _ in self?.tint.needsDisplay = true }
        panel.contentView = background

        infoLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        infoLabel.textColor = .secondaryLabelColor
        infoLabel.alignment = .center
        infoLabel.lineBreakMode = .byTruncatingTail
        infoLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        placeholderLabel.font = .systemFont(ofSize: 13)
        placeholderLabel.textColor = .secondaryLabelColor
        placeholderLabel.alignment = .center
        placeholderLabel.isHidden = true

        prevButton.setHandler { [weak self] in self?.step(-1) }
        nextButton.setHandler { [weak self] in self?.step(1) }
        copyButton.setHandler { [weak self] in if let h = self?.currentHash { self?.onCopy?(h) } }
        saveButton.setHandler { [weak self] in if let h = self?.currentHash { self?.onSave?(h) } }
        openButton.setHandler { [weak self] in if let h = self?.currentHash { self?.onOpenExternally?(h) } }

        for b in [prevButton, nextButton, copyButton, saveButton, openButton] {
            b.widthAnchor.constraint(equalToConstant: 24).isActive = true
            b.heightAnchor.constraint(equalToConstant: 24).isActive = true
        }

        navStack.orientation = .horizontal
        navStack.spacing = 4
        navStack.addArrangedSubview(prevButton)
        navStack.addArrangedSubview(nextButton)

        actionStack.orientation = .horizontal
        actionStack.spacing = 8
        actionStack.addArrangedSubview(copyButton)
        actionStack.addArrangedSubview(saveButton)
        actionStack.addArrangedSubview(openButton)

        imageView.onDoubleClick = { [weak self] in self?.close() }

        let divider = HairlineView()
        for v in [tint, header, divider, imageView, placeholderLabel] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            background.effect.addSubview(v)
        }
        for v in [navStack, infoLabel, actionStack] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            header.addSubview(v)
        }

        let titlebar = max(28, panel.frame.height - panel.contentLayoutRect.height)
        NSLayoutConstraint.activate([
            tint.topAnchor.constraint(equalTo: background.topAnchor),
            tint.bottomAnchor.constraint(equalTo: background.bottomAnchor),
            tint.leadingAnchor.constraint(equalTo: background.leadingAnchor),
            tint.trailingAnchor.constraint(equalTo: background.trailingAnchor),

            header.topAnchor.constraint(equalTo: background.topAnchor),
            header.leadingAnchor.constraint(equalTo: background.leadingAnchor),
            header.trailingAnchor.constraint(equalTo: background.trailingAnchor),
            header.heightAnchor.constraint(equalToConstant: titlebar + 6),

            navStack.leadingAnchor.constraint(equalTo: header.leadingAnchor, constant: 78),
            navStack.centerYAnchor.constraint(equalTo: header.centerYAnchor),

            actionStack.trailingAnchor.constraint(equalTo: header.trailingAnchor, constant: -12),
            actionStack.centerYAnchor.constraint(equalTo: header.centerYAnchor),

            infoLabel.centerXAnchor.constraint(equalTo: header.centerXAnchor),
            infoLabel.centerYAnchor.constraint(equalTo: header.centerYAnchor),
            infoLabel.leadingAnchor.constraint(greaterThanOrEqualTo: navStack.trailingAnchor, constant: 8),
            infoLabel.trailingAnchor.constraint(lessThanOrEqualTo: actionStack.leadingAnchor, constant: -8),

            divider.topAnchor.constraint(equalTo: header.bottomAnchor),
            divider.leadingAnchor.constraint(equalTo: background.leadingAnchor),
            divider.trailingAnchor.constraint(equalTo: background.trailingAnchor),
            divider.heightAnchor.constraint(equalToConstant: 1),

            imageView.topAnchor.constraint(equalTo: divider.bottomAnchor, constant: 12),
            imageView.leadingAnchor.constraint(equalTo: background.leadingAnchor, constant: 12),
            imageView.trailingAnchor.constraint(equalTo: background.trailingAnchor, constant: -12),
            imageView.bottomAnchor.constraint(equalTo: background.bottomAnchor, constant: -12),

            placeholderLabel.centerXAnchor.constraint(equalTo: imageView.centerXAnchor),
            placeholderLabel.centerYAnchor.constraint(equalTo: imageView.centerYAnchor),
        ])
    }

    func show(hashes: [String], selectedIndex: Int, relativeTo parent: NSWindow,
              image: @escaping (String) -> NSImage?, data: @escaping (String) -> Data?) {
        guard !hashes.isEmpty else { return }
        self.hashes = hashes
        self.index = max(0, min(selectedIndex, hashes.count - 1))
        self.imageProvider = image
        self.dataProvider = data

        panel.level = parent.level
        panel.collectionBehavior = parent.collectionBehavior
        panel.sharingType = parent.sharingType
        panel.appearance = parent.appearance

        refresh(resizeToFit: true, screen: parent.screen ?? NSScreen.main)
        if panel.parent !== parent {
            panel.parent?.removeChildWindow(panel)
            parent.addChildWindow(panel, ordered: .above)
        }
        panel.makeKeyAndOrderFront(nil)
    }

    func refreshIfShowing(hash: String) {
        guard panel.isVisible, currentHash == hash else { return }
        refresh(resizeToFit: false, screen: panel.screen ?? NSScreen.main)
    }

    func close(notify: Bool = true) {
        guard panel.isVisible else {
            panel.parent?.removeChildWindow(panel)
            return
        }
        panel.parent?.removeChildWindow(panel)
        panel.orderOut(nil)
        if notify { onClose?() }
    }

    func step(_ delta: Int) {
        guard hashes.count > 1 else { return }
        let next = index + delta
        guard hashes.indices.contains(next) else { return }
        index = next
        refresh(resizeToFit: false, screen: panel.screen ?? NSScreen.main)
    }

    private func refresh(resizeToFit: Bool, screen: NSScreen?) {
        guard let hash = currentHash else { return }
        let img = imageProvider?(hash)
        let data = dataProvider?(hash)
        imageView.image = img
        placeholderLabel.stringValue = "Image not available"
        placeholderLabel.isHidden = img != nil

        let hasData = data != nil
        copyButton.isEnabled = hasData
        saveButton.isEnabled = hasData
        openButton.isEnabled = hasData

        let multi = hashes.count > 1
        navStack.isHidden = !multi
        prevButton.isEnabled = index > 0
        nextButton.isEnabled = index + 1 < hashes.count

        var parts: [String] = []
        if multi { parts.append("\(index + 1) / \(hashes.count)") }
        if let data, let px = NoteImage.pixelSize(data) {
            parts.append("\(px.width) × \(px.height)")
        } else if let img {
            parts.append("\(Int(img.size.width.rounded())) × \(Int(img.size.height.rounded()))")
        }
        if let data, let mime = NoteImage.mimeType(data) {
            parts.append(NoteImage.formatLabel(forMime: mime))
        }
        infoLabel.stringValue = parts.joined(separator: "  ·  ")

        if resizeToFit {
            let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            let chromeH: CGFloat = 34 + 24
            let chromeW: CGFloat = 24
            let maxW = max(panel.minSize.width, (vf.width * 0.82).rounded())
            let maxH = max(panel.minSize.height, (vf.height * 0.82).rounded())
            let targetSize: NSSize
            if let img, img.size.width > 0, img.size.height > 0 {
                let availW = maxW - chromeW, availH = maxH - chromeH
                let scale = min(1, min(availW / img.size.width, availH / img.size.height))
                let w = max(panel.minSize.width, (img.size.width * scale).rounded() + chromeW)
                let h = max(panel.minSize.height, (img.size.height * scale).rounded() + chromeH)
                targetSize = NSSize(width: min(maxW, w), height: min(maxH, h))
            } else {
                targetSize = NSSize(width: 480, height: 340)
            }
            let origin = NSPoint(x: (vf.midX - targetSize.width / 2).rounded(),
                                 y: (vf.midY - targetSize.height / 2).rounded())
            panel.setFrame(NSRect(origin: origin, size: targetSize), display: true)
        }
    }

    func windowWillClose(_ notification: Notification) {
        panel.parent?.removeChildWindow(panel)
        onClose?()
    }
}

private final class ImagePreviewPanel: NSPanel {
    enum KeyAction { case close, copy, save, openExternally, previous, next }
    var onKeyAction: ((KeyAction) -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onKeyAction?(.close)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .control, .option, .shift])
        if mods == .command, let ch = event.charactersIgnoringModifiers?.lowercased() {
            switch ch {
            case "w": onKeyAction?(.close); return true
            case "c": onKeyAction?(.copy); return true
            case "s": onKeyAction?(.save); return true
            case "o": onKeyAction?(.openExternally); return true
            default: break
            }
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        let mods = event.modifierFlags.intersection([.command, .control, .option])
        if mods.isEmpty {
            switch event.keyCode {
            case 53, 49: // Escape, Space
                onKeyAction?(.close)
                return
            case 123: // Left arrow
                onKeyAction?(.previous)
                return
            case 124: // Right arrow
                onKeyAction?(.next)
                return
            default:
                break
            }
        }
        super.keyDown(with: event)
    }
}

private final class ImagePreviewCanvas: NSView {
    var onDoubleClick: (() -> Void)?
    var image: NSImage? { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        guard let image, image.size.width > 0, image.size.height > 0 else { return }
        let scale = min(1, min(bounds.width / image.size.width, bounds.height / image.size.height))
        let w = (image.size.width * scale).rounded()
        let h = (image.size.height * scale).rounded()
        let rect = NSRect(x: ((bounds.width - w) / 2).rounded(), y: ((bounds.height - h) / 2).rounded(), width: w, height: h)
        NSGraphicsContext.saveGraphicsState()
        let clip = NSBezierPath(roundedRect: rect, xRadius: 6, yRadius: 6)
        clip.addClip()
        image.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: false, hints: [.interpolation: NSImageInterpolation.high])
        NSGraphicsContext.restoreGraphicsState()
        NSColor.labelColor.withAlphaComponent(0.10).setStroke()
        let border = NSBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), xRadius: 6, yRadius: 6)
        border.lineWidth = 1
        border.stroke()
    }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount >= 2 {
            onDoubleClick?()
            return
        }
        super.mouseDown(with: event)
    }
}
