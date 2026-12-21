package com.zeebac.app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ContentResolver
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.os.Bundle
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * MainActivity extends FlutterFragmentActivity.
 * Required by `local_auth` to display the AndroidX BiometricPrompt dialog.
 */
class MainActivity : FlutterFragmentActivity() {

    /**
     * Tells the Dart layer which store app this is (BuildConfig.ZEEBAC_ROLE,
     * set per flavor), so each app opens its own section of the web app
     * directly instead of going through the customer app's splash screen.
     */
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "zeebac/app")
            .setMethodCallHandler { call, result ->
                if (call.method == "role") result.success(BuildConfig.ZEEBAC_ROLE)
                else result.notImplemented()
            }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        createNotificationChannels()
    }

    /**
     * New store orders and rider delivery offers are pushed to this channel
     * (the server sets android.notification.channelId = "zeebac_new_orders").
     * Android shows those pushes itself while the app is closed or in the
     * background, so the channel's sound is what rings: res/raw/order_ring.
     *
     * A channel's sound cannot be changed once created. To ship a different
     * ringtone, give the channel a new id here and on the server.
     */
    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return

        val ringtone = Uri.parse(
            "${ContentResolver.SCHEME_ANDROID_RESOURCE}://$packageName/${R.raw.order_ring}"
        )
        val audio = AudioAttributes.Builder()
            // Notification-ringtone usage: plays at ring volume and is not muted
            // by media volume being at zero.
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()

        val orders = NotificationChannel(
            "zeebac_new_orders",
            "New orders",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Rings when a new order or delivery request arrives"
            setSound(ringtone, audio)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 400, 150, 400, 150, 400, 150, 400)
            enableLights(true)
            lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
        }

        val general = NotificationChannel(
            "zeebac_general",
            "Updates",
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply { description = "Order updates, offers and messages" }

        manager.createNotificationChannel(orders)
        manager.createNotificationChannel(general)
    }
}
