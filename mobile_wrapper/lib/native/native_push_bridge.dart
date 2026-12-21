import 'dart:convert';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';

/// Native push for the webview app.
///
/// Android WebView has no Web Push, so the web app's own Firebase token never
/// worked inside this wrapper and a closed app got no alerts at all. The web
/// app asks this bridge for the phone's native FCM token instead and registers
/// that with the server exactly as it would a browser token.
///
/// Nothing has to run while the app is closed: the server sends new orders
/// with an Android `notification` block on the `zeebac_new_orders` channel
/// (see MainActivity.kt), and Android displays and rings it by itself.
class NativePushBridge {
  static bool _firebaseReady = false;

  static Future<void> init() async {
    if (_firebaseReady) return;
    try {
      await Firebase.initializeApp();
      _firebaseReady = true;
    } catch (e) {
      debugPrint('[NativePushBridge] Firebase init failed: $e');
    }
  }

  static void attachWebView(InAppWebViewController controller) {
    controller.addJavaScriptHandler(
      handlerName: 'getPushToken',
      callback: (args) async {
        await init();
        if (!_firebaseReady) return {'token': null, 'error': 'firebase_unavailable'};
        try {
          final settings = await FirebaseMessaging.instance.requestPermission(
            alert: true,
            badge: true,
            sound: true,
          );
          if (settings.authorizationStatus == AuthorizationStatus.denied) {
            return {'token': null, 'error': 'permission_denied'};
          }
          final token = await FirebaseMessaging.instance.getToken();
          return {'token': token, 'platform': defaultTargetPlatform.name};
        } catch (e) {
          return {'token': null, 'error': e.toString()};
        }
      },
    );

    controller.addJavaScriptHandler(
      handlerName: 'deletePushToken',
      callback: (args) async {
        await init();
        if (!_firebaseReady) return {'success': false};
        try {
          await FirebaseMessaging.instance.deleteToken();
          return {'success': true};
        } catch (e) {
          return {'success': false, 'error': e.toString()};
        }
      },
    );

    // A refreshed token is handed to the page, which re-registers it.
    FirebaseMessaging.instance.onTokenRefresh.listen((token) {
      controller.evaluateJavascript(
        source: "window.dispatchEvent(new CustomEvent('native:pushTokenRefresh', { detail: ${jsonEncode(token)} }));",
      );
    });
  }

}
