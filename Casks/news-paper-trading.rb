cask "news-paper-trading" do
  version "0.2.5"
  sha256 "5521ef4b50ec915afeb008152f86fdac1eacaeee85b926dc68b7d67159a62d33"

  url "https://github.com/min-guni/AI-auto-trading-system/releases/download/v#{version}/news-paper-trading-mac.zip"
  name "News Paper Trading"
  desc "News-driven paper trading for Korean equities"
  homepage "https://github.com/min-guni/AI-auto-trading-system"

  depends_on formula: ["node", "python"]
  depends_on macos: :ventura

  app "뉴스 모의매매.app"
end
