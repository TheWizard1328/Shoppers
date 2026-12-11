package com.rxdeliver.driver;

import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.Manifest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.content.ContentValues;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import com.rxdeliver.driver.BuildConfig;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.JSExport;
import com.getcapacitor.PluginHandle;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import java.io.File;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.ArrayList;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private long activeDownloadId = -1;
    private BroadcastReceiver downloadCompleteReceiver = null;
    private Handler pollHandler = null;
    private Runnable pollRunnable = null;

    // Request code for Square POS startActivityForResult(). Square's POS API
    // requires this call pattern (see launchSquareIntent below) — the actual
    // result extras aren't consumed here because the web app receives the
    // transaction outcome via the WEB_CALLBACK_URI deep link instead, but
    // Android still requires an onActivityResult override to complete the
    // same-task contract Square validates against.
    private static final int SQUARE_POS_REQUEST_CODE = 7284;

    // Timestamp of the most recent CHARGE (payment) launch to Square POS. Used by
    // onActivityResult()'s fallback heuristic: Square's "Unexpected developer error"
    // dialog (wrong-launch-mechanism error) returns control to us almost immediately
    // after the driver taps OK — much faster than a real payment flow (entering card
    // info, tapping through screens) or even a deliberate manual cancel. If the result
    // comes back within FALLBACK_WINDOW_MS of a CHARGE launch, we treat it as a failed
    // payload launch and auto-retry with a bare (no-payload) launch so the driver isn't
    // stuck — this is the safety net on top of the primary startActivityForResult fix.
    private long lastSquareChargeLaunchAtMs = 0;
    private static final long FALLBACK_WINDOW_MS = 4000;

    // ── Proximity auto-foreground (isNextDelivery approach trigger) ──────────
    // The web app's proximityForegroundTrigger module calls
    // window.AndroidNative.bringToFront() when the driver enters the approach
    // radius of their flagged next stop while the app is backgrounded. Strategy:
    //   1. If the app is already in the foreground → no-op.
    //   2. If SYSTEM_ALERT_WINDOW ("Display over other apps") is granted →
    //      directly relaunch MainActivity (BAL exemption for SAW apps — true
    //      auto-foreground, works with the screen on and device unlocked).
    //   3. Otherwise post a full-screen-intent notification: launches the app
    //      full-screen over the lock screen when the screen is off, and shows a
    //      high-priority heads-up banner when the screen is on.
    public static final String PROXIMITY_LAUNCH_EXTRA = "rx_proximity_launch";
    private static final String PROXIMITY_CHANNEL_ID = "proximity_foreground";
    // OWNER REQUEST (Oct 26 2026): per-event notification channels so Android
    // settings can assign each event type its own sound/vibration. The FCM
    // android.notification.channel_id in sendPushNotification targets these.
    private static final String SQUARE_TOPUP_CHANNEL_ID = "square_topup";
    private static final String STOPS_ASSIGNED_CHANNEL_ID = "stops_assigned";
    // Payroll confirmation + arrears pushes get their own Android category so a
    // driver can mute payroll separately from stops/chat (owner request Dec 2 2026).
    private static final String PAYROLL_CHANNEL_ID = "payroll";
    // EMERGENCY (owner request Nov 14 2026): a dedicated channel whose sound is
    // routed to the ALARM audio stream, so a RxDeliver emergency is audible even
    // with the ringer on silent or vibrate. FCM pushes target this id from
    // sendPushNotification(channel: 'rx_emergency').
    // v2 = SILENT channel (owner report Nov 14 2026: "2 separate alerts playing
    // over the speaker"). Android channels are immutable once created, so the
    // loud v1 ("rx_emergency") is deleted below and this silent id used instead:
    // the ONLY audible emergency sound is the in-app siren, and the notification
    // is a muted card that brings the app up so that siren can start.
    private static final String EMERGENCY_CHANNEL_ID = "rx_emergency_v2";
    private static final String EMERGENCY_CHANNEL_ID_LEGACY = "rx_emergency";
    private static final int EMERGENCY_NOTIFICATION_ID = 4712;
    private static final int PROXIMITY_NOTIFICATION_ID = 4711;
    private boolean activityResumed = false;

    // ── Hey Doc native microphone (WebView lacks webkitSpeechRecognition) ──
    // The Android WebView does NOT implement the Web Speech API, so the JS
    // voice hook falls back to window.AndroidNative.startVoiceRecognition()
    // when window.SpeechRecognition is absent. Results are pushed into the
    // WebView as window.__nativeSpeech.onResult(text, isFinal) / onError(code)
    // calls, and the JS shim maps them into the web SpeechRecognition event
    // shapes the hook already consumes.
    private SpeechRecognizer nativeRecognizer = null;
    private static final int RECORD_AUDIO_REQUEST = 4715;

    // ── Flashlight / torch bridge (owner request Nov 10 2026) ────────────────
    // The WebView has no torch API and a PWA cannot hold a CameraManager torch
    // at all, so the FAB only ships on the APK. CameraManager.setTorchMode()
    // toggles the back camera's flash unit directly: no preview stream, no
    // camera lock, so the GPS foreground service and the map keep running.
    private static final int TORCH_CAMERA_REQUEST = 4717;
    private boolean pendingTorchEnable = false;
    private boolean torchOn = false;
    private CameraManager torchCameraManager = null;
    private String torchCameraId = null;

    private CameraManager getTorchCameraManager() {
        if (torchCameraManager == null) {
            torchCameraManager = (CameraManager) getSystemService(Context.CAMERA_SERVICE);
        }
        return torchCameraManager;
    }

    // Back camera only: on dual/triple camera phones the front flash (if any)
    // is not what a driver pointing the phone at a doorway wants.
    private String resolveTorchCameraId() {
        if (torchCameraId != null) return torchCameraId;
        try {
            CameraManager cm = getTorchCameraManager();
            if (cm == null) return null;
            for (String id : cm.getCameraIdList()) {
                CameraCharacteristics ch = cm.getCameraCharacteristics(id);
                Boolean flash = ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
                Integer facing = ch.get(CameraCharacteristics.LENS_FACING);
                if (Boolean.TRUE.equals(flash)
                        && (facing == null || facing == CameraCharacteristics.LENS_FACING_BACK)) {
                    torchCameraId = id;
                    break;
                }
            }
        } catch (Throwable t) {
            t.printStackTrace();
        }
        return torchCameraId;
    }

    public class TorchInterface {
        @JavascriptInterface
        public boolean isAvailable() {
            return resolveTorchCameraId() != null;
        }

        @JavascriptInterface
        public boolean isOn() {
            return torchOn;
        }

        // Returns: "on" | "off" | "permission" | "no_torch" | "error".
        // "permission" means the CAMERA grant is missing and was just requested;
        // the torch turns on automatically in onRequestPermissionsResult.
        @JavascriptInterface
        public String set(final boolean enable) {
            try {
                String id = resolveTorchCameraId();
                if (id == null) return "no_torch";
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                        != PackageManager.PERMISSION_GRANTED) {
                    pendingTorchEnable = enable;
                    runOnUiThread(() -> {
                        try {
                            requestPermissions(new String[]{Manifest.permission.CAMERA},
                                    TORCH_CAMERA_REQUEST);
                        } catch (Throwable t) {
                            t.printStackTrace();
                        }
                    });
                    return "permission";
                }
                getTorchCameraManager().setTorchMode(id, enable);
                torchOn = enable;
                return enable ? "on" : "off";
            } catch (Throwable t) {
                t.printStackTrace();
                return "error";
            }
        }
    }

    // Never leave the light burning: backgrounding the app releases the torch.
    @Override
    public void onStop() {
        super.onStop();
        try {
            if (torchOn) {
                String id = resolveTorchCameraId();
                if (id != null) getTorchCameraManager().setTorchMode(id, false);
            }
        } catch (Throwable ignored) {}
        torchOn = false;
    }

    // JavaScript interface for direct APK download from web app.
    // Bypasses the WebView DownloadListener entirely, which can be
    // unreliable on some devices (Samsung battery optimization kills
    // the DownloadManager service, WebView caching prevents the
    // DownloadListener from firing, etc.).
    public class NativeDownloadInterface {
        /**
         * window.AndroidNative.raiseEmergencyAlarm(title, message) — posts a
         * full-screen alarm notification on the rx_emergency channel (see the
         * delegate on MainActivity). Used when an emergency arrives while the
         * WebView has no live JS.
         */
        @JavascriptInterface
        public String raiseEmergencyAlarm(String title, String message) {
            return MainActivity.this.raiseEmergencyAlarm(title, message);
        }

        // Update channel for the JS layer: "playstore" builds must NEVER use the
        // in-app APK self-updater (Play policy) — updates come from Google Play.
        // Sideload (debug) builds keep the green/blue arrow updater.
        @JavascriptInterface
        public String getBuildChannel() {
            try {
                return BuildConfig.PLAY_STORE_BUILD ? "playstore" : "sideload";
            } catch (Throwable t) {
                return "sideload";
            }
        }

        @JavascriptInterface
        public void downloadApk(String url) {
            runOnUiThread(() -> startApkDownload(url, "RxDeliver WebView"));
        }

        /**
         * OWNER REPORT (Nov 5 2026): "those transparent header and footer in the
         * APK ... in dark mode it's working great ... but in light mode I'm
         * unable to see anything."
         *
         * The transparent bars keep the app's own pixels behind them, so the
         * icon contrast must follow the APP's theme, not the OS night mode that
         * onCreate() reads. With the app forced to Light on a Dark phone the
         * status/nav icons stayed WHITE over a white app bar — invisible.
         * The web layer calls this on every theme change (and on resume), so the
         * appearance always matches what is actually painted behind the bars.
         */
        @JavascriptInterface
        public void setSystemBarTheme(final boolean isDark) {
            runOnUiThread(() -> {
                try {
                    WindowInsetsControllerCompat c = WindowCompat.getInsetsController(
                        getWindow(), getWindow().getDecorView());
                    if (c == null) return;
                    c.setAppearanceLightStatusBars(!isDark);
                    c.setAppearanceLightNavigationBars(!isDark);
                } catch (Exception e) {
                    e.printStackTrace();
                }
            });
        }

        @JavascriptInterface
        public boolean isNative() {
            return true;
        }

        // ── Hey Doc voice bridge ─────────────────────────────────────────
        @JavascriptInterface
        public boolean hasNativeSpeech() {
            return true;
        }

        @JavascriptInterface
        public void startVoiceRecognition() {
            final MainActivity self = MainActivity.this;
            self.runOnUiThread(() -> {
                try {
                    if (!SpeechRecognizer.isRecognitionAvailable(self)) {
                        evalSpeechCb("onError", "'service-not-allowed'");
                        evalSpeechCb("onEnd", "");
                        return;
                    }
                    if (ContextCompat.checkSelfPermission(self, Manifest.permission.RECORD_AUDIO)
                            != PackageManager.PERMISSION_GRANTED) {
                        // Runtime grant flow: onRequestPermissionsResult starts
                        // the recognizer when granted, errors the web side when denied.
                        self.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO},
                                RECORD_AUDIO_REQUEST);
                        return;
                    }
                    startNativeRecognizer();
                } catch (Exception e) {
                    evalSpeechCb("onError", "'aborted'");
                    evalSpeechCb("onEnd", "");
                }
            });
        }

        // ── Silent always-listening gate (owner request, 10 Dec 2026) ────
        // Android plays its OWN ding on every SpeechRecognizer start and stop,
        // so a recognizer restarted on every silence bleeps all day and the mic
        // flaps off and on. Instead the mic stays open on an AudioRecord energy
        // gate and the recognizer is only created when someone actually speaks.
        // The web side owns the wake word and the command state: this fires
        // onStandbySpeech, JS opens the session, and JS re-arms the gate after.
        @JavascriptInterface
        public boolean isVoiceStandbyAvailable() {
            return true;
        }

        @JavascriptInterface
        public void startVoiceStandby() {
            final MainActivity self = MainActivity.this;
            self.runOnUiThread(() -> {
                try {
                    if (ContextCompat.checkSelfPermission(self, Manifest.permission.RECORD_AUDIO)
                            != PackageManager.PERMISSION_GRANTED) {
                        self.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO},
                                RECORD_AUDIO_REQUEST);
                        return;
                    }
                    startStandbyGate();
                } catch (Throwable ignored) {}
            });
        }

        @JavascriptInterface
        public void stopVoiceStandby() {
            final MainActivity self = MainActivity.this;
            self.runOnUiThread(MainActivity.this::releaseStandbyGate);
        }

        @JavascriptInterface
        public void stopVoiceRecognition() {
            final MainActivity self = MainActivity.this;
            self.runOnUiThread(() -> {
                try {
                    if (nativeRecognizer != null) {
                        nativeRecognizer.stopListening();
                    }
                } catch (Exception ignored) {}
            });
        }

        // Web app polls this to check download status without relying on BroadcastReceiver
        @JavascriptInterface
        public String getDownloadStatus() {
            if (activeDownloadId < 0) {
                return "{\"status\":\"idle\"}";
            }
            try {
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                Cursor cursor = dm.query(new DownloadManager.Query().setFilterById(activeDownloadId));
                if (cursor != null && cursor.moveToFirst()) {
                    int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                    long totalBytes = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
                    long downloadedBytes = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
                    int progress = totalBytes > 0 ? (int) (downloadedBytes * 100 / totalBytes) : 0;
                    String localUri = "";
                    if (status == DownloadManager.STATUS_SUCCESSFUL) {
                        localUri = cursor.getString(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI));
                    }
                    String statusStr;
                    switch (status) {
                        case DownloadManager.STATUS_PENDING: statusStr = "pending"; break;
                        case DownloadManager.STATUS_RUNNING: statusStr = "running"; break;
                        case DownloadManager.STATUS_SUCCESSFUL: statusStr = "success"; break;
                        case DownloadManager.STATUS_FAILED:
                            int reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                            statusStr = "failed";
                            cursor.close();
                            activeDownloadId = -1;
                            return "{\"status\":\"failed\",\"reason\":\"" + downloadErrorReason(reason) + "\"}";
                        default: statusStr = "unknown"; break;
                    }
                    cursor.close();
                    return "{\"status\":\"" + statusStr + "\",\"progress\":" + progress + "\",\"uri\":\"" + localUri + "\"}";
                }
                if (cursor != null) cursor.close();
            } catch (Exception e) {
                // ignore
            }
            return "{\"status\":\"idle\"}";
        }

        // Web app calls this to open the downloaded APK for installation
        @JavascriptInterface
        public void openDownloadedApk(String uri) {
            runOnUiThread(() -> {
                try {
                    Uri installableUri = resolveInstallableUri(uri);
                    Intent installIntent = new Intent(Intent.ACTION_VIEW);
                    installIntent.setDataAndType(installableUri, "application/vnd.android.package-archive");
                    installIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivity(installIntent);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Unable to open APK: " + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            });
        }

        // ── Square POS native intent launcher ──────────────────────────────────
        // Capacitor's WebView doesn't implement onCreateWindow, so window.open()
        // silently fails for intent:// URLs. And Bridge.launchIntent() uses
        // Intent.ACTION_VIEW with the raw URI instead of Intent.parseUri(), so
        // even anchor-click navigation doesn't properly parse intent:// URIs.
        //
        // This method receives the full intent:// URI string from JS, parses it
        // with Intent.parseUri() (which correctly extracts action, package, extras),
        // and launches it with the mechanism Square's own POS API requires per its
        // OWN error dialog: "Point of Sale API must be started with
        // startActivityForResult() in the same task."
        //
        //   • CHARGE (payment): startActivityForResult() WITHOUT FLAG_ACTIVITY_NEW_TASK.
        //     This is the exact contract Square validates — confirmed directly by their
        //     error message when it's violated.
        //
        //   • MAIN (bare launch): startActivity() with no flags. No result is expected
        //     for a bare open, and startActivityForResult() here causes an immediate
        //     RESULT_CANCELED bounce-back since MAIN doesn't "return a result."
        @JavascriptInterface
        public boolean launchSquareIntent(String intentUrl) {
            try {
                Intent intent = Intent.parseUri(intentUrl, Intent.URI_INTENT_SCHEME);
                String action = intent.getAction();
                boolean isCharge = "com.squareup.pos.action.CHARGE".equals(action);
                runOnUiThread(() -> {
                    try {
                        if (isCharge) {
                            lastSquareChargeLaunchAtMs = System.currentTimeMillis();
                            startActivityForResult(intent, SQUARE_POS_REQUEST_CODE);
                        } else {
                            startActivity(intent);
                        }
                    } catch (Exception e) {
                        // Launch itself threw (e.g. Square POS not installed) — try Play Store,
                        // and if this was a CHARGE attempt, also fall back to a bare launch so
                        // the driver at least gets Square open to select their location.
                        if (isCharge) {
                            launchBareSquarePOS();
                        } else {
                            try {
                                Intent playStoreIntent = new Intent(Intent.ACTION_VIEW,
                                    Uri.parse("market://details?id=com.squareup"));
                                playStoreIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                startActivity(playStoreIntent);
                            } catch (Exception e2) {
                                Toast.makeText(MainActivity.this,
                                    "Square POS app not installed", Toast.LENGTH_LONG).show();
                            }
                        }
                    }
                });
                return true;
            } catch (Exception e) {
                Toast.makeText(MainActivity.this,
                    "Unable to launch Square POS: " + e.getMessage(), Toast.LENGTH_LONG).show();
                return false;
            }
        }



        // ── Proximity auto-foreground bridge ─────────────────────────────
        // Called by the web app's proximityForegroundTrigger module when the
        // driver approaches their isNextDelivery stop while the app is
        // backgrounded. Returns a short status string for JS diagnostics:
        //   already_foreground | launched_direct | notified_fullscreen |
        //   notified_heads_up | error:<msg>
        @JavascriptInterface
        public String bringToFront(String title, String message) {
            try {
                if (activityResumed) {
                    return "already_foreground";
                }

                // Strategy 1: direct launch — allowed while backgrounded ONLY
                // when the user has granted "Display over other apps"
                // (SYSTEM_ALERT_WINDOW is an official BAL exemption).
                if (Settings.canDrawOverlays(MainActivity.this)) {
                    runOnUiThread(() -> {
                        try {
                            startActivity(buildProximityLaunchIntent());
                        } catch (Exception e) {
                            android.util.Log.w("RxDeliver", "Proximity direct launch failed: " + e.getMessage());
                        }
                    });
                    return "launched_direct";
                }

                // Strategy 2: full-screen-intent notification (alarm/call style).
                ensureProximityChannel();
                PendingIntent launchPI = PendingIntent.getActivity(
                    MainActivity.this,
                    PROXIMITY_NOTIFICATION_ID,
                    buildProximityLaunchIntent(),
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );

                String safeTitle = (title == null || title.isEmpty()) ? "Approaching your next stop" : title;
                String safeMessage = (message == null || message.isEmpty())
                    ? "You are close to your next delivery — tap to open RxDeliver" : message;

                NotificationCompat.Builder builder = new NotificationCompat.Builder(MainActivity.this, PROXIMITY_CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_notify)
                    .setContentTitle(safeTitle)
                    .setContentText(safeMessage)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
                    .setAutoCancel(true)
                    .setOnlyAlertOnce(true)
                    .setContentIntent(launchPI)
                    .setFullScreenIntent(launchPI, true);

                boolean canFsi = true;
                if (Build.VERSION.SDK_INT >= 29) {
                    NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                    canFsi = nm != null && nm.canUseFullScreenIntent();
                }

                try {
                    NotificationManagerCompat.from(MainActivity.this)
                        .notify(PROXIMITY_NOTIFICATION_ID, builder.build());
                } catch (SecurityException se) {
                    // POST_NOTIFICATIONS runtime permission not granted on 13+
                    android.util.Log.w("RxDeliver", "Proximity notify blocked (no notification permission): " + se.getMessage());
                    return "error:no_notification_permission";
                }

                return canFsi ? "notified_fullscreen" : "notified_heads_up";
            } catch (Exception e) {
                android.util.Log.e("RxDeliver", "bringToFront failed: " + e.getMessage());
                return "error:" + e.getMessage();
            }
        }

        // Whether the user granted "Display over other apps" (required for
        // true auto-foreground with the screen ON; without it we fall back to
        // the full-screen-intent notification).
        @JavascriptInterface
        public boolean hasOverlayPermission() {
            try {
                return Settings.canDrawOverlays(MainActivity.this);
            } catch (Exception e) {
                return false;
            }
        }

        // Opens the system "Display over other apps" settings page for this app.
        // The user must toggle it manually — Android will not show a runtime
        // dialog for this special access permission.
        @JavascriptInterface
        public void requestOverlayPermission() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + getPackageName()));
                    intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this,
                        "Unable to open overlay settings: " + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            });
        }

        // JS can check this to skip unnecessary trigger calls.
        @JavascriptInterface
        public boolean isAppInForeground() {
            return activityResumed;
        }

        // ── Generic file saver for web-generated documents ──────────────
        // jsPDF's doc.save() triggers a synthetic <a download> click on a
        // blob: URL. Android's WebView hands blob: URLs to the DownloadListener,
        // and DownloadManager.Request() throws IllegalArgumentException
        // ("Can only download HTTP/HTTPS URIs: blob:...") for non-http(s)
        // schemes — that was the root cause of the Driver Payroll PDF
        // "Download failed to start" error. Capacitor's WebView also has no
        // navigator.share, so the Web Share fallback used on mobile browsers
        // is unavailable here. This method receives the file as base64
        // (payroll PDFs are a few hundred KB — well within bridge limits)
        // and writes it directly into the public Downloads folder via
        // MediaStore, no download listener involved.
        //
        // Returns JSON for JS: {"success":true,"uri":"..."} or
        // {"success":false,"error":"..."}. Runs on the JS bridge thread,
        // which makes the synchronous return value reliable.
        @JavascriptInterface
        public String saveBase64File(String base64Data, String fileName, String mimeType) {
            try {
                // Defensive: strip path separators using LITERAL replacement.
                // The old character-class regex threw PatternSyntaxException
                // ("Missing closing bracket") because the backslash escaped
                // the closing bracket — breaking EVERY saveBase64File call.
                String safeName = (fileName == null || fileName.isEmpty())
                    ? "document.pdf" : fileName;
                safeName = safeName.replace("/", "_").replace("\\", "_");
                String safeMime = (mimeType == null || mimeType.isEmpty())
                    ? "application/octet-stream" : mimeType;

                byte[] data = android.util.Base64.decode(base64Data, android.util.Base64.DEFAULT);
                if (data == null || data.length == 0) {
                    return new org.json.JSONObject().put("success", false).put("error", "empty payload").toString();
                }

                Uri savedUri;
                if (Build.VERSION.SDK_INT >= 29) {
                    // Scoped storage: write through MediaStore Downloads
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                    Uri itemUri = getContentResolver().insert(collection, values);
                    if (itemUri == null) {
                        return new org.json.JSONObject().put("success", false).put("error", "MediaStore insert failed").toString();
                    }
                    try (OutputStream os = getContentResolver().openOutputStream(itemUri)) {
                        if (os == null) {
                            return new org.json.JSONObject().put("success", false).put("error", "openOutputStream failed").toString();
                        }
                        os.write(data);
                        os.flush();
                    }
                    // Publish: make the file visible to the user and other apps
                    ContentValues doneValues = new ContentValues();
                    doneValues.put(MediaStore.Downloads.IS_PENDING, 0);
                    getContentResolver().update(itemUri, doneValues, null, null);
                    savedUri = itemUri;
                } else {
                    // Legacy (API < 29): write straight to the public Downloads dir
                    File downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!downloadsDir.exists()) downloadsDir.mkdirs();
                    File outFile = new File(downloadsDir, safeName);
                    java.io.FileOutputStream fos = new java.io.FileOutputStream(outFile);
                    try { fos.write(data); fos.flush(); } finally { fos.close(); }
                    savedUri = Uri.fromFile(outFile);
                }

                final String toastMsg = "Saved to Downloads: " + safeName;
                runOnUiThread(() -> Toast.makeText(MainActivity.this, toastMsg, Toast.LENGTH_LONG).show());
                return new org.json.JSONObject().put("success", true).put("uri", savedUri.toString()).toString();
            } catch (Exception e) {
                android.util.Log.e("RxDeliver", "saveBase64File failed: " + e.getMessage());
                return safeJsonError(String.valueOf(e.getMessage()));
            }
        }

        // Open a previously-saved file (e.g. a payroll PDF from MediaStore
        // Downloads) in the user's default viewer app via ACTION_VIEW.
        // Returns {"success":true} or {"success":false,"error":"..."} so the
        // JS side can surface a friendly message (e.g. no PDF viewer installed).
        @JavascriptInterface
        public String openSavedFile(String uriString, String mimeType) {
            try {
                if (uriString == null || uriString.isEmpty()) {
                    return safeJsonError("missing file uri");
                }
                Uri uri = Uri.parse(uriString);
                String type = (mimeType == null || mimeType.isEmpty()) ? "application/pdf" : mimeType;
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, type);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    startActivity(intent);
                    return new org.json.JSONObject().put("success", true).toString();
                } catch (android.content.ActivityNotFoundException e) {
                    return safeJsonError("no app can open this file type");
                }
            } catch (Exception e) {
                return safeJsonError(String.valueOf(e.getMessage()));
            }
        }

        // org.json's put() throws checked JSONException, which the catch block
        // above cannot cover for its own body — build all error responses here.
        private static String safeJsonError(String message) {
            try {
                return new org.json.JSONObject()
                    .put("success", false)
                    .put("error", (message == null || message.isEmpty()) ? "unknown error" : message)
                    .toString();
            } catch (Exception ignored) {
                return "{\"success\":false,\"error\":\"unknown error\"}";
            }
        }
    }

    // Since Android 7.0 (API 24), passing a raw file:// URI to another app's
    // Intent (e.g. the Package Installer) throws FileUriExposedException —
    // this was the actual root cause of "Unable to open APK: file://..." on
    // both the web banner's "Open & Install" button AND the native dialog's
    // "Open" button. DownloadManager's COLUMN_LOCAL_URI returns a file:// URI,
    // so it must be re-resolved through the FileProvider (declared in
    // AndroidManifest.xml with authority "${applicationId}.fileprovider") to
    // get an installable content:// URI with a granted read permission.
    private Uri resolveInstallableUri(String rawUri) {
        Uri parsed = Uri.parse(rawUri);
        if ("content".equals(parsed.getScheme())) {
            // Already a content:// URI (some OEMs/API levels return this directly) — use as-is.
            return parsed;
        }
        String path = parsed.getPath();
        if (path == null) path = rawUri; // fallback: treat the raw string as a filesystem path
        File apkFile = new File(path);
        return FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apkFile);
    }

    // ── Hey Doc native recognizer helpers (main thread only) ────────────
    // (stray @Override removed — evalSpeechCb is a plain private helper and
    // the annotation broke :app:compileDebugJavaWithJavac on every APK build
    // since it was added, which is why the APK froze at build 334)
    private void evalSpeechCb(String fn, String argLiteral) {
        try {
            WebView wv = this.bridge != null ? this.bridge.getWebView() : null;
            if (wv == null) return;
            final String js = "window.__nativeSpeech && window.__nativeSpeech." + fn
                    + " && window.__nativeSpeech." + fn + "(" + argLiteral + ")";
            wv.post(() -> {
                try { wv.evaluateJavascript(js, null); } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    private void evalSpeechResult(String text, boolean isFinal) {
        try {
            String quoted = text == null ? "\"\"" : JSONObject.quote(text);
            evalSpeechCb("onResult", quoted + ", " + (isFinal ? "true" : "false"));
        } catch (Exception ignored) {}
    }

    private void destroyNativeRecognizerAndNotifyEnd() {
        // The stop ding plays here, so hold the mute across the teardown and
        // release it before the spoken reply starts.
        muteRecognitionSounds();
        try {
            if (nativeRecognizer != null) {
                nativeRecognizer.destroy();
                nativeRecognizer = null;
            }
        } catch (Exception ignored) {}
        restoreRecognitionSounds(350);
        evalSpeechCb("onEnd", "");
    }

    // ── Recognition sound mute ──────────────────────────────────────────
    // The start and stop dings come from the recognition service, not from us,
    // so the only lever is the audio stream they play on. Mute music + system
    // for the transition window and restore right after. The window is short on
    // purpose: the spoken reply (TTS on STREAM_MUSIC) starts well after it.
    private int mutedMusicVolume = -1;
    private int mutedSystemVolume = -1;

    private void muteRecognitionSounds() {
        if (mutedMusicVolume >= 0) return;
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            mutedMusicVolume = am.getStreamVolume(AudioManager.STREAM_MUSIC);
            try { mutedSystemVolume = am.getStreamVolume(AudioManager.STREAM_SYSTEM); } catch (Throwable ignored) {}
            try { am.setStreamVolume(AudioManager.STREAM_MUSIC, 0, 0); } catch (Throwable ignored) {}
            try { am.setStreamVolume(AudioManager.STREAM_SYSTEM, 0, 0); } catch (Throwable ignored) {}
        } catch (Throwable ignored) {}
    }

    private void restoreRecognitionSounds(long delayMs) {
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            if (mutedMusicVolume < 0 && mutedSystemVolume < 0) return;
            try {
                AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                if (am != null) {
                    if (mutedMusicVolume >= 0) {
                        try { am.setStreamVolume(AudioManager.STREAM_MUSIC, mutedMusicVolume, 0); } catch (Throwable ignored) {}
                    }
                    if (mutedSystemVolume >= 0) {
                        try { am.setStreamVolume(AudioManager.STREAM_SYSTEM, mutedSystemVolume, 0); } catch (Throwable ignored) {}
                    }
                }
            } catch (Throwable ignored) {}
            mutedMusicVolume = -1;
            mutedSystemVolume = -1;
        }, Math.max(0L, delayMs));
    }

    // ── Energy gate ─────────────────────────────────────────────────────
    // Tuned like the web VAD that already runs in the browser build: quiet
    // speech sits around 0.008-0.03 RMS, road noise with noise suppression
    // stays under ~0.007. Three consecutive hot reads (~190ms of voice) are
    // needed, so a door slam or a pothole does not open a session.
    private volatile boolean standbyArmed = false;
    private Thread standbyThread = null;
    private static final double STANDBY_TRIGGER = 0.012;
    private static final double STANDBY_QUIET = 0.006;
    private static final int STANDBY_HOT_READS = 3;
    private static final int STANDBY_WARMUP_READS = 8;

    private void startStandbyGate() {
        if (standbyArmed) return;
        if (standbyThread != null && standbyThread.isAlive()) return;
        standbyArmed = true;
        standbyThread = new Thread(() -> {
            AudioRecord rec = null;
            try {
                int rate = 16000;
                int minBuf = AudioRecord.getMinBufferSize(rate,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                int bufBytes = Math.max(minBuf, 4096) * 2;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    rec = new AudioRecord.Builder()
                            .setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                            .setAudioFormat(new AudioFormat.Builder()
                                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                    .setSampleRate(rate)
                                    .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                                    .build())
                            .setBufferSizeInBytes(bufBytes)
                            .build();
                } else {
                    rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, rate,
                            AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufBytes);
                }
                if (rec == null || rec.getState() != AudioRecord.STATE_INITIALIZED) {
                    standbyArmed = false;
                    return;
                }
                rec.startRecording();
                short[] buf = new short[1024];
                int warmup = 0;
                int hot = 0;
                while (standbyArmed) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n <= 0) {
                        try { Thread.sleep(50); } catch (InterruptedException ignored) {}
                        continue;
                    }
                    double sum = 0;
                    for (int i = 0; i < n; i++) {
                        double v = buf[i] / 32768.0;
                        sum += v * v;
                    }
                    double rms = Math.sqrt(sum / Math.max(1, n));
                    if (warmup < STANDBY_WARMUP_READS) { warmup++; continue; }
                    if (rms >= STANDBY_TRIGGER) hot++;
                    else if (rms < STANDBY_QUIET) hot = 0;
                    if (hot >= STANDBY_HOT_READS) {
                        hot = 0;
                        // Release the mic BEFORE handing over, then let the web
                        // side open the recognizer (it owns wake + command state).
                        standbyArmed = false;
                        try { rec.stop(); } catch (Throwable ignored) {}
                        try { rec.release(); } catch (Throwable ignored) {}
                        rec = null;
                        evalSpeechCb("onStandbySpeech", "");
                        break;
                    }
                }
            } catch (Throwable ignored) {
                standbyArmed = false;
            } finally {
                if (rec != null) {
                    try { rec.stop(); } catch (Throwable ignored) {}
                    try { rec.release(); } catch (Throwable ignored) {}
                }
                standbyThread = null;
            }
        }, "HeyDocStandby");
        standbyThread.start();
    }

    private void releaseStandbyGate() {
        standbyArmed = false;
        Thread t = standbyThread;
        standbyThread = null;
        if (t != null) {
            try { t.join(400); } catch (InterruptedException ignored) {}
        }
    }

    private void startNativeRecognizer() {
        if (nativeRecognizer != null) {
            try { nativeRecognizer.destroy(); } catch (Exception ignored) {}
            nativeRecognizer = null;
        }
        // The recognizer's own start ding is the beep the owner reported.
        muteRecognitionSounds();
        restoreRecognitionSounds(700);
        nativeRecognizer = SpeechRecognizer.createSpeechRecognizer(this);
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "en-CA");
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        nativeRecognizer.setRecognitionListener(new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) {}
            @Override public void onBeginningOfSpeech() {}
            @Override public void onRmsChanged(float rmsdB) {}
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override public void onEndOfSpeech() {}
            @Override public void onEvent(int eventType, Bundle params) {}
            @Override
            public void onError(int error) {
                String code;
                switch (error) {
                    case SpeechRecognizer.ERROR_NO_MATCH:
                    case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                        code = "no-speech"; break;
                    case SpeechRecognizer.ERROR_NETWORK:
                    case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                        code = "network"; break;
                    case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                        code = "not-allowed"; break;
                    default:
                        code = "aborted"; break;
                }
                evalSpeechCb("onError", "'" + code + "'");
                destroyNativeRecognizerAndNotifyEnd();
            }
            @Override
            public void onResults(Bundle results) {
                ArrayList<String> list = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                String text = (list != null && !list.isEmpty()) ? list.get(0) : "";
                if (text != null && !text.isEmpty()) evalSpeechResult(text, true);
                destroyNativeRecognizerAndNotifyEnd();
            }
            @Override
            public void onPartialResults(Bundle partialResults) {
                ArrayList<String> list = partialResults != null
                        ? partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) : null;
                if (list != null && !list.isEmpty() && list.get(0) != null && !list.get(0).isEmpty()) {
                    evalSpeechResult(list.get(0), false);
                }
            }
        });
        nativeRecognizer.startListening(intent);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == TORCH_CAMERA_REQUEST) {
            boolean torchGranted = grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            boolean wantOn = pendingTorchEnable;
            pendingTorchEnable = false;
            if (torchGranted && wantOn) {
                try {
                    String id = resolveTorchCameraId();
                    if (id != null) {
                        getTorchCameraManager().setTorchMode(id, true);
                        torchOn = true;
                    }
                } catch (Throwable ignored) {}
            }
            return;
        }
        if (requestCode == RECORD_AUDIO_REQUEST) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) {
                startNativeRecognizer();
            } else {
                evalSpeechCb("onError", "'not-allowed'");
                destroyNativeRecognizerAndNotifyEnd();
            }
        }
    }


    /**
     * Watch the WebView for Base44's preview 401 page and heal it natively.
     * See the call site in onCreate for why this cannot be done in JavaScript.
     */
    private void startPreviewAuthWatch() {
        final Handler handler = new Handler(Looper.getMainLooper());
        final int[] ticks = { 0 };
        // OWNER REPORT (Dec 6 2026): closing and reopening 5-6 times never got
        // him in, and the only thing that worked was a storage clear (which also
        // wipes the cached map tiles). Three remints inside ~60s was too few and
        // too quick to give up; this now remints up to eight times over ~2.5 min.
        final int[] recoveries = { 0 };
        final Runnable[] tick = new Runnable[1];
        tick[0] = () -> {
            try {
                WebView wv = this.bridge != null ? this.bridge.getWebView() : null;
                if (wv != null && recoveries[0] < 8) {
                    wv.evaluateJavascript(
                        "(function(){try{return ((document.body&&document.body.innerText)||'').slice(0,200);}catch(e){return '';}})()",
                        value -> {
                            try {
                                String text = value == null ? "" : value.toLowerCase();
                                // OWNER RULE (Dec 6 2026): never treat Base44's
                                // "Preview is starting up" page as a working app. It
                                // is a 2xx wake-up screen served by the proxy, so it
                                // is a failure signal here exactly like the 401.
                                boolean unauthorized = text.contains("invalid or missing preview authentication") || text.contains("unauthorized");
                                boolean startingUp = text.contains("preview is starting") || text.contains("starting up");
                                if (unauthorized || startingUp) {
                                    recoveries[0]++;
                                    android.util.Log.w("RxDeliver", (unauthorized ? "Preview auth 401" : "Preview starting-up page")
                                        + " on screen — reminting (attempt " + recoveries[0] + ")");
                                    recoverPreviewAuth();
                                }
                            } catch (Throwable ignored) { }
                        });
                }
            } catch (Throwable ignored) { }
            ticks[0]++;
            if (ticks[0] < 36) handler.postDelayed(tick[0], 4000);
        };
        handler.postDelayed(tick[0], 4000);
    }

    /**
     * Clear the stale preview_session cookie, mint a fresh ticket and reload the
     * preview host. Never touches the live path.
     */
    private void recoverPreviewAuth() {
        try {
            // Expire only the preview session; the app's own auth lives in
            // localStorage as a bearer token, so nothing else is disturbed.
            String previewCookies = null;
            try { previewCookies = android.webkit.CookieManager.getInstance().getCookie("https://preview--rx-deliver-2408a9d6.base44.app/"); } catch (Throwable ignored) {}
            double ageH = previewSessionAgeHours(previewCookies);
            clearPreviewSessionCookie();
            SharedPreferences prefs = getSharedPreferences("CapacitorStorage", MODE_PRIVATE);
            // Clear the stale routing state that could otherwise pin the next boot:
            // the boot-pending and blocked flags both make the app distrust preview.
            // The env preference is re-stamped to preview rather than removed, so a
            // recovery can never send the owner to the live path.
            try {
                prefs.edit()
                    .putString("rxdeliver_env", "preview")
                    .putString("rxdeliver_preview_blocked", "false")
                    .putString("rxdeliver_preview_boot_pending", "false")
                    .apply();
            } catch (Throwable ignored) { }
            String hop = mintPreviewHopOffThread(prefs);
            savePreviewDiag(prefs, "recover", hop != null, ageH, hop != null ? "re-mint-ok" : "re-mint-failed");
            postBootDiag("recover", hop != null, ageH, (hop != null ? "re-mint-ok" : "re-mint-failed") + ";hop=" + String.valueOf(hop));
            WebView wv = this.bridge != null ? this.bridge.getWebView() : null;
            if (hop != null && wv != null) {
                prefs.edit().putString("rxdeliver_preview_blocked", "false").apply();
                wv.loadUrl(hop);
                android.util.Log.i("RxDeliver", "Preview auth recovered with a freshly minted ticket");
            } else {
                android.util.Log.w("RxDeliver", "Preview auth recovery could not mint a ticket");
                // A failed mint used to leave the 401 page on screen until the
                // next cold start. Ask again shortly instead, without touching any
                // stored data (a storage clear also wipes the cached map tiles).
                try {
                    final WebView retryWv = this.bridge != null ? this.bridge.getWebView() : null;
                    if (retryWv != null) {
                        new Handler(Looper.getMainLooper()).postDelayed(() -> {
                            try {
                                String hop2 = mintPreviewHopOffThread(getSharedPreferences("CapacitorStorage", MODE_PRIVATE));
                                if (hop2 != null) retryWv.loadUrl(hop2);
                            } catch (Throwable ignored) { }
                        }, 5000);
                    }
                } catch (Throwable ignored) { }
            }
        } catch (Throwable t) {
            android.util.Log.w("RxDeliver", "Preview auth recovery failed: " + t);
        }
    }

    /**
     * Mint a preview sign-in ticket natively (owner rule Nov 30 2026: the APK
     * owner never falls back to the live path). Uses the owner-only
     * previewEmbedUrl backend function with the access token the WebView hands to
     * the native layer (rxdeliver_token). The returned embed link points at the
     * builder sandbox, but its one-time ticket is app-scoped, so the origin is
     * swapped to the real preview deployment. Returns null on any failure.
     */
    /**
     * Posts the boot decision to the agent's apkBootDiag endpoint (off the UI thread,
     * best effort). This is the ONLY evidence path that survives a failed boot: the
     * 401 page runs no JavaScript, so RemoteLogEntry stays empty and the native
     * decision would otherwise exist only in logcat, which the owner cannot reach.
     */
    private void postBootDiag(final String stage, final boolean mintOk, final double ageH, final String detail) {
        try {
            final SharedPreferences prefs = getSharedPreferences("CapacitorStorage", MODE_PRIVATE);
            final String mintErr = prefs.getString("rxdeliver_preview_mint_error", "");
            final String version;
            String v = "";
            try {
                android.content.pm.PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                v = pi.versionName + " (" + pi.versionCode + ")";
            } catch (Throwable ignored) { }
            version = v;
            new Thread(() -> {
                java.net.HttpURLConnection c = null;
                try {
                    c = (java.net.HttpURLConnection) new java.net.URL("https://the-users-cdc3be5b.base44.app/functions/apkBootDiag").openConnection();
                    c.setConnectTimeout(6000);
                    c.setReadTimeout(6000);
                    c.setRequestMethod("POST");
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "application/json");
                    org.json.JSONObject o = new org.json.JSONObject();
                    o.put("device", android.os.Build.MODEL);
                    o.put("os_version", android.os.Build.VERSION.RELEASE);
                    o.put("app_version", version);
                    o.put("stage", stage);
                    o.put("mint_ok", mintOk);
                    o.put("session_age_h", ageH);
                    o.put("detail", detail == null ? "" : detail);
                    o.put("mint_error", mintErr == null ? "" : mintErr);
                    o.put("at", new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US).format(new java.util.Date()));
                    c.getOutputStream().write(o.toString().getBytes("UTF-8"));
                    int code = c.getResponseCode();
                    android.util.Log.i("RxDeliver", "boot diag posted: " + code);
                } catch (Throwable ignored) {
                } finally {
                    if (c != null) { try { c.disconnect(); } catch (Throwable ignored) { } }
                }
            }, "preview-diag").start();
        } catch (Throwable ignored) { }
    }

    /**
     * Age in hours of the stored preview_session cookie, read from the JWT's own
     * iat/exp: -1 when there is no cookie at all, 999 when it has already expired.
     * OWNER REQUEST (Dec 6 2026): "treat a preview_session cookie older than a set
     * age as stale and skip the sandbox boot entirely." The session lasts 12h, so
     * anything over 10h is treated as stale: it is dropped before the hop so the
     * WebView never presents a dead session to the proxy.
     */
    private double previewSessionAgeHours(String cookies) {
        try {
            if (cookies == null || cookies.isEmpty()) return -1;
            String tok = null;
            for (String part : cookies.split(";")) {
                String p = part.trim();
                if (p.startsWith("preview_session=")) { tok = p.substring("preview_session=".length()); break; }
            }
            if (tok == null || tok.isEmpty()) return -1;
            String[] seg = tok.split("\\.");
            if (seg.length < 2) return 999;
            byte[] raw = android.util.Base64.decode(seg[1],
                android.util.Base64.URL_SAFE | android.util.Base64.NO_PADDING | android.util.Base64.NO_WRAP);
            org.json.JSONObject claims = new org.json.JSONObject(new String(raw, "UTF-8"));
            long iat = claims.optLong("iat", 0L);
            long exp = claims.optLong("exp", 0L);
            long now = System.currentTimeMillis() / 1000L;
            if (exp > 0 && exp <= now) return 999;
            if (iat <= 0) return -1;
            return (now - iat) / 3600.0;
        } catch (Throwable t) {
            return -1;
        }
    }

    /** Drops only the preview session cookie; the app's own auth is untouched. */
    private void clearPreviewSessionCookie() {
        try {
            android.webkit.CookieManager cm = android.webkit.CookieManager.getInstance();
            String root = "https://preview--rx-deliver-2408a9d6.base44.app/";
            cm.setCookie(root, "preview_session=; Max-Age=0; Path=/");
            cm.flush();
        } catch (Throwable ignored) { }
    }

    /**
     * Records what the native preview boot decided, for the remote log. The mint
     * and cookie decisions otherwise only reach logcat, which the owner cannot
     * read (no desktop connection), so this is the only way the next failure can
     * be identified. UserContext logs and clears this key on boot.
     */
    private void savePreviewDiag(SharedPreferences prefs, String stage, boolean mintOk, double ageH, String extra) {
        try {
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("at", new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US).format(new java.util.Date()));
            o.put("stage", stage);
            o.put("mint_ok", mintOk);
            o.put("session_age_h", ageH);
            o.put("app", extra == null ? "" : extra);
            try {
                String mintErr = prefs.getString("rxdeliver_preview_mint_error", "");
                if (mintErr != null && !mintErr.isEmpty()) {
                    o.put("mint_error", mintErr);
                    prefs.edit().remove("rxdeliver_preview_mint_error").apply();
                }
            } catch (Throwable ignored) { }
            prefs.edit().putString("rxdeliver_preview_diag", o.toString()).apply();
        } catch (Throwable ignored) { }
    }

    private String mintPreviewHop(SharedPreferences prefs) {
        try {
            // OWNER REPORT Dec 3 2026 (tablet stuck on "Invalid or missing preview
            // authentication"): the mint used to bail out entirely when no access
            // token was stored, which left the app with no ticket at all. The
            // previewEmbedUrl endpoint is owner-scoped and answers without a bearer
            // token (verified: POST with no Authorization returns 200 and a valid
            // app-scoped ticket), so a missing or expired token must never block a
            // mint — it is only sent when we actually have one.
            String token = prefs.getString("rxdeliver_token", null);
            java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(
                "https://base44.app/api/apps/68570f3cd01bfa2d2408a9d6/functions/previewEmbedUrl").openConnection();
            c.setConnectTimeout(6000);
            c.setReadTimeout(8000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            if (token != null && !token.isEmpty()) {
                c.setRequestProperty("Authorization", "Bearer " + token);
            }
            c.setRequestProperty("Content-Type", "application/json");
            c.getOutputStream().write("{}".getBytes("UTF-8"));
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) { c.disconnect(); return null; }
            java.io.InputStream is = c.getInputStream();
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) > 0) bo.write(buf, 0, n);
            is.close();
            c.disconnect();
            String body = new String(bo.toByteArray(), "UTF-8");
            // OFF-BY-ONE ROOT CAUSE (Dec 6 2026, found from the ApkBootDiag rows):
            // this used to start the URL at i + 12, but the literal "\"embed_url\":\""
            // is THIRTEEN characters long, so the substring began on the closing
            // quote and every mint produced an EMPTY embed string. The hop then came
            // out as the bare host, "https://preview--rx-deliver-…base44.app", with
            // no ?ott= ticket — which is exactly what the diag rows show — and the
            // proxy answered with the 55-byte 401 page on every boot and every one of
            // the eight remints. The path was dead code until the mint moved off the
            // UI thread, which is why this never surfaced before. Parse the JSON
            // properly and, if the ticket is missing, treat the mint as FAILED rather
            // than loading a bare host.
            String embed = null;
            try {
                org.json.JSONObject mintJson = new org.json.JSONObject(body);
                embed = mintJson.optString("embed_url", null);
            } catch (Throwable ignored) { }
            if (embed == null || embed.isEmpty()) {
                String key = "\"embed_url\":\"";
                int i = body.indexOf(key);
                if (i >= 0) {
                    int s0 = i + key.length();
                    int e0 = body.indexOf('"', s0);
                    if (e0 > s0) embed = body.substring(s0, e0).replace("\\/", "/");
                }
            }
            if (embed == null || embed.isEmpty()) {
                try { prefs.edit().putString("rxdeliver_preview_mint_error", "no embed_url in mint response").apply(); } catch (Throwable ignored) { }
                return null;
            }
            java.net.URI u = java.net.URI.create(embed);
            String q = u.getQuery();
            if (q == null || q.indexOf("ott=") < 0) {
                try { prefs.edit().putString("rxdeliver_preview_mint_error", "minted url has no ott ticket: " + embed).apply(); } catch (Throwable ignored) { }
                return null;
            }
            java.net.URI hop = new java.net.URI("https", null,
                "preview--rx-deliver-2408a9d6.base44.app", -1, u.getPath(), q, u.getFragment());
            return hop.toString();
        } catch (Throwable t) {
            android.util.Log.w("RxDeliver", "Native preview mint failed: " + t);
            try { prefs.edit().putString("rxdeliver_preview_mint_error", String.valueOf(t)).apply(); } catch (Throwable ignored) { }
            return null;
        }
    }

    /**
     * ROOT CAUSE (Dec 6 2026, owner: both devices on 2.40 build 402 STILL 401):
     * every native mint ran on the UI thread. mintPreviewHop opens an
     * HttpURLConnection, and Android has thrown NetworkOnMainThreadException for
     * any main-thread network since Honeycomb, so onCreate's catch swallowed it
     * and the mint ALWAYS returned null. That is why the only recovery that ever
     * worked was a storage clear: with no cookie and no env pref the app boots the
     * live URL, the bundle loads, and UserContext's JavaScript hop (a server-side
     * function call) mints the ticket instead. The native path could never do it.
     * This runs the mint off the UI thread and waits for it, so onCreate still gets
     * a synchronous answer without blocking the network call on the main thread.
     */
    private String mintPreviewHopOffThread(SharedPreferences prefs) {
        final String[] out = new String[] { null };
        Thread t = new Thread(() -> {
            try { out[0] = mintPreviewHop(prefs); } catch (Throwable ignored) { }
        }, "preview-mint");
        t.start();
        try { t.join(9000); } catch (InterruptedException ignored) { }
        return out[0];
    }

        /**
     * Adds Capacitor's document-start bridge script for the preview hosts so a page
     * reached by the owner's live-to-preview hop receives the native plugin table.
     * Safe to fail: on any error the owner simply stays as before (plugins absent on
     * preview), and nothing about the live origin is touched.
     */
    private void injectBridgeForPreviewOrigins() {
        try {
            if (this.bridge == null) return;
            WebView wv = this.bridge.getWebView();
            if (wv == null) return;
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                android.util.Log.w("RxDeliver", "DOCUMENT_START_SCRIPT unsupported; preview pages will have no plugin bridge");
                return;
            }

            // Same ids as assets/capacitor.plugins.json.
            String[] ids = {
                "BluetoothLe", "App", "LocalNotifications", "Preferences",
                "PushNotifications", "BackgroundGeolocation"
            };
            ArrayList<PluginHandle> handles = new ArrayList<>();
            for (String id : ids) {
                PluginHandle h = this.bridge.getPlugin(id);
                if (h != null) handles.add(h);
            }
            if (handles.isEmpty()) {
                android.util.Log.w("RxDeliver", "No plugin handles found; preview bridge not injected");
                return;
            }

            String script =
                JSExport.getGlobalJS(this, this.bridge.getConfig().isLoggingEnabled(), this.bridge.isDevMode())
                + "\n\n" + "window.WEBVIEW_SERVER_URL = '" + this.bridge.getLocalUrl() + "';"
                + "\n\n" + JSExport.getBridgeJS(this)
                + "\n\n" + JSExport.getPluginJS(handles)
                + "\n\n" + JSExport.getCordovaJS(this)
                + "\n\n" + JSExport.getCordovaPluginsFileJS(this)
                + "\n\n" + JSExport.getCordovaPluginJS(this);

            Set<String> origins = new HashSet<>();
            origins.add("https://preview--rx-deliver-2408a9d6.base44.app");
            origins.add("https://preview-sandbox--68570f3cd01bfa2d2408a9d6.base44.app");

            WebViewCompat.addDocumentStartJavaScript(wv, script, origins);
            android.util.Log.i("RxDeliver", "Plugin bridge registered for preview origins (" + handles.size() + " plugins)");
        } catch (Throwable t) {
            android.util.Log.w("RxDeliver", "Preview bridge injection failed: " + t.getMessage());
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Event-type notification channels (custom sounds via Android settings)
        ensureEventChannels();
        // Read the stored environment preference BEFORE the bridge loads
        SharedPreferences prefs = getSharedPreferences("CapacitorStorage", MODE_PRIVATE);
        String env = prefs.getString("rxdeliver_env", "live");

        // OWNER RULE (kept): the APP OWNER always works in the PREVIEW build in
        // the APK so fixes can be tested in the same form other users see before
        // publishing. Every other user boots LIVE.
        //
        // OWNER REPORT (Nov 29 2026) + ROOT CAUSE: Base44's preview host MOVED to
        // preview-sandbox--<appId>.base44.app, and it is credentialed — a bare
        // request gets "Unauthorized: Invalid or missing preview authentication"
        // served by Base44's proxy, so no app code runs and the WebView just shows
        // a 55-byte 401. Loading a freshly minted embed link once sets a
        // preview_session cookie, and cookies DO persist in the WebView.
        //
        // So: if the WebView already holds a preview_session cookie for the
        // sandbox, boot the sandbox directly (instant, no flash). Otherwise boot
        // LIVE first — the app always starts — and UserContext mints an embed
        // link through the owner-only previewEmbedUrl function and hops over.
        // OWNER RULE (Nov 30 2026): the APK must boot the SAME preview
        // deployment the PWA uses, https://preview--rx-deliver-2408a9d6.base44.app,
        // NEVER the builder sandbox preview-sandbox--<appId>: the sandbox serves a
        // different build (version/build counts disagree with the PWA) and it is
        // the host that shows "Preview is starting up". The minted embed ticket is
        // app-scoped, so UserContext now points it at this host and the
        // preview_session cookie lands here, which is what this boot reads.
        String PREVIEW_URL = "https://preview--rx-deliver-2408a9d6.base44.app/";
        String LIVE_URL = "https://rxdeliver.wizardworxx.com";
        // ── LIVE-FIRST BOOT (owner rule, Dec 8 2026) ─────────────────────────
        // OWNER DECISION (Robert, Dec 8 2026): "the APK must load the live path
        // first and foremost; once the user has fully signed in that's when we
        // detect whether it's me the app owner, at which point the authentication
        // changes and the app restarts on my preview URL."
        //
        // The native shell NEVER picks preview any more. It always opens the
        // published address, which needs no ticket, so no device can be stranded
        // on Base44's 55-byte "Unauthorized: Invalid or missing preview
        // authentication" page. That page is served by the proxy and runs no app
        // JavaScript, so nothing in the bundle could ever recover from it; it is
        // exactly what a non-owner APK holding a saved preview setting kept
        // hitting after a publish.
        //
        // The owner's preview is now a deliberate second hop: once the signed-in
        // user is known to be the App Owner, ownerPreviewHop.js mints an
        // app-scoped ticket through the owner-only previewEmbedUrl function and
        // replaces the location with the preview host. A failed mint leaves the
        // owner on live and retries next launch instead of showing a blank 401.
        // The stored rxdeliver_env preference is no longer a boot input; it is
        // kept only so diagnostics and the PWA can still read the intent.
        String serverUrl = LIVE_URL;
        android.util.Log.i("RxDeliver", "Booting LIVE (live-first boot); stored env=" + env);
        savePreviewDiag(prefs, "boot", true, -1, "live-first;stored-env=" + env);
        postBootDiag("boot", true, -1, "live-first;stored-env=" + env + ";host=" + serverUrl);

        // ── PREVIEW AUTH SELF-HEAL ───────────────────────────────────
        // OWNER REPORT (Dec 3 2026): "my tablets APK is again giving that invalid
        // or missing preview authentication message again upon load yet it was
        // working a few hours ago". Base44's preview proxy serves that 55-byte 401
        // page ITSELF, so no app JavaScript runs and nothing in the bundle can
        // recover — the owner is simply stuck on it. The preview_session cookie
        // also stops matching after a publish, so an APK that booted fine this
        // morning can 401 in the afternoon even though the ticket mint is healthy
        // (verified Dec 3: a fresh mint still 302s and sets preview_session).
        // Recovery therefore has to live here: watch the rendered page, and when it
        // is the 401 page, drop the stale preview cookie, mint a fresh app-scoped
        // ticket and reload. Preview only, three attempts, never the live path.
        if ("preview".equals(env)) {
            startPreviewAuthWatch();
        }

        this.config = CapConfig.loadDefault(this);
        try {
            Field field = CapConfig.class.getDeclaredField("serverUrl");
            field.setAccessible(true);
            field.set(this.config, serverUrl);
        } catch (Exception e) {
            e.printStackTrace();
        }

        super.onCreate(savedInstanceState);

        // ── PLUGIN BRIDGE FOR THE OWNER'S PREVIEW HOST (Dec 8 2026) ─────────────
        // OWNER REPORT: after build 413 the APK's native plugins stopped working on
        // the owner's phone and tablet ("PushNotifications plugin is not implemented
        // on android", the white location-required dialog, "BackgroundGeolocation
        // plugin is not implemented"). The plugins ARE compiled in and registered.
        //
        // ROOT CAUSE: Capacitor hands the page its native plugin table
        // (Capacitor.PluginHeaders) through WebViewCompat.addDocumentStartJavaScript,
        // and it registers that script for exactly ONE origin: the configured
        // server.url. Until build 413 the shell booted the owner straight onto the
        // preview host, so preview WAS that origin. Build 413 made every boot live
        // first, and the owner reaches preview only by a location.replace() hop, so
        // the preview page gets Capacitor's core JS from the web bundle but never the
        // plugin table, and every plugin call answers "not implemented on android"
        // while Capacitor.getPlatform() still says android.
        //
        // FIX: register the SAME script for the preview origins as well. Built from
        // Capacitor's own public JSExport pieces so it is byte-for-byte what the live
        // origin receives. Only origins already in allowNavigation are added.
        injectBridgeForPreviewOrigins();

        // If the activity was (re)launched by the proximity auto-foreground
        // trigger, show over the lock screen and wake the display.
        applyProximityLaunchFlags(getIntent());

        WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.show(WindowInsetsCompat.Type.systemBars());
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            // Set system bar icon appearance based on system dark mode
            int nightModeFlags = getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
            boolean isDarkMode = nightModeFlags == android.content.res.Configuration.UI_MODE_NIGHT_YES;
            // Light mode: dark icons on grey background. Dark mode: light icons on dark background.
            controller.setAppearanceLightStatusBars(!isDarkMode);
            controller.setAppearanceLightNavigationBars(!isDarkMode);
        }

        // ── APK self-update download handling ──────────────────────────
        setupDownloadListener();

        // ── Register JavaScript interface for direct download ──────────
        // Exposed as window.AndroidNative.downloadApk(url) — more reliable
        // than relying on the WebView DownloadListener, which can fail
        // intermittently on Samsung and other aggressive battery-managed
        // devices.
        WebView webView = this.bridge.getWebView();
        if (webView != null) {
            // EMERGENCY SIREN AUTOPLAY (owner fix Nov 14 2026): when an emergency
            // notification launches the app there is no user gesture, and WebView
            // blocks audio without one — the muted push would then be completely
            // silent. Allow media playback so the in-app siren is the one sound.
            try {
                webView.getSettings().setMediaPlaybackRequiresUserGesture(false);
            } catch (Throwable ignored) { /* older WebView */ }

            // BLANK-WHITE SELF-HEAL (owner report Dec 7 2026: "my phone's APK is
            // stuck on a blank white screen on a fresh load"). The boot diag proved the
            // mint was fine and the WebView did load the preview host WITH a live
            // ott ticket, yet RemoteLogEntry had no app_start row from that phone at
            // all while the desktop PWA on the same host logged normally — so the
            // shell was served from the WebView's HTTP cache and pointed at chunk
            // files the newest deploy no longer has. The page painted nothing, so no
            // JavaScript, and therefore no error, ever ran. After every boot, probe
            // whether the app actually rendered; if #root is still empty, bypass the
            // cache and reload, twice at most. A working app is never touched.
            try {
                final String BARE_PREVIEW = "https://preview--rx-deliver-2408a9d6.base44.app";
                final android.os.Handler retryHandler = new android.os.Handler(android.os.Looper.getMainLooper());
                final int[] attempt = { 0 };
                final Runnable[] probe = new Runnable[1];
                probe[0] = new Runnable() {
                    @Override
                    public void run() {
                        try {
                            // Verdict first, details after it, as PLAIN pipe-separated text.
                            // BUG FIXED (build 410): this used to return JSON, and the Java side
                            // tested for the literal rootKids":-1. evaluateJavascript hands back a
                            // JSON-encoded string, so the real text is rootKids\":-1 WITH a
                            // backslash, the test never matched, and every blank page was recorded
                            // as booted=true. That is why build 409's six-attempt repair never ran a
                            // single retry on Robert's phone.
                            webView.evaluateJavascript(
                                "(function(){try{var r=document.getElementById('root');" +
                                "var b=(document.body&&document.body.innerHTML||'');" +
                                "var kids=(r&&r.children)?r.children.length:-1;" +
                                "var ok=(kids>0)||b.length>200;" +
                                "return (ok?'OK':'BLANK')+'|'+b.length+'|'+kids+'|'+(location.href||'').split('?')[0];" +
                                "}catch(e){return 'ERR|0|-1|'+e.message;}})()",
                                state -> {
                                    boolean booted = state != null && state.startsWith("\"OK|");
                                    postBootDiag("page", true, 0, "attempt=" + attempt[0] + ";booted=" + booted + ";state=" + String.valueOf(state));
                                    if (booted || attempt[0] >= 8) return;
                                    attempt[0]++;
                                    android.util.Log.w("RxDeliver", "blank page, retry " + attempt[0] + " of 8");
                                    // EVIDENCE (build 406/408 on Robert's phone): readyState complete,
                                    // title RxDeliver, bodyLen 0, no #root, url = the preview root, while
                                    // the host serves a 45 KB shell with <div id="root"> to everyone else.
                                    // Build 408's retry never re-fired (each launch logged exactly one
                                    // attempt=0 row and then stopped), so the phone got a single try and
                                    // gave up. This loop is Handler-driven and cannot go missing: six
                                    // attempts about twelve seconds apart, each with a unique URL, so a
                                    // stored or half-warm response can never answer twice. The first
                                    // retry also unregisters service workers and deletes Cache Storage,
                                    // because those survive Settings > Clear cache and can hand back a
                                    // body-less document.
                                    try { webView.getSettings().setCacheMode(android.webkit.WebSettings.LOAD_NO_CACHE); } catch (Throwable ignored) { }
                                    if (attempt[0] == 1) {
                                        try {
                                            webView.evaluateJavascript(
                                                "(function(){try{" +
                                                "if(navigator.serviceWorker&&navigator.serviceWorker.getRegistrations){" +
                                                "navigator.serviceWorker.getRegistrations().then(function(rs){" +
                                                "rs.forEach(function(r){try{r.unregister();}catch(e){}});});}" +
                                                "if(window.caches&&caches.keys){caches.keys().then(function(ks){" +
                                                "ks.forEach(function(k){try{caches.delete(k);}catch(e){}});});}" +
                                                "}catch(e){}return 'purged';})()", null);
                                        } catch (Throwable ignored) { }
                                        // Disk cache is deliberately NOT cleared here: the retry URL is unique so
                                        // no stored page can answer it, and clearCache(true) on every cold launch
                                        // threw away the cached map tiles and inflated HERE tile counts.
                                    }
                                    final String retryUrl = BARE_PREVIEW + "/?rx=" + System.currentTimeMillis() + "&a=" + attempt[0];
                                    retryHandler.postDelayed(new Runnable() {
                                        @Override public void run() {
                                            try { webView.loadUrl(retryUrl); } catch (Throwable ignored) { }
                                        }
                                    }, 600);
                                    // FAST RE-CHECK (owner report Dec 7 2026: "whenever I force close the
                                    // app I get the white screen for about 10 sec"). The repair works,
                                    // every BLANK|0|-1 row in ApkBootDiag is followed by OK|160k on the next
                                    // attempt, but the first look used to wait 10s and each re-check 12s,
                                    // so the blank page sat there for ten-plus seconds before the retry
                                    // even began. Look at 2.5s, reload 0.6s after detection, re-check every
                                    // 3s, and allow eight attempts so the total window stays similar.
                                    retryHandler.postDelayed(probe[0], 3000);
                                });
                        } catch (Throwable ignored) { }
                    }
                };
                retryHandler.postDelayed(probe[0], 2500);
            } catch (Throwable ignored) { }

            webView.addJavascriptInterface(new NativeDownloadInterface(), "AndroidNative");
            // window.RxTorch.set(true|false) / isAvailable() / isOn()
            webView.addJavascriptInterface(new TorchInterface(), "RxTorch");
        }

        // ── Safe-area inset injection for edge-to-edge mode ──────────
        // On Android 15 (targetSdk 35) edge-to-edge is enforced, so the
        // WebView content extends behind the status bar and navigation bar.
        // env(safe-area-inset-*) in CSS works but is not applied by many
        // fixed-position overlay elements (dialogs, sheets, drawers, toasts,
        // full-screen panels). We inject the OS-level inset values as CSS
        // custom properties and tag the body with .is-native-apk so the web
        // app can apply safe-area padding to ALL fixed overlays globally
        // without touching the web/PWA version.
        ViewCompat.setOnApplyWindowInsetsListener(getWindow().getDecorView(), (v, insets) -> {
            WindowInsetsCompat stableBars = insets;
            int statusBarHeight = stableBars.getInsets(WindowInsetsCompat.Type.statusBars()).top;
            int navBarHeight = stableBars.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom;
            int leftInset = stableBars.getInsets(WindowInsetsCompat.Type.systemBars()).left;
            int rightInset = stableBars.getInsets(WindowInsetsCompat.Type.systemBars()).right;

            // Convert to px (density) and inject into WebView
            float density = getResources().getDisplayMetrics().density;
            String js = String.format(java.util.Locale.US,
                "(function(){" +
                "  var r=document.documentElement;" +
                "  r.style.setProperty('--native-safe-top','%dpx');" +
                "  r.style.setProperty('--native-safe-bottom','%dpx');" +
                "  r.style.setProperty('--native-safe-left','%dpx');" +
                "  r.style.setProperty('--native-safe-right','%dpx');" +
                "  if(document.body)document.body.classList.add('is-native-apk');" +
                "  else document.addEventListener('DOMContentLoaded',function(){document.body.classList.add('is-native-apk');});" +
                "})();",
                (int)(statusBarHeight / density),
                (int)(navBarHeight / density),
                (int)(leftInset / density),
                (int)(rightInset / density)
            );
            if (webView != null) {
                webView.evaluateJavascript(js, null);
            }
            return insets;
        });

        // ── WebView renderer crash recovery ──────────────────────────
        // CRITICAL FIX: Chrome WebView runs its rendering engine in a separate
        // process. Under memory pressure (common on shared-use tablets running
        // all day with maps, GPS, camera, BLE, and image-heavy stop cards) that
        // renderer process can be killed by the OS. Android's WebViewClient
        // contract is explicit: if onRenderProcessGone() is NOT overridden (or
        // is overridden but returns false with no recovery), the framework
        // kills the ENTIRE app process outright — no exception is thrown, no
        // JS error fires, no React error boundary catches anything. This is
        // exactly the "taskbar disappears, screen goes white, app closes,
        // taskbar reappears" symptom reported on the dispatcher/driver tablets.
        //
        // Fix: register a WebViewListener on the Capacitor bridge, destroy the
        // dead WebView, persist a crash marker into the SAME SharedPreferences
        // file ("CapacitorStorage") backing @capacitor/preferences (group
        // default), so the JS side can read it via Preferences.get() right
        // after reboot and log/report it — then recreate() the Activity so
        // Capacitor reinitializes a fresh WebView + bridge instead of the
        // whole app being killed to the home screen.
        this.bridge.addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                boolean didCrash = detail != null && detail.didCrash();
                long nowMs = System.currentTimeMillis();
                try {
                    SharedPreferences crashPrefs = getSharedPreferences("CapacitorStorage", MODE_PRIVATE);
                    SharedPreferences.Editor editor = crashPrefs.edit();
                    String nowIso = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).format(new Date());
                    int prevCount = 0;
                    try {
                        prevCount = Integer.parseInt(crashPrefs.getString("rxdeliver_native_crash_count", "0"));
                    } catch (Exception ignored) {}
                    // Track crash timing for circuit breaker
                    long lastCrashMs = 0;
                    try {
                        lastCrashMs = Long.parseLong(crashPrefs.getString("rxdeliver_native_crash_last_ms", "0"));
                    } catch (Exception ignored) {}
                    long sinceLastCrash = lastCrashMs > 0 ? (nowMs - lastCrashMs) : Long.MAX_VALUE;
                    editor.putString("rxdeliver_native_crash_last", nowIso);
                    editor.putString("rxdeliver_native_crash_last_ms", String.valueOf(nowMs));
                    editor.putString("rxdeliver_native_crash_did_crash", String.valueOf(didCrash));
                    editor.putString("rxdeliver_native_crash_count", String.valueOf(prevCount + 1));
                    editor.apply();

                    // CIRCUIT BREAKER: If the renderer crashed within 30 seconds
                    // of the previous crash, we're in a crash loop — the fresh
                    // WebView load is triggering another OOM. Instead of looping
                    // forever (which kills the battery and frustrates the user),
                    // let the OS handle it this time (return false = Android's
                    // default behavior). The crash marker is still logged so
                    // the JS side can report it if the app survives via a
                    // manual restart.
                    if (sinceLastCrash < 30000) {
                        android.util.Log.w("RxDeliver", "🚨 Render process crash loop detected (" + sinceLastCrash + "ms since last crash) — letting OS handle");
                        if (view != null) { try { view.destroy(); } catch (Exception e) { e.printStackTrace(); } }
                        return false; // Let Android's default handling kick in
                    }
                } catch (Exception e) {
                    e.printStackTrace();
                }

                // The dead renderer's WebView instance is unusable — destroy it,
                // then restart the Activity so Capacitor builds a brand-new
                // WebView + bridge and reloads the app fresh. This keeps the
                // app process (and thus the user's session) alive instead of
                // Android silently killing it.
                try {
                    if (view != null) {
                        view.destroy();
                    }
                } catch (Exception e) {
                    e.printStackTrace();
                }

                new Handler(Looper.getMainLooper()).post(() -> {
                    try {
                        recreate();
                    } catch (Exception e) {
                        e.printStackTrace();
                    }
                });

                // Returning true tells Android WE handled the renderer loss —
                // this is what prevents the framework's default "kill the app"
                // behavior from kicking in.
                return true;
            }
        });
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
            // Re-apply system bar appearance on focus change
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
            if (controller != null) {
                int nightModeFlags = getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
                boolean isDarkMode = nightModeFlags == android.content.res.Configuration.UI_MODE_NIGHT_YES;
                controller.setAppearanceLightStatusBars(!isDarkMode);
                controller.setAppearanceLightNavigationBars(!isDarkMode);
            }
        }
    }

    // Fallback: open Square POS with no payment payload (main-screen launch).
    // Used when a CHARGE (payload) launch fails outright, or bounces back almost
    // immediately with Square's "wrong launch mechanism" error dialog (see
    // onActivityResult below). Lets the driver at least open Square manually
    // and pick the right location/collect payment themselves, instead of the
    // button doing nothing.
    private void launchBareSquarePOS() {
        try {
            Intent bareIntent = new Intent(Intent.ACTION_MAIN);
            bareIntent.setPackage("com.squareup");
            startActivity(bareIntent);
            Toast.makeText(this,
                "Opened Square POS — please confirm your location and collect payment manually.",
                Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            try {
                Intent playStoreIntent = new Intent(Intent.ACTION_VIEW,
                    Uri.parse("market://details?id=com.squareup"));
                playStoreIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(playStoreIntent);
            } catch (Exception e2) {
                Toast.makeText(this,
                    "Square POS app not installed", Toast.LENGTH_LONG).show();
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SQUARE_POS_REQUEST_CODE) {
            // Fallback safety net: if Square POS bounces back almost immediately after a
            // CHARGE (payload) launch, it's very likely showing its "Unexpected developer
            // error" dialog rather than a real payment attempt (entering card info takes
            // several seconds; even a deliberate manual cancel isn't usually this fast).
            // Auto-retry with a bare (no-payload) launch so the driver still gets Square
            // open and can collect payment/select location manually instead of the button
            // doing nothing.
            long elapsed = System.currentTimeMillis() - lastSquareChargeLaunchAtMs;
            if (lastSquareChargeLaunchAtMs > 0 && elapsed < FALLBACK_WINDOW_MS) {
                lastSquareChargeLaunchAtMs = 0;
                launchBareSquarePOS();
            }
        }
    }

    // ── Proximity auto-foreground helpers ────────────────────────────────────

    // Launch intent for the proximity trigger. MainActivity is singleTask, so
    // this reorders the existing task to the front instead of spawning a copy.
    private Intent buildProximityLaunchIntent() {
        Intent intent = new Intent(MainActivity.this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK
            | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
            | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        intent.putExtra(PROXIMITY_LAUNCH_EXTRA, true);
        return intent;
    }

    private void ensureEventChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;

        if (nm.getNotificationChannel(SQUARE_TOPUP_CHANNEL_ID) == null) {
            NotificationChannel topup = new NotificationChannel(
                SQUARE_TOPUP_CHANNEL_ID,
                "Square Top-Ups",
                NotificationManager.IMPORTANCE_HIGH
            );
            topup.setDescription("Square card top-up requests from dispatchers");
            topup.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            // Distinct pattern so the card is recognizable even before the
            // user customizes the sound in Android settings.
            topup.setVibrationPattern(new long[]{0, 300, 150, 300});
            topup.enableVibration(true);
            nm.createNotificationChannel(topup);
        }

        ensureEmergencyChannel();

        if (nm.getNotificationChannel(STOPS_ASSIGNED_CHANNEL_ID) == null) {
            NotificationChannel stops = new NotificationChannel(
                STOPS_ASSIGNED_CHANNEL_ID,
                "Stops Assigned",
                NotificationManager.IMPORTANCE_HIGH
            );
            stops.setDescription("Stops created and assigned to you by a dispatcher");
            stops.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            stops.setVibrationPattern(new long[]{0, 200, 100, 200});
            stops.enableVibration(true);
            nm.createNotificationChannel(stops);
        }

        if (nm.getNotificationChannel(PAYROLL_CHANNEL_ID) == null) {
            NotificationChannel payroll = new NotificationChannel(
                PAYROLL_CHANNEL_ID,
                "Payroll",
                NotificationManager.IMPORTANCE_HIGH
            );
            payroll.setDescription("Payroll confirm requests, arrears reminders and finalize notices");
            payroll.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            // Single short buzz: payroll is important but not an alarm.
            payroll.setVibrationPattern(new long[]{0, 180});
            payroll.enableVibration(true);
            nm.createNotificationChannel(payroll);
        }
    }

    /**
     * Emergency channel — ALARM-stream sound + strong vibration, so the alert is
     * audible with the ringer on silent or vibrate. Web Audio (what the in-page
     * siren uses) cannot do that: the OS mutes media/silent streams, but the
     * ALARM stream is allowed even in vibrate mode. Bypass-DND is requested too;
     * Android honours it when the user allows the channel (or grants notification
     * policy access).
     */
    private void ensureEmergencyChannel() {
        EmergencyAlarmHelper.ensureChannel(this);
    }

    /**
     * Raise the silent full-screen emergency card (no sound: the in-app siren is
     * the only audio source). Exposed to JS as
     * window.AndroidNative.raiseEmergencyAlarm(title, message).
     */
    @JavascriptInterface
    public String raiseEmergencyAlarm(String title, String message) {
        return EmergencyAlarmHelper.raise(this, title, message);
    }

    private void ensureProximityChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(PROXIMITY_CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
            PROXIMITY_CHANNEL_ID,
            "Stop proximity alerts",
            NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("Brings RxDeliver to the front when you approach your next delivery stop");
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(channel);
    }

    // When launched by the proximity trigger (direct or via full-screen intent),
    // show over the lock screen and wake the screen — the driver is mid-route.
    private void applyProximityLaunchFlags(Intent intent) {
        if (intent != null && intent.getBooleanExtra(PROXIMITY_LAUNCH_EXTRA, false)) {
            if (Build.VERSION.SDK_INT < 27) return; // setShowWhenLocked/setTurnScreenOn are API 27+
            try {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            } catch (Exception e) {
                android.util.Log.w("RxDeliver", "Proximity launch flags failed: " + e.getMessage());
            }
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // singleTask launchMode: re-launches of a running activity arrive here
        applyProximityLaunchFlags(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        activityResumed = true;
    }

    @Override
    public void onPause() {
        super.onPause();
        activityResumed = false;
    }

    private void setupDownloadListener() {
        WebView webView = this.bridge.getWebView();
        if (webView == null) return;

        // Keep the DownloadListener as a fallback — if the WebView does
        // intercept a download URL via navigation, it still works. The
        // JavaScript interface is the primary path (called directly by
        // the web app).
        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            startApkDownload(url, userAgent);
        });
    }

    private void startApkDownload(String url, String userAgent) {
        // ── Cancel any previous download + cleanup its listeners ──────
        // Prevents duplicate downloads when the user taps the button
        // multiple times or when both the DownloadListener and JS
        // interface fire for the same URL.
        if (pollHandler != null && pollRunnable != null) {
            pollHandler.removeCallbacks(pollRunnable);
            pollRunnable = null;
        }
        if (downloadCompleteReceiver != null) {
            try { unregisterReceiver(downloadCompleteReceiver); } catch (Exception ignored) {}
            downloadCompleteReceiver = null;
        }
        if (activeDownloadId >= 0) {
            try {
                DownloadManager dm0 = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                dm0.remove(activeDownloadId);
            } catch (Exception ignored) {}
            activeDownloadId = -1;
        }

        try {
            String fileName = extractFileName(url, null);

            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setMimeType("application/vnd.android.package-archive");
            if (userAgent != null) request.addRequestHeader("User-Agent", userAgent);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            request.setTitle("RxDeliver update");
            request.setDescription("Downloading " + fileName);
            request.setAllowedOverMetered(true);
            request.setAllowedOverRoaming(true);

            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            activeDownloadId = dm.enqueue(request);

            Toast.makeText(this, "Downloading update…", Toast.LENGTH_SHORT).show();

            // ── Stalled download detection ─────────────────────────────
            // On Samsung and other aggressive battery-managed devices,
            // DownloadManager.enqueue() succeeds but the download never
            // starts (the service gets killed or queued). Two-phase check:
            //   15s — warn the user it's still queued
            //   30s — auto-open the GitHub URL in the browser as fallback
            final String stalledUrl = url;
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                if (activeDownloadId < 0) return;
                try {
                    DownloadManager dm2 = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    Cursor cursor = dm2.query(new DownloadManager.Query().setFilterById(activeDownloadId));
                    if (cursor != null && cursor.moveToFirst()) {
                        int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                        if (status == DownloadManager.STATUS_PENDING) {
                            Toast.makeText(this,
                                "Download still queued by system — will auto-open browser in 15s if it doesn't start.",
                                Toast.LENGTH_LONG).show();
                        }
                    }
                    if (cursor != null) cursor.close();
                } catch (Exception ignored) {}
            }, 15000);

            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                if (activeDownloadId < 0) return;
                try {
                    DownloadManager dm2 = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    Cursor cursor = dm2.query(new DownloadManager.Query().setFilterById(activeDownloadId));
                    if (cursor != null && cursor.moveToFirst()) {
                        int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                        if (status == DownloadManager.STATUS_PENDING) {
                            // DownloadManager is stuck — open the URL in the browser instead
                            Toast.makeText(this,
                                "DownloadManager stuck — opening browser fallback.",
                                Toast.LENGTH_SHORT).show();
                            Intent browserIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(stalledUrl));
                            browserIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(browserIntent);
                        }
                    }
                    if (cursor != null) cursor.close();
                } catch (Exception ignored) {}
            }, 30000);

            // ── Register download-complete receiver ────────────────────
            downloadCompleteReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context ctx, Intent intent) {
                    long receivedId = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
                    if (receivedId != activeDownloadId) return;

                    DownloadManager dm2 = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    Cursor cursor = dm2.query(new DownloadManager.Query().setFilterById(activeDownloadId));
                    if (cursor != null && cursor.moveToFirst()) {
                        int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                        if (status == DownloadManager.STATUS_SUCCESSFUL) {
                            String localUri = cursor.getString(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI));
                            activeDownloadId = -1;
                            notifyWebDownloadComplete(localUri);
                        } else if (status == DownloadManager.STATUS_FAILED) {
                            int reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                            activeDownloadId = -1;
                            Toast.makeText(MainActivity.this,
                                "Download failed: " + downloadErrorReason(reason),
                                Toast.LENGTH_LONG).show();
                            notifyWebDownloadFailed(downloadErrorReason(reason));
                        }
                    }
                    if (cursor != null) cursor.close();

                    try { unregisterReceiver(downloadCompleteReceiver); } catch (Exception ignored) {}
                    downloadCompleteReceiver = null;
                    if (pollHandler != null && pollRunnable != null) {
                        pollHandler.removeCallbacks(pollRunnable);
                        pollRunnable = null;
                    }
                }
            };
            // Use RECEIVER_EXPORTED for system broadcasts on Android 13+ —
            // RECEIVER_NOT_EXPORTED can block system broadcasts on some OEM implementations.
            if (android.os.Build.VERSION.SDK_INT >= 33) {
                registerReceiver(downloadCompleteReceiver,
                    new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE),
                    Context.RECEIVER_EXPORTED);
            } else {
                registerReceiver(downloadCompleteReceiver,
                    new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE));
            }

            // ── Polling fallback ──────────────────────────────────────
            // BroadcastReceiver can be unreliable on Samsung/other aggressive
            // battery-managed devices. Poll every 2 seconds as a backup.
            // Also calls the web-side callback if registered.
            pollHandler = new Handler(Looper.getMainLooper());
            pollRunnable = new Runnable() {
                @Override
                public void run() {
                    if (activeDownloadId < 0) return;
                    try {
                        DownloadManager dm2 = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                        Cursor cursor = dm2.query(new DownloadManager.Query().setFilterById(activeDownloadId));
                        if (cursor != null && cursor.moveToFirst()) {
                            int status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
                            if (status == DownloadManager.STATUS_SUCCESSFUL) {
                                String localUri = cursor.getString(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI));
                                cursor.close();
                                activeDownloadId = -1;
                                if (downloadCompleteReceiver != null) {
                                    try { unregisterReceiver(downloadCompleteReceiver); } catch (Exception ignored) {}
                                    downloadCompleteReceiver = null;
                                }
                                notifyWebDownloadComplete(localUri);
                                return;
                            } else if (status == DownloadManager.STATUS_FAILED) {
                                int reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
                                cursor.close();
                                activeDownloadId = -1;
                                if (downloadCompleteReceiver != null) {
                                    try { unregisterReceiver(downloadCompleteReceiver); } catch (Exception ignored) {}
                                    downloadCompleteReceiver = null;
                                }
                                Toast.makeText(MainActivity.this, "Download failed: " + downloadErrorReason(reason), Toast.LENGTH_LONG).show();
                                notifyWebDownloadFailed(downloadErrorReason(reason));
                                return;
                            }
                        }
                        if (cursor != null) cursor.close();
                    } catch (Exception ignored) {}
                    pollHandler.postDelayed(this, 2000);
                }
            };
            pollHandler.postDelayed(pollRunnable, 2000);
        } catch (Exception e) {
            Toast.makeText(this, "Download failed to start: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private String downloadErrorReason(int reason) {
        switch (reason) {
            case DownloadManager.ERROR_CANNOT_RESUME: return "Cannot resume";
            case DownloadManager.ERROR_DEVICE_NOT_FOUND: return "Storage not found";
            case DownloadManager.ERROR_FILE_ALREADY_EXISTS: return "File already exists";
            case DownloadManager.ERROR_FILE_ERROR: return "File error";
            case DownloadManager.ERROR_HTTP_DATA_ERROR: return "Data error";
            case DownloadManager.ERROR_INSUFFICIENT_SPACE: return "Not enough storage";
            case DownloadManager.ERROR_TOO_MANY_REDIRECTS: return "Too many redirects";
            case DownloadManager.ERROR_UNHANDLED_HTTP_CODE: return "HTTP error";
            case DownloadManager.ERROR_UNKNOWN: return "Unknown error";
            default: return "Error " + reason;
        }
    }

    private void notifyWebDownloadComplete(String apkUri) {
        try {
            WebView webView = this.bridge.getWebView();
            if (webView != null) {
                webView.evaluateJavascript(
                    "window.__apkDownloadComplete && window.__apkDownloadComplete('" + apkUri + "');",
                    null);
            }
        } catch (Exception ignored) {}
    }

    private void notifyWebDownloadFailed(String reason) {
        try {
            WebView webView = this.bridge.getWebView();
            if (webView != null) {
                webView.evaluateJavascript(
                    "window.__apkDownloadFailed && window.__apkDownloadFailed('" + reason + "');",
                    null);
            }
        } catch (Exception ignored) {}
    }

    private String extractFileName(String url, String contentDisposition) {
        String fileName = "RxDeliver.apk";
        try {
            if (contentDisposition != null && contentDisposition.contains("filename=")) {
                String cd = contentDisposition.substring(contentDisposition.indexOf("filename=") + 9);
                fileName = cd.replace("\"", "").trim();
            } else {
                String last = Uri.parse(url).getLastPathSegment();
                if (last != null && last.toLowerCase().endsWith(".apk")) {
                    fileName = last;
                }
            }
        } catch (Exception ignored) {}
        return fileName;
    }
}
