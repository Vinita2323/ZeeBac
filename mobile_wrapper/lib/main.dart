import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:url_launcher/url_launcher.dart';
import 'native/native_auth_bridge.dart';
import 'native/native_file_bridge.dart';
import 'native/native_push_bridge.dart';

// Shared with android/app/src/main/res/values/colors.xml and the web app's own
// background. Every layer of the boot sequence paints this, so handing over
// from the launch window to Flutter to the webview never flashes white or black.
const Color _bootBackground = Color(0xFFFCFAFF);

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await NativePushBridge.init();

  // Set system UI style (transparent status bar, dark icons)
  SystemChrome.setSystemUIOverlayStyle(
    const SystemUiOverlayStyle(
      statusBarColor: Colors.transparent,
      statusBarIconBrightness: Brightness.dark,
      statusBarBrightness: Brightness.light,
    ),
  );

  runApp(const ZeeBacApp());
}

class ZeeBacApp extends StatelessWidget {
  const ZeeBacApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'ZeeBac',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF2563EB)),
        useMaterial3: true,
        scaffoldBackgroundColor: Colors.white,
      ),
      home: const ZeeBacWebViewScreen(),
    );
  }
}

class ZeeBacWebViewScreen extends StatefulWidget {
  const ZeeBacWebViewScreen({super.key});

  @override
  State<ZeeBacWebViewScreen> createState() => _ZeeBacWebViewScreenState();
}

class _ZeeBacWebViewScreenState extends State<ZeeBacWebViewScreen>
    with WidgetsBindingObserver {
  InAppWebViewController? _webViewController;
  double _progress = 0;
  DateTime? _lastPausedTime;

  // Lock grace period matches existing Zeebac web policy (10 minutes)
  static const Duration _lockGracePeriod = Duration(minutes: 10);

  // App URL: can be overridden via dart-define or default to production/local
  final String _initialUrl = const String.fromEnvironment(
    'ZEEBAC_URL',
    defaultValue: 'https://zeebac.com',
  );

  // Each store app opens its own section: the customer app the site root, the
  // vendor app /vendor, the rider app /delivery. Going through the root sent
  // the vendor and rider apps through the customer app's splash screen and
  // logo (and then to the customer login). Null until the role is known.
  static const MethodChannel _appChannel = MethodChannel('zeebac/app');
  static const Map<String, String> _rolePaths = {
    'vendor': '/vendor',
    'delivery': '/delivery',
  };
  String? _startUrl;

  Future<void> _resolveStartUrl() async {
    String role = 'customer';
    try {
      role = (await _appChannel.invokeMethod<String>('role')) ?? 'customer';
    } catch (_) {
      // No channel (e.g. iOS build without flavors): behave as the customer app.
    }
    final base = _initialUrl.replaceAll(RegExp(r'/+$'), '');
    final path = _rolePaths[role];
    if (!mounted) return;
    setState(() => _startUrl = path == null ? _initialUrl : '$base$path');
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _resolveStartUrl();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    super.didChangeAppLifecycleState(state);

    if (state == AppLifecycleState.paused) {
      _lastPausedTime = DateTime.now();
    } else if (state == AppLifecycleState.resumed) {
      if (_lastPausedTime != null) {
        final elapsed = DateTime.now().difference(_lastPausedTime!);
        if (elapsed >= _lockGracePeriod) {
          // Notify the web application to engage the AppLockScreen immediately
          NativeAuthBridge.instance.notifyWeb('native:lockApp', {
            'elapsedSeconds': elapsed.inSeconds,
            'reason': 'background_timeout',
          });
        }
      }
      _lastPausedTime = null;
    }
  }

  Future<bool> _handleWillPop() async {
    if (_webViewController != null && await _webViewController!.canGoBack()) {
      await _webViewController!.goBack();
      return false;
    }
    return true;
  }

  @override
  Widget build(BuildContext context) {
    return WillPopScope(
      onWillPop: _handleWillPop,
      child: Scaffold(
        // Matches the Android launch window and the web app's own background,
        // so the boot sequence never flashes white or black between handovers.
        backgroundColor: _bootBackground,
        body: SafeArea(
          child: Stack(
            children: [
              if (_startUrl != null)
              InAppWebView(
                initialUrlRequest: URLRequest(
                  url: WebUri(_startUrl!),
                ),
                initialSettings: InAppWebViewSettings(
                  useShouldOverrideUrlLoading: true,
                  mediaPlaybackRequiresUserGesture: false,
                  allowsInlineMediaPlayback: true,
                  javaScriptEnabled: true,
                  javaScriptCanOpenWindowsAutomatically: true,
                  domStorageEnabled: true,
                  databaseEnabled: true,
                  cacheEnabled: true,
                  supportMultipleWindows: false,
                  useHybridComposition: true,
                  // A webview paints its own background before the page's first
                  // paint — black on Android by default, which is the flash seen
                  // before the app's splash screen appeared. Transparent lets the
                  // Scaffold's brand background show through until then instead.
                  transparentBackground: true,
                ),
                onWebViewCreated: (controller) {
                  _webViewController = controller;
                  NativeAuthBridge.instance.attachWebView(controller);
                  NativeFileBridge.attachWebView(controller);
                  NativePushBridge.attachWebView(controller);
                },
                // A webview cannot render upi://, tez://, phonepe:// and the
                // like — it has to hand them to the installed app. Without
                // this, every UPI payment button in the app does nothing at
                // all, with no error to show for it.
                shouldOverrideUrlLoading: (controller, action) async {
                  final uri = action.request.url;
                  if (uri == null) return NavigationActionPolicy.ALLOW;

                  // Ordinary web navigation stays inside the webview.
                  if (uri.scheme == 'http' || uri.scheme == 'https' || uri.scheme == 'about') {
                    return NavigationActionPolicy.ALLOW;
                  }

                  // Everything else is an app link: UPI, tel:, mailto:, maps.
                  try {
                    final launched = await launchUrl(
                      Uri.parse(uri.toString()),
                      mode: LaunchMode.externalApplication,
                    );
                    if (!launched && mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(
                          content: Text('No app found to open this payment link.'),
                        ),
                      );
                    }
                  } catch (_) {
                    if (mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(
                          content: Text('Could not open that app. Is it installed?'),
                        ),
                      );
                    }
                  }
                  return NavigationActionPolicy.CANCEL;
                },
                onProgressChanged: (controller, progress) {
                  setState(() {
                    _progress = progress / 100;
                  });
                },
              ),
              if (_progress < 1.0)
                LinearProgressIndicator(
                  value: _progress,
                  backgroundColor: Colors.transparent,
                  valueColor: const AlwaysStoppedAnimation<Color>(Color(0xFF2563EB)),
                  minHeight: 2.5,
                ),
            ],
          ),
        ),
      ),
    );
  }
}
