// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import CoreAudio
import Foundation

public extension Notification.Name {
    /// The microphone Bento records from is another device now (picked in the
    /// menu, connected, unplugged, or the Mac's input moved while Bento follows
    /// it). Anything holding device-specific state must refresh.
    static let voiceMicrophoneChanged = Notification.Name("com.charles.bento.voice.microphone-changed")
}

/// Lists microphones and decides which one Bento records from.
///
/// The choice is Bento's own, not the Mac's input device. macOS moves its input
/// to headphones every time they connect, and recording from headphones' own
/// microphone puts them in call mode: music drops out, then plays in call
/// quality. A microphone picked here stays picked. While it isn't connected, or
/// if none was ever picked, Bento follows the Mac's input.
public enum AudioInputDevices {
    public struct Device: Identifiable, Equatable, Sendable {
        public let id: AudioDeviceID
        /// Survives reconnecting and restarting, unlike `id`.
        public let uid: String
        public let name: String
    }

    /// The microphone picked in Bento's menu. The name is kept so the menu can
    /// say what is missing while it isn't connected.
    public struct Choice: Equatable, Sendable {
        public let uid: String
        public let name: String
        public init(uid: String, name: String) { self.uid = uid; self.name = name }
    }

    private static let choiceUIDKey = "voiceMicrophoneUID"
    private static let choiceNameKey = "voiceMicrophoneName"

    /// Nil follows the Mac's input. Per Mac, so it is not part of settings sync.
    public static func choice(in defaults: UserDefaults = .standard) -> Choice? {
        guard let uid = defaults.string(forKey: choiceUIDKey), !uid.isEmpty else { return nil }
        return Choice(uid: uid, name: defaults.string(forKey: choiceNameKey) ?? "Chosen microphone")
    }

    public static func choose(_ choice: Choice?, in defaults: UserDefaults = .standard) {
        defaults.set(choice?.uid, forKey: choiceUIDKey)
        defaults.set(choice?.name, forKey: choiceNameKey)
        monitorQueue.async { noteMicrophone() }
    }

    /// The device to record from right now.
    public static func recordingID() -> AudioDeviceID? {
        recordingID(choice: choice(), connected: connectedMicrophone(uid:), macInput: currentDefaultID)
    }

    /// The rule on its own, so it can be tested without hardware.
    static func recordingID(choice: Choice?, connected: (String) -> AudioDeviceID?,
                            macInput: () -> AudioDeviceID?) -> AudioDeviceID? {
        choice.flatMap { connected($0.uid) } ?? macInput()
    }

    /// Name of whatever Bento will actually record from right now.
    public static func recordingName() -> String? { recordingID().flatMap(name(of:)) }

    private static func connectedMicrophone(uid: String) -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var cfUID = uid as CFString
        var id = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = withUnsafeMutablePointer(to: &cfUID) {
            AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address,
                                       UInt32(MemoryLayout<CFString>.size), $0, &size, &id)
        }
        guard status == noErr, id != kAudioObjectUnknown, isAlive(id), hasInputStreams(id) else { return nil }
        return id
    }

    public static func list() -> [Device] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else {
            return []
        }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else {
            return []
        }
        return ids.compactMap { id in
            guard hasInputStreams(id), let name = name(of: id), let uid = uid(of: id) else { return nil }
            return Device(id: id, uid: uid, name: name)
        }
    }

    private static let monitorQueue = DispatchQueue(label: "com.charles.bento.voice.audio.microphone", qos: .utility)
    /// On `monitorQueue`.
    nonisolated(unsafe) private static var lastRecordingID: AudioDeviceID?

    /// Signal, never poll: CoreAudio says when the Mac's input moves and when a
    /// device comes or goes. The device list matters because the chosen
    /// microphone can connect without the Mac's input moving at all.
    public static func startMonitoring() {
        monitorQueue.async {
            lastRecordingID = recordingID()
            for selector in [kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDevices] {
                var address = AudioObjectPropertyAddress(
                    mSelector: selector,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectAddPropertyListenerBlock(
                    AudioObjectID(kAudioObjectSystemObject), &address, monitorQueue
                ) { _, _ in noteMicrophone() }
            }
        }
    }

    /// On `monitorQueue`: CoreAudio can stall while a device connects.
    private static func noteMicrophone() {
        let current = recordingID()
        guard current != lastRecordingID else { return }
        lastRecordingID = current
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: .voiceMicrophoneChanged, object: nil)
        }
    }

    /// The Mac's own input device.
    public static func currentDefaultID() -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceID) == noErr,
              deviceID != 0 else {
            return nil
        }
        return deviceID
    }

    /// Name of the Mac's own input device.
    public static func currentDefaultName() -> String? {
        currentDefaultID().flatMap(name(of:))
    }

    private static func isAlive(_ id: AudioDeviceID) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsAlive,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var alive: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(id, &address, 0, nil, &size, &alive) == noErr && alive != 0
    }

    private static func hasInputStreams(_ id: AudioDeviceID) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreams,
            mScope: kAudioDevicePropertyScopeInput,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        return AudioObjectGetPropertyDataSize(id, &address, 0, nil, &size) == noErr && size > 0
    }

    private static func name(of id: AudioDeviceID) -> String? { string(kAudioObjectPropertyName, of: id) }
    private static func uid(of id: AudioDeviceID) -> String? { string(kAudioDevicePropertyDeviceUID, of: id) }

    private static func string(_ selector: AudioObjectPropertySelector, of id: AudioDeviceID) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr,
              let string = value?.takeRetainedValue() else {
            return nil
        }
        return string as String
    }
}
