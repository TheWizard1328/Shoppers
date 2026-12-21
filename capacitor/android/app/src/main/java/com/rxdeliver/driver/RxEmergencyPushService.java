package com.rxdeliver.driver;

import android.app.NotificationManager;
import android.util.Log;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * Handles emergency pushes when the WebView is minimised or swiped away.
 *
 * A backgrounded or killed WebView runs no JS, so the Capacitor push listener
 * (and therefore window.AndroidNative.raiseEmergencyAlarm) never runs — which is
 * why a minimised tablet stayed silent. This service receives the same FCM
 * message natively and posts the SILENT emergency card with a full-screen
 * intent, bringing the app up so its own siren is the only audible alert.
 *
 * Only messages whose data payload carries type=emergency are touched; every
 * other push is left to the Capacitor plugin's own service.
 */
public class RxEmergencyPushService extends FirebaseMessagingService {

    private static final String TAG = "RxEmergencyPush";

    @Override
    public void onMessageReceived(RemoteMessage message) {
        try {
            Map<String, String> data = message.getData();
            if (data == null || !"emergency".equals(data.get("type"))) {
                // ── EVERY NON-EMERGENCY PUSH MUST STILL REACH THE APP ────────
                // OWNER REPORT (Dec 21 2026): "Absolutely no push notifications
                // at all coming to me", while the server logged every FCM send as
                // accepted and the PWA still received its pushes.
                //
                // ROOT CAUSE: FCM resolves ONE com.google.firebase.MESSAGING_EVENT
                // service per app (ServiceStarter uses resolveService, not
                // queryIntentServices), and this class is the one it finds, so the
                // Capacitor plugin's MessagingService never ran. This method used
                // to `return` for anything that was not an emergency, which threw
                // away the plugin's pushNotificationReceived event: the WebView
                // never drew its card in the foreground, and data-only pushes
                // (chat messages, assigned stops) were dropped in EVERY state.
                // Emergency pushes are unchanged; everything else is handed to the
                // plugin exactly as if its own service had received it.
                try {
                    com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin.sendRemoteMessage(message);
                    Log.i(TAG, "forwarded non-emergency push to the Capacitor plugin");
                } catch (Throwable fwd) {
                    Log.e(TAG, "forward to push plugin failed: " + fwd.getMessage());
                }
                return;
            }

            String title = data.get("title");
            String body = data.get("body");
            if (message.getNotification() != null) {
                if (title == null) title = message.getNotification().getTitle();
                if (body == null) body = message.getNotification().getBody();
            }

            String status = EmergencyAlarmHelper.raise(getApplicationContext(), title, body);
            Log.i(TAG, "emergency raise: " + status);

            // Remove the plain OS-drawn duplicate card for the same push (the
            // payload also carries a notification block so a killed app always
            // shows something). Both cards are silent, so this only avoids two
            // stacked rows.
            try {
                String tag = data.get("tag");
                if (tag != null) {
                    NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                    if (nm != null) nm.cancel(tag, 0);
                }
            } catch (Throwable ignored) { /* cosmetic only */ }
        } catch (Throwable t) {
            Log.e(TAG, "onMessageReceived failed: " + t.getMessage());
        }
    }
}
