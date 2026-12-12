import Cocoa
import WebKit
import CoreAudio

@available(macOS 15, *)
class Probe: NSObject, NSApplicationDelegate, WKScriptMessageHandler {
    var window: NSWindow!
    var webview: WKWebView!
    var tap = AudioObjectID(kAudioObjectUnknown)
    var device = AudioObjectID(kAudioObjectUnknown)
    var callback: AudioDeviceIOProcID?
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
        webview.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 90) { NSApp.terminate(nil) }
    }
    func check(_ status: OSStatus) throws {
        if status != noErr { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }
    func startCapture() throws {
        let key = "_gpuProcessIdentifier"
        guard webview.responds(to: NSSelectorFromString(key)),
              let pid = webview.value(forKey: key) as? Int32, pid > 0,
              let process = try AudioHardwareSystem.shared.processes.first(where: { try $0.pid == pid && $0.isRunningOutput })
        else { throw NSError(domain: "No matching WebKit audio process", code: 1) }
        let description = CATapDescription(monoMixdownOfProcesses: [process.id])
        description.isPrivate = true
        try check(AudioHardwareCreateProcessTap(description, &tap))
        let settings: [String: Any] = [
            kAudioAggregateDeviceNameKey: "TuneFree isolated test audio",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString]],
        ]
        try check(AudioHardwareCreateAggregateDevice(settings as CFDictionary, &device))
        let rate = try AudioHardwareDevice(id: device).nominalSampleRate
        let queue = DispatchQueue(label: "audio.capture")
        try check(AudioDeviceCreateIOProcIDWithBlock(&callback, device, nil) { _, input, _, _, _ in
            let buffer = input.pointee.mBuffers
            guard buffer.mNumberChannels == 1, let address = buffer.mData else { return }
            let wall = Date().timeIntervalSince1970
            let data = Data(bytes: address, count: Int(buffer.mDataByteSize))
            queue.async {
                self.pcm.write(data)
                self.audioLog.write(Data("{\"samples\":\(self.samples),\"rate\":\(rate),\"wall\":\(wall)}\n".utf8))
                self.samples += data.count / MemoryLayout<Float>.size
            }
        })
        try check(AudioDeviceStart(device, callback))
        print("Capturing isolated WebKit output at \(rate) Hz")
    }
    func applicationWillTerminate(_ notification: Notification) {
        if let callback {
            AudioDeviceStop(device, callback)
            AudioDeviceDestroyIOProcID(device, callback)
        }
        if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device) }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.body as? String == "capture" {
            do { try startCapture() } catch { print(error); NSApp.terminate(nil) }
            return
        }
        if let text = message.body as? String { output.write((text + "\n").data(using: .utf8)!); if text.contains("\"done\":true") { DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSApp.terminate(nil) } } }
    }
}
if #available(macOS 15, *) {
    let app = NSApplication.shared; app.setActivationPolicy(.regular); let probe = Probe(); app.delegate = probe; app.run()
} else { print("Isolated audio capture requires macOS 15 or later"); exit(1) }
