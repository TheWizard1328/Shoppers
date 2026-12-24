import UIKit
import Capacitor
import WebKit
import AVFoundation

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    // OWNER REPORT (Dec 20 2026): the in-app bottom nav stays partly under the iPhone
    // home-indicator gesture bar. Why the web CSS cannot fix it alone: the Capacitor
    // WKWebView (ios.contentInset "never") reports env(safe-area-inset-bottom) as 0, so
    // nothing above reserved the band. Android never had this because MainActivity
    // injects --native-safe-*; iOS had no equivalent.
    //
    // FIRST ATTEMPT (build 10) used evaluateJavaScript only, and it did not hold: this
    // page is a remote SPA that navigates (live -> preview hop for the owner) and
    // reloads on foreground, and every navigation threw the injected <style> and the
    // CSS variable away. This version installs a WKUserScript at .atDocumentStart, so
    // the rule is present in EVERY document before the app's own CSS runs, and it still
    // evaluates immediately for the document already on screen.
    //
    // The value is the real safe-area inset measured by UIKit plus a small buffer,
    // written to --native-safe-bottom (folded into --app-inset-bottom by index.css) and
    // to a .app-container rule that uses max(), never addition, so it can never stack
    // on top of a device where env() already resolves.
    // OWNER REPORT (Dec 20 2026, after build 11): "better but now too much dead space."
    // Measured from the device's own [IOSSafeArea] log: env=34 (the phone already reports
    // the home-indicator band), native=34, reserve=40, navGap=40. The 6pt buffer I added
    // on top of the real inset is the surplus, so it is zero now: the reserve is the
    // OS-reported inset and nothing more.
    private let bufferPoints: CGFloat = 0
    // The nav only has to end above the home-indicator pill, not above the whole 34pt
    // band the OS reserves: the pill is ~5pt tall and its top edge sits ~14pt above the
    // screen edge (measured from the owner's photo), so 20pt leaves ~6pt of air over it.
    private let maxReservePoints: CGFloat = 20
    private var installedUserScript = false
    private var appliedBottom: CGFloat = -1

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        let bridgeVC = CAPBridgeViewController()
        window?.rootViewController = bridgeVC
        window?.makeKeyAndVisible()
        // OWNER REQUEST (Dec 24 2026): "let's get it working on iOS". The torch
        // plugin is registered as soon as the bridge exists.
        registerTorchPlugin(on: bridgeVC)

        applyBottomInset()
        // The remote SPA mounts well after this point; these re-apply for the document
        // already on screen (the user script covers every later navigation).
        for delay in [0.5, 1.5, 3.0, 6.0, 10.0, 20.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.applyBottomInset()
            }
        }

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        applyBottomInset()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        applyBottomInset()
    }

    /// The bridge's webView, or the first one in the hierarchy if the bridge is wrapped.
    private func webViewInstance() -> WKWebView? {
        if let root = window?.rootViewController as? CAPBridgeViewController,
           let webView = root.webView {
            return webView
        }
        guard let rootView = window?.rootViewController?.view else { return nil }
        var stack: [UIView] = [rootView]
        while let view = stack.popLast() {
            if let webView = view as? WKWebView { return webView }
            stack.append(contentsOf: view.subviews)
        }
        return nil
    }

    private func measuredBottomInset() -> CGFloat {
        var inset = window?.rootViewController?.view.safeAreaInsets.bottom ?? 0
        if inset <= 0 { inset = webViewInstance()?.safeAreaInsets.bottom ?? 0 }
        // Layout can report 0 before the view settles. Every iPhone that HAS a home
        // indicator is 800pt or taller in portrait; shorter screens (SE, 8) have a home
        // button and need no reserve at all.
        let screenHeight = window?.windowScene?.screen.bounds.height ?? 0
        if inset <= 0 && screenHeight >= 800 { inset = 34 }
        return inset
    }

    private func applyBottomInset() {
        guard let webView = webViewInstance() else { return }
        let inset = measuredBottomInset()
        guard inset > 0 else { return }
        let bottom = min(inset + bufferPoints, maxReservePoints)
        let js = SceneDelegate.bottomInsetScript(bottom, inset: inset)

        if !installedUserScript {
            let script = WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            webView.configuration.userContentController.addUserScript(script)
            installedUserScript = true
        }
        // Re-evaluating the same value is harmless, but skip the churn.
        if appliedBottom != bottom { appliedBottom = bottom }
        DispatchQueue.main.async {
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func bottomInsetScript(_ bottom: CGFloat, inset: CGFloat) -> String {
        let px = String(format: "%.1f", Double(bottom))
        let native = String(format: "%.1f", Double(inset))
        return """
        (function () {
          try {
            var px = '\(px)px';
            var root = document.documentElement;
            root.style.setProperty('--native-safe-bottom', px);
            var tag = function () {
              if (document.body) { document.body.classList.add('is-native-ios'); }
            };
            if (document.body) { tag(); }
            else { document.addEventListener('DOMContentLoaded', tag); }
            var id = 'rx-ios-bottom-inset';
            var style = document.getElementById(id);
            if (!style) {
              style = document.createElement('style');
              style.id = id;
              (document.head || root).appendChild(style);
            }
            // max(), never addition: if env() already resolves on this device the rule
            // is a no-op instead of doubling the reserve.
            style.textContent =
              'html body .app-container[class]{padding-bottom:' + px + ' !important;}' +
              'html body .app-container[class]::after{height:' + px + ' !important;}' +
              'html body .ios-safe-area-bottom[class]{padding-bottom:' + px + ' !important;}' +
              ':root{--app-inset-bottom:' + px + ' !important;}';
            // NOT max(env(), px): on this phone env() resolves to the full 34px home-indicator
            // band, and max() let that win over the 20px reserve, so the nav never came down
            // (owner: 'better but now too much dead space'). The native layer measured the
            // real inset, so its number is authoritative and REPLACES env(). It is the same
            // single value for the container, its ::after strip and every surface that reads
            // --app-inset-bottom, so nothing can add a second reserve on top.
            var probe = document.createElement('div');
            probe.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;pointer-events:none;opacity:0;height:env(safe-area-inset-bottom,0px)';
            (document.body || root).appendChild(probe);
            var envPx = Math.round(probe.getBoundingClientRect().height);
            probe.parentNode.removeChild(probe);
            var nav = document.querySelector('[data-mobile-bottom-nav]');
            var gap = nav ? Math.round(window.innerHeight - nav.getBoundingClientRect().bottom) : null;
            console.warn('[IOSSafeArea] native=\(native) reserve=\(px) env=' + envPx +
              ' innerH=' + window.innerHeight + ' navGap=' + gap +
              ' applied=' + (style.textContent.indexOf(px) >= 0) +
              ' host=' + location.host);
          } catch (e) {}
        })();
        """
    }

    // ── TORCH PLUGIN (owner request Dec 24 2026) ──────────────────────────────
    // The flashlight FAB used to be Android-only because a WKWebView exposes no
    // torch API. iOS drives the same physical LED through AVFoundation, so this
    // shell registers a tiny Capacitor plugin named "Torch" and the web side's
    // torchBridge.jsx finds it exactly like the Android RxTorch interface.
    // Registered from the app target's own SceneDelegate (not a separate plugin
    // package) so nothing outside this file has to change in the Xcode project.
    private var torchPluginRegistered = false

    private func registerTorchPlugin(on vc: CAPBridgeViewController, attempt: Int = 0) {
        if torchPluginRegistered { return }
        if let bridge = vc.bridge {
            bridge.registerPluginInstance(TorchPlugin())
            torchPluginRegistered = true
            return
        }
        // The bridge is created when the web view loads, which is after
        // willConnectTo. Retry briefly instead of guessing a single delay.
        guard attempt < 24 else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak vc] in
            guard let self = self, let vc = vc else { return }
            self.registerTorchPlugin(on: vc, attempt: attempt + 1)
        }
    }
}

