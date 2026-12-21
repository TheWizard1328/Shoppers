import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    // OWNER REPORT (Dec 20 2026): "add a slight buffer to the bottom of the iOS app
    // to account for the navigation gesture bar. It is preventing the user from using
    // the in app bottom nav buttons."
    //
    // WHY the web CSS could not do this on its own: .app-container reserved the bottom
    // with env(safe-area-inset-bottom), and the Capacitor WKWebView (contentInset
    // "never") reports that as 0, so the in-app bottom nav landed on the very last
    // pixel of the screen and the home indicator sat on top of its buttons. Android
    // never had this problem because MainActivity injects --native-safe-* into the
    // page; iOS had no equivalent. This is that equivalent.
    //
    // The value is the REAL safe-area inset measured by UIKit plus a small breathing
    // buffer, written into --native-safe-bottom (which src/index.css already folds
    // into --app-inset-bottom, so every bottom-anchored surface benefits, not just
    // the nav) and, for older published bundles whose .app-container still hardcodes
    // env(), into a style rule as well. Both are max()-free on purpose: the measured
    // inset is authoritative, so nothing can double up.
    private var insetRetries: [Double] = [0.5, 1.5, 3.0, 6.0, 10.0, 20.0]
    private let bufferPoints: CGFloat = 6

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = CAPBridgeViewController()
        window?.makeKeyAndVisible()

        // The page is a remote SPA, so the DOM appears well after this point and a
        // reload (update flow) replaces it. Re-applying is idempotent, so a handful
        // of retries over the first 20 seconds plus the lifecycle hooks below cover
        // every load without a timer that runs forever.
        for delay in insetRetries {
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

    private func applyBottomInset() {
        guard let root = window?.rootViewController as? CAPBridgeViewController,
              let webView = root.webView else { return }

        var inset = root.view.safeAreaInsets.bottom
        if inset <= 0 { inset = webView.safeAreaInsets.bottom }
        // Layout can report 0 before the view settles. Every iPhone that HAS a home
        // indicator is 800pt or taller in portrait; shorter screens (SE, 8) have a
        // home button and need no reserve at all.
        let screenHeight = window?.windowScene?.screen.bounds.height ?? 0
        if inset <= 0 && screenHeight >= 800 { inset = 34 }

        let bottom = inset > 0 ? inset + bufferPoints : 0
        let js = SceneDelegate.bottomInsetScript(bottom)
        DispatchQueue.main.async {
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func bottomInsetScript(_ bottom: CGFloat) -> String {
        let px = String(format: "%.1f", Double(bottom))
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
            // Fallback for bundles published before .app-container started reading
            // --app-inset-bottom: the same number, applied straight to the container.
            style.textContent =
              '.app-container{padding-bottom:' + px + ' !important;}' +
              '.app-container::after{height:' + px + ' !important;}' +
              '.ios-safe-area-bottom{padding-bottom:' + px + ' !important;}';
          } catch (e) {}
        })();
        """
    }
}
