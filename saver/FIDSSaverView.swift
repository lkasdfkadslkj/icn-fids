import ScreenSaver
import WebKit

// 전광판 페이지를 그대로 띄운다. 주소는 빌드할 때 Info.plist의 FIDSBoardURL에 적힌다(build.sh의 FIDS_SAVER_URL).
// 화면보호기는 입력을 받으면 꺼져 페이지의 설정을 열 수 없으므로, 터미널은 주소로 정한다.
// ?t=ALL은 두 터미널을 한 목록으로 띄우고, ?t=T1·?t=T2는 한 터미널만 띄운다.
private let boardURL: URL = {
  let text = Bundle(for: FIDSSaverView.self).object(forInfoDictionaryKey: "FIDSBoardURL") as? String
  return text.flatMap(URL.init(string:)) ?? URL(string: "about:blank")!
}()
private let retrySeconds: TimeInterval = 30

@objc(FIDSSaverView)
final class FIDSSaverView: ScreenSaverView, WKNavigationDelegate {
  private var webView: WKWebView?
  private var retryTimer: Timer?

  override init?(frame: NSRect, isPreview: Bool) {
    super.init(frame: frame, isPreview: isPreview)
    wantsLayer = true
    layer?.backgroundColor = NSColor.black.cgColor
    // macOS 14부터 화면보호기가 꺼져도 stopAnimation이 오지 않고 뷰가 남는 경우가 있어, 종료 알림도 따로 듣는다.
    DistributedNotificationCenter.default().addObserver(
      self, selector: #selector(screenSaverWillStop),
      name: Notification.Name("com.apple.screensaver.willstop"), object: nil)
    showBoard()
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
  }

  deinit {
    DistributedNotificationCenter.default().removeObserver(self)
  }

  override var hasConfigureSheet: Bool { false }
  override var configureSheet: NSWindow? { nil }

  override func startAnimation() {
    super.startAnimation()
    showBoard()
  }

  override func stopAnimation() {
    super.stopAnimation()
    hideBoard()
  }

  // 시스템 설정의 미리보기는 화면보호기가 꺼진 뒤에도 계속 보여야 한다.
  @objc private func screenSaverWillStop() {
    if !isPreview { hideBoard() }
  }

  private func showBoard() {
    guard webView == nil, bounds.width > 0 else { return }
    // 미리보기 창은 작아서 그대로 띄우면 좁은 화면용 배치가 된다. 실제 화면 크기로 그린 뒤 통째로 줄여서 보여 준다.
    // pageZoom으로 줄이면 WebKit이 글자 크기에 하한을 두어 글자만 칸보다 커지므로, 틀의 좌표계를 늘려서 줄인다.
    let frame = NSView(frame: bounds)
    frame.autoresizingMask = [.width, .height]
    if isPreview, let screen = NSScreen.main, screen.frame.width > bounds.width {
      let scale = bounds.width / screen.frame.width
      frame.setBoundsSize(NSSize(width: bounds.width / scale, height: bounds.height / scale))
    }
    let view = WKWebView(frame: frame.bounds)
    view.autoresizingMask = [.width, .height]
    view.navigationDelegate = self
    view.alphaValue = 0 // 페이지가 뜨기 전의 흰 바탕을 가린다
    // macOS 14부터 화면보호기 창은 다른 프로세스가 대신 화면에 올려서, 창 자체는 가려진 것으로 보고된다.
    // WebKit은 가려진 창의 페이지를 그리지 않고 몇 초 뒤 그려 둔 내용도 버려 회색 화면이 된다. 가림 감지를 꺼서 계속 그리게 한다.
    // 공개되지 않은 설정이라 없는 버전에서는 건너뛴다.
    if view.responds(to: Selector(("_setWindowOcclusionDetectionEnabled:"))) {
      view.setValue(false, forKey: "windowOcclusionDetectionEnabled")
    }
    frame.addSubview(view)
    addSubview(frame)
    webView = view
    view.load(URLRequest(url: boardURL))
  }

  // 남은 뷰가 뒤에서 30초마다 요청을 계속 보내지 않게 페이지를 내린다.
  private func hideBoard() {
    retryTimer?.invalidate()
    retryTimer = nil
    webView?.navigationDelegate = nil
    webView?.stopLoading()
    webView?.superview?.removeFromSuperview()
    webView = nil
  }

  // 페이지를 받은 뒤의 수집 지연·연결 끊김은 페이지가 스스로 표시한다. 여기서는 페이지 자체를 못 받은 경우만 다시 시도한다.
  private func retryLater() {
    guard let view = webView else { return }
    retryTimer?.invalidate()
    retryTimer = Timer.scheduledTimer(withTimeInterval: retrySeconds, repeats: false) { [weak self, weak view] _ in
      DispatchQueue.main.async {
        guard let self, let view, self.webView === view else { return }
        self.retryTimer = nil
        view.load(URLRequest(url: boardURL, cachePolicy: .reloadIgnoringLocalCacheData))
      }
    }
  }

  // HTTP 오류도 HTML을 받으면 didFinish로 끝날 수 있다. 오류 페이지를 표시하지 않고 다시 요청한다.
  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
               decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    guard self.webView === webView else {
      decisionHandler(.cancel)
      return
    }
    if navigationResponse.isForMainFrame,
       let response = navigationResponse.response as? HTTPURLResponse,
       response.statusCode >= 400 {
      decisionHandler(.cancel)
      retryLater()
      return
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard self.webView === webView else { return }
    retryTimer?.invalidate()
    retryTimer = nil
    webView.alphaValue = 1
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    guard self.webView === webView, (error as NSError).code != NSURLErrorCancelled else { return }
    retryLater()
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    guard self.webView === webView, (error as NSError).code != NSURLErrorCancelled else { return }
    retryLater()
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    guard self.webView === webView else { return }
    retryLater()
  }
}