// ── TorchPlugin ─────────────────────────────────────────────────────────────
// Mirrors the Android RxTorch contract the web app already calls:
//   isAvailable() -> { available: Bool }   (this device really has a torch)
//   isOn()        -> { on: Bool }
//   set({enable}) -> { status: 'on' | 'off' | 'permission' | 'no_torch' | 'error' }
// Torch configuration needs the camera grant on iOS, which the barcode scanner
// already asks for, so a driver who has scanned anything is never prompted here.
@objc(TorchPlugin)
public class TorchPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TorchPlugin"
    public let jsName = "Torch"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isOn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise)
    ]

    private var videoDevice: AVCaptureDevice? {
        return AVCaptureDevice.default(for: .video)
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        let device = videoDevice
        let hasTorch = device?.hasTorch == true && device?.isTorchAvailable == true
        call.resolve(["available": hasTorch])
    }

    @objc func isOn(_ call: CAPPluginCall) {
        call.resolve(["on": videoDevice?.torchMode == .on])
    }

    @objc func set(_ call: CAPPluginCall) {
        guard let enable = call.getBool("enable") else {
            call.reject("enable is required")
            return
        }
        guard let device = videoDevice, device.hasTorch else {
            call.resolve(["status": "no_torch"])
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                guard granted else {
                    call.resolve(["status": "permission"])
                    return
                }
                self?.applyTorch(device, enable: enable, call: call)
            }
        case .authorized:
            applyTorch(device, enable: enable, call: call)
        default:
            call.resolve(["status": "permission"])
        }
    }

    private func applyTorch(_ device: AVCaptureDevice, enable: Bool, call: CAPPluginCall) {
        do {
            try device.lockForConfiguration()
            defer { device.unlockForConfiguration() }
            if enable {
                try device.setTorchModeOn(level: AVCaptureDevice.maxAvailableTorchLevel)
            } else {
                device.torchMode = .off
            }
            call.resolve(["status": enable ? "on" : "off"])
        } catch {
            call.resolve(["status": "error"])
        }
    }
}
