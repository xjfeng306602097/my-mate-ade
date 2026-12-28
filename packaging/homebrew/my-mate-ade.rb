cask "my-mate-ade" do
  version "1.0.0"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000" # Populated automatically by CI release job from macOS arm64 artifact

  url "https://github.com/xjfeng306602097/my-mate-ade/releases/download/v#{version}/My-Mate-ADE-#{version}-macOS-arm64.zip"
  name "My Mate ADE"
  desc "Multi-Agent Development Environment and DAG Orchestrator"
  homepage "https://github.com/xjfeng306602097/my-mate-ade"

  app "My Mate ADE.app"
  binary "#{appdir}/My Mate ADE.app/Contents/Resources/ade", target: "ade"
end
