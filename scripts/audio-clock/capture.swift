import Cocoa
import WebKit
import ScreenCaptureKit
import CoreMedia

class Probe: NSObject, NSApplicationDelegate, WKScriptMessageHandler, SCStreamOutput {
    var window: NSWindow!
    var webview: WKWebView!
    var stream: SCStream?
    let output = FileHandle(forWritingAtPath: CommandLine.arguments[2])!
    let pcm = FileHandle(forWritingAtPath: CommandLine.arguments[2] + ".audio")!
    let audioLog = FileHandle(forWritingAtPath: CommandLine.arguments[2] + ".audio.jsonl")!
    var samples = 0
    func applicationDidFinishLaunching(_ notification: Notification) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.userContentController.add(self, name: "probe")
        if CommandLine.arguments.count > 3 {
            let script = try! String(contentsOfFile: CommandLine.arguments[3], encoding: .utf8)
            configuration.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        webview = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 500), configuration: configuration)
        window = NSWindow(contentRect: webview.frame, styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "TuneFree isolated audio clock measurement"
        window.contentView = webview; window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
        Task { @MainActor in
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let display = content.displays.first else { print("probe app not available"); NSApp.terminate(nil); return }
                let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
                let config = SCStreamConfiguration(); config.capturesAudio = true; config.sampleRate = 44100; config.channelCount = 2; config.excludesCurrentProcessAudio = false; config.width = 2; config.height = 2
                stream = SCStream(filter: filter, configuration: config, delegate: nil)
                try stream!.addStreamOutput(self, type: .audio, sampleHandlerQueue: DispatchQueue(label: "audio.capture"))
                try await stream!.startCapture()
                webview.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
            } catch { print(error); NSApp.terminate(nil) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 90) { NSApp.terminate(nil) }
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, let description = sampleBuffer.formatDescription, let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(description) else { return }
        var retained: CMBlockBuffer?
        let raw = UnsafeMutableRawPointer.allocate(byteCount: MemoryLayout<AudioBufferList>.size + MemoryLayout<AudioBuffer>.size, alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        let list = UnsafeMutableAudioBufferListPointer(raw.bindMemory(to: AudioBufferList.self, capacity: 1))
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sampleBuffer, bufferListSizeNeededOut: nil, bufferListOut: list.unsafeMutablePointer, bufferListSize: MemoryLayout<AudioBufferList>.size + MemoryLayout<AudioBuffer>.size, blockBufferAllocator: nil, blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: &retained)
        guard status == noErr, let data = list[0].mData else { return }
        let count = Int(list[0].mDataByteSize)
        pcm.write(Data(bytes: data, count: count))
        let line: [String: Any] = ["samples": samples, "bytes": count, "rate": asbd.pointee.mSampleRate, "flags": asbd.pointee.mFormatFlags, "channels": list[0].mNumberChannels, "wall": Date().timeIntervalSince1970, "pts": CMTimeGetSeconds(sampleBuffer.presentationTimeStamp)]
        if let json = try? JSONSerialization.data(withJSONObject: line) { audioLog.write(json); audioLog.write(Data([10])) }
        samples += count / 4
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if let text = message.body as? String { output.write((text + "\n").data(using: .utf8)!); if text.contains("\"done\":true") { DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSApp.terminate(nil) } } }
    }
}
let app = NSApplication.shared; app.setActivationPolicy(.regular); let probe = Probe(); app.delegate = probe; app.run()
