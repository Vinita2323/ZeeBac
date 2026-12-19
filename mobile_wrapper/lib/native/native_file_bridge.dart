import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_file_dialog/flutter_file_dialog.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:share_plus/share_plus.dart';

/// Saves and shares files the web app generates (QR images, PDF bills).
/// A webview supports neither blob downloads nor navigator.share.
/// Web side: Frontend/src/utils/fileActions.js
class NativeFileBridge {
  NativeFileBridge._();

  static void attachWebView(InAppWebViewController controller) {
    controller.addJavaScriptHandler(
      handlerName: 'supportsFiles',
      callback: (args) => true,
    );

    // The system "save as" screen: the user picks the folder, so no storage
    // permission is needed on any Android version.
    controller.addJavaScriptHandler(
      handlerName: 'saveFile',
      callback: (args) async {
        try {
          final params = Map<String, dynamic>.from(args[0] as Map);
          final path = await FlutterFileDialog.saveFile(
            params: SaveFileDialogParams(
              data: base64Decode(params['base64'] as String),
              fileName: _safeName(params['fileName']),
              mimeTypesFilter: [params['mimeType'] as String],
            ),
          );
          return {'success': path != null, 'cancelled': path == null};
        } catch (e) {
          debugPrint('[NativeFileBridge] saveFile failed: $e');
          return {'success': false, 'cancelled': false};
        }
      },
    );

    controller.addJavaScriptHandler(
      handlerName: 'shareFile',
      callback: (args) async {
        try {
          final params = Map<String, dynamic>.from(args[0] as Map);
          final file = File('${Directory.systemTemp.path}/${_safeName(params['fileName'])}');
          await file.writeAsBytes(base64Decode(params['base64'] as String), flush: true);
          await Share.shareXFiles(
            [XFile(file.path, mimeType: params['mimeType'] as String?)],
            text: params['text'] as String?,
            subject: params['title'] as String?,
          );
          return {'success': true};
        } catch (e) {
          debugPrint('[NativeFileBridge] shareFile failed: $e');
          return {'success': false};
        }
      },
    );
  }

  /// The name comes from the page: keep it a plain file name, never a path.
  static String _safeName(dynamic name) {
    final cleaned = '${name ?? ''}'.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    return cleaned.isEmpty ? 'zeebac_file' : cleaned;
  }
}
