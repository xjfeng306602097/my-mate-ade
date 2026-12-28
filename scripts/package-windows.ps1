param(
  [switch]$Public,
  [switch]$RequireSign,
  [ValidateSet('public', 'personal')]
  [string]$Profile = ''
)
$ErrorActionPreference = 'Stop'
$isPublic = $Public -or ($Profile -eq 'public') -or ($env:CI -eq 'true')
if ($Profile -eq 'personal' -and ($Public -or $env:CI -eq 'true')) {
  throw 'Cannot combine -Profile personal with -Public or CI=true'
}
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$stage = Join-Path $root ('tmp\windows-package-' + [guid]::NewGuid().ToString('N'))
$localRelay = Join-Path $root 'hosted-relay.local.json'
$hasPersonalRelay = (-not $isPublic) -and (Test-Path -LiteralPath $localRelay)
$suffix = if ($hasPersonalRelay) { '-personal' } else { '' }
$out = Join-Path $root "dist\My-Mate-ADE-Windows-x64$suffix.zip"
if (-not $stage.StartsWith((Join-Path $root 'tmp\windows-package-'), [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe stage path' }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
function Copy-Selected($source, $destination, $predicate) {
  $source = [IO.Path]::GetFullPath($source)
  Get-ChildItem -LiteralPath $source -File -Recurse | Where-Object $predicate | ForEach-Object {
    $relative = $_.FullName.Substring($source.Length).TrimStart('\')
    $target = Join-Path $destination $relative
    New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
    Copy-Item -LiteralPath $_.FullName -Destination $target
  }
}
$electron = Join-Path $root 'node_modules\electron\dist'
Copy-Selected $electron $stage { $_.FullName -notmatch '[\\/](log|resources)[\\/]' }
Rename-Item -LiteralPath (Join-Path $stage 'electron.exe') -NewName 'My Mate ADE.exe'
$app = Join-Path $stage 'resources\app'
New-Item -ItemType Directory -Force -Path $app | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'package.json') -Destination $app
foreach ($legalFile in @('LICENSE', 'NOTICE', 'TRADEMARK.md')) {
  $legalSrc = Join-Path $root $legalFile
  if (Test-Path -LiteralPath $legalSrc) { Copy-Item -LiteralPath $legalSrc -Destination $app }
}
if ($hasPersonalRelay) {
  Write-Warning 'PERSONAL BUILD: embedding hosted-relay.local.json into personal archive (DO NOT DISTRIBUTE PUBLICLY).'
  Copy-Item -LiteralPath $localRelay -Destination (Join-Path $app 'hosted-relay.local.json')
} else {
  Remove-Item -LiteralPath (Join-Path $app 'hosted-relay.local.json') -Force -ErrorAction SilentlyContinue
}
node (Join-Path $root 'scripts/prepare-preview.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Unable to prepare web vendor assets' }
node (Join-Path $root 'scripts/build-info.mjs') --client
if ($LASTEXITCODE -ne 0) { throw 'Unable to identify client sources' }
node (Join-Path $root 'node_modules/typescript/bin/tsc') -p (Join-Path $root 'tsconfig.json') --outDir (Join-Path $app 'dist')
if ($LASTEXITCODE -ne 0) { throw 'TypeScript build failed' }
Get-ChildItem -LiteralPath (Join-Path $app 'dist') -File -Recurse | Where-Object { $_.Extension -notin '.js','.cjs' -or $_.Name -match '(?i)\.(test|spec)\.' } | Remove-Item -Force
if (!(Test-Path -LiteralPath (Join-Path $app 'dist\dag\team-test.js'))) { throw 'Missing team test runner' }
node (Join-Path $root 'scripts/build-windows-job.mjs') $app
if ($LASTEXITCODE -ne 0) { throw 'Windows CLI launcher build failed' }
Copy-Selected (Join-Path $root 'web') (Join-Path $app 'web') { ($_.Extension -in '.js','.css','.html','.svg','.png','.webmanifest' -or $_.Name -like '*.LICENSE.txt') -and $_.Name -notmatch '(?i)(test|spec)' }
New-Item -ItemType Directory -Force -Path (Join-Path $app 'scripts') | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'scripts\ade-cli.mjs') -Destination (Join-Path $app 'scripts\ade-cli.mjs')
@(
  '@echo off',
  'setlocal',
  'set ELECTRON_RUN_AS_NODE=1',
  '"%~dp0My Mate ADE.exe" "%~dp0resources\app\scripts\ade-cli.mjs" %*'
) | Set-Content -LiteralPath (Join-Path $stage 'ade.cmd') -Encoding ASCII
foreach ($name in @('https-proxy-agent','agent-base','debug','ms','ws','qrcode-generator','proxy-agent-negotiate','ignore')) {
  $src = Join-Path $root "node_modules\$name"
  if (!(Test-Path -LiteralPath $src)) { throw "Missing dependency $name" }
  Copy-Selected $src (Join-Path $app "node_modules\$name") { $_.FullName -notmatch '[\\/](test|tests|__tests__|example|examples|experiment|coverage)[\\/]' -and ($_.Extension -in '.js','.cjs','.mjs','.json' -or $_.Name -match '^(?i:licen[cs]e|copying|notice)(\..*)?$') }
}
# Both MIT packages declare a license in their manifest but omit the standalone
# text from the npm archive. Include each notice with the standard MIT terms.
$mitTemplate = @'
MIT License

__COPYRIGHT__

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
'@
$notice = @{
  'qrcode-generator' = "Copyright (c) 2009 Kazuhiko Arase`nCopyright (c) 2011 Kazuhiko Arase"
  'proxy-agent-negotiate' = 'Copyright (c) Nathan Rajlich <nathan@tootallnate.net>'
}
foreach ($name in $notice.Keys) {
  $moduleRoot = Join-Path $app "node_modules\$name"
  $manifest = Get-Content -LiteralPath (Join-Path $moduleRoot 'package.json') -Raw | ConvertFrom-Json
  if ($manifest.license -ne 'MIT') { throw "Check licensing for $name" }
  $mitTemplate.Replace('__COPYRIGHT__', $notice[$name]) |
    Set-Content -LiteralPath (Join-Path $moduleRoot 'LICENSE') -Encoding UTF8
}
node (Join-Path $root 'scripts/prepare-terminal.mjs') $app
if ($LASTEXITCODE -ne 0) { throw 'Unable to bundle terminal runtime' }
node (Join-Path $root 'scripts/stage-companions.mjs') $app
if ($LASTEXITCODE -ne 0) { throw 'Unable to bundle relay or Android assets' }
if ($isPublic -and (Test-Path -LiteralPath (Join-Path $app 'hosted-relay.local.json'))) {
  throw 'Public build safety check failed: hosted-relay.local.json must not be present in public archive.'
}
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }

# Generate multi-resolution Windows .ico from web/icon-512.png for shortcuts and Setup.exe
$iconPng = Join-Path $root 'web\icon-512.png'
$icoPath = Join-Path $stage 'My Mate ADE.ico'
if (Test-Path -LiteralPath $iconPng) {
  Add-Type -AssemblyName System.Drawing
  $srcBmp = [System.Drawing.Bitmap]::new($iconPng)
  try {
    $sizes = @(256, 64, 48, 32, 16)
    $frames = New-Object System.Collections.Generic.List[byte[]]
    foreach ($sz in $sizes) {
      $dstBmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      try {
        $g = [System.Drawing.Graphics]::FromImage($dstBmp)
        try {
          $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
          $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
          $g.DrawImage($srcBmp, 0, 0, $sz, $sz)
        } finally { $g.Dispose() }
        $ms = New-Object System.IO.MemoryStream
        $dstBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $frames.Add($ms.ToArray())
        $ms.Dispose()
      } finally { $dstBmp.Dispose() }
    }
    $icoStream = [System.IO.File]::Create($icoPath)
    $bw = New-Object System.IO.BinaryWriter($icoStream)
    try {
      $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
      $offset = 6 + (16 * $sizes.Count)
      for ($i = 0; $i -lt $sizes.Count; $i++) {
        $sz = $sizes[$i]
        $len = $frames[$i].Length
        $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
        $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
        $bw.Write([byte]0); $bw.Write([byte]0)
        $bw.Write([uint16]1); $bw.Write([uint16]32)
        $bw.Write([uint32]$len); $bw.Write([uint32]$offset)
        $offset += $len
      }
      foreach ($frame in $frames) { $bw.Write($frame) }
    } finally {
      $bw.Dispose()
      $icoStream.Dispose()
    }
  } finally {
    $srcBmp.Dispose()
  }
}

# Optional Windows Authenticode signing (fail-closed when -RequireSign is passed)
$hasPfxPath = -not [string]::IsNullOrWhiteSpace($env:WINDOWS_CERT_PFX_PATH)
$hasPfxB64 = -not [string]::IsNullOrWhiteSpace($env:WINDOWS_CERT_PFX_B64)
$hasCertPass = -not [string]::IsNullOrWhiteSpace($env:WINDOWS_CERT_PASSWORD)
$shouldSign = ($hasPfxPath -or $hasPfxB64 -or $RequireSign)
$signtool = $null
if ($shouldSign) {
  if (-not $hasCertPass -or (-not $hasPfxPath -and -not $hasPfxB64)) {
    throw 'Windows Authenticode signing requires WINDOWS_CERT_PFX_PATH (or WINDOWS_CERT_PFX_B64) and WINDOWS_CERT_PASSWORD.'
  }
  $signtool = (Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $signtool) {
    $kitCandidate = Get-ChildItem -Path 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe' -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending | Select-Object -First 1
    if ($kitCandidate) { $signtool = $kitCandidate.FullName }
  }
  if (-not $signtool) { throw 'signtool.exe not found in PATH or Windows Kits 10.' }
}
function Invoke-AuthenticodeSign([string]$targetBinary) {
  if (-not $shouldSign) { return }
  $pfxFile = if ($hasPfxPath) { $env:WINDOWS_CERT_PFX_PATH } else { Join-Path $env:TEMP ('ade-sign-' + [guid]::NewGuid().ToString('N') + '.pfx') }
  $tempPfxCreated = (-not $hasPfxPath)
  try {
    if ($tempPfxCreated) {
      [IO.File]::WriteAllBytes($pfxFile, [Convert]::FromBase64String($env:WINDOWS_CERT_PFX_B64))
    }
    if (-not (Test-Path -LiteralPath $pfxFile)) { throw "Signing certificate not found: $pfxFile" }
    $tsUrl = if ($env:WINDOWS_SIGN_TIMESTAMP_URL) { $env:WINDOWS_SIGN_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
    & $signtool sign /f $pfxFile /p $env:WINDOWS_CERT_PASSWORD /fd SHA256 /tr $tsUrl /td SHA256 $targetBinary
    if ($LASTEXITCODE -ne 0) { throw "signtool sign failed with exit code $LASTEXITCODE" }
    & $signtool verify /pa $targetBinary
    if ($LASTEXITCODE -ne 0) { throw "signtool verify failed with exit code $LASTEXITCODE" }
    Write-Output "Authenticode signed and verified: $targetBinary"
  } finally {
    if ($tempPfxCreated -and (Test-Path -LiteralPath $pfxFile)) {
      Remove-Item -LiteralPath $pfxFile -Force -ErrorAction SilentlyContinue
    }
  }
}

# WinGet portable aliases must point to executables, never batch files.
$fwDir = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $fwDir 'csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
  $csc = (Get-Command csc.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
if (-not $csc) { throw 'Windows C# compiler (csc.exe) not found in .NET Framework64.' }
$cliExe = Join-Path $stage 'ade.exe'
$cliMetadata = Join-Path $root ('tmp\cli-version-' + [guid]::NewGuid().ToString('N') + '.cs')
try {
  @(
    'using System.Reflection;',
    '[assembly: AssemblyTitle("My Mate ADE CLI")]',
    '[assembly: AssemblyDescription("My Mate ADE command-line client")]',
    '[assembly: AssemblyCompany("shaw1993")]',
    '[assembly: AssemblyProduct("My Mate ADE")]',
    ('[assembly: AssemblyVersion("' + $version + '.0")]'),
    ('[assembly: AssemblyFileVersion("' + $version + '.0")]'),
    ('[assembly: AssemblyInformationalVersion("' + $version + '")]')
  ) | Set-Content -LiteralPath $cliMetadata -Encoding UTF8
  & $csc /nologo /target:exe /platform:x64 /optimize+ "/out:$cliExe" $cliMetadata (Join-Path $root 'scripts\windows-cli.cs')
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $cliExe)) { throw 'Failed to build ade.exe' }
} finally {
  Remove-Item -LiteralPath $cliMetadata -Force -ErrorAction SilentlyContinue
}
Invoke-AuthenticodeSign $cliExe
Invoke-AuthenticodeSign (Join-Path $stage 'My Mate ADE.exe')
Invoke-AuthenticodeSign (Join-Path $app 'dist\agents\ade-job.exe')
# Signing changes the launcher's bytes. Fingerprint the final distribution.
node (Join-Path $root 'scripts/build-info.mjs') $app
if ($LASTEXITCODE -ne 0) { throw 'Unable to verify staged runtime' }

# Exercise the actual signed/staged entry point from outside its install directory.
# Do not publish a portable alias when the console host cannot start.
$cliInfo = (Get-Item -LiteralPath $cliExe).VersionInfo
if ($cliInfo.ProductVersion -ne $version -or $cliInfo.FileVersion -ne "$version.0") {
  throw 'Staged ade.exe version differs from package.json'
}
node -e "const cp = require('node:child_process'); const text = cp.execFileSync(process.argv[1], ['--version'], {windowsHide:true, timeout:120000, encoding:'utf8'}); if (text.trim() !== 'my-mate-ade ' + process.argv[2]) throw new Error('Wrong staged CLI version')" $cliExe $version
if ($LASTEXITCODE -ne 0) { throw 'Staged ade.exe failed its version check' }
Write-Output "Verified portable CLI: my-mate-ade $version"

function Write-Sha256Sidecar([string]$filePath) {
  Get-FileHash -LiteralPath $filePath -Algorithm SHA256 | ForEach-Object {
    $_.Hash.ToLowerInvariant() + '  ' + (Split-Path -Leaf $filePath)
  } | Set-Content -LiteralPath ($filePath + '.sha256') -Encoding ASCII
}

Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $out -CompressionLevel Optimal -Force
Write-Sha256Sidecar $out
Write-Output "Archive: $out"
$versioned = Join-Path $root "dist\My-Mate-ADE-$version-Windows-x64$suffix.zip"
Copy-Item -LiteralPath $out -Destination $versioned -Force
Write-Sha256Sidecar $versioned
Write-Output "Versioned archive: $versioned"

# Build single-file native Windows Setup.exe installer using built-in .NET Framework csc.exe
$installerSrc = Join-Path $root 'scripts\windows-installer.cs'
if (-not (Test-Path -LiteralPath $installerSrc)) { throw "Missing installer source: $installerSrc" }
$sfxWork = Join-Path $root ('tmp\windows-sfx-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $sfxWork -Force | Out-Null
try {
  $metaCs = Join-Path $sfxWork 'BuildMeta.cs'
  $isPersonalLiteral = if ($hasPersonalRelay) { 'true' } else { 'false' }
  @(
    'using System.Reflection;',
    '[assembly: AssemblyTitle("My Mate ADE Setup")]',
    '[assembly: AssemblyDescription("My Mate ADE Windows Installer")]',
    '[assembly: AssemblyCompany("shaw1993")]',
    '[assembly: AssemblyProduct("My Mate ADE")]',
    "[assembly: AssemblyVersion(`"$version.0`")]",
    "[assembly: AssemblyFileVersion(`"$version.0`")]",
    'internal static class BuildMeta {',
    "  internal const string AppVersion = `"$version`";",
    "  internal const bool IsPersonal = $isPersonalLiteral;",
    '}'
  ) | Set-Content -LiteralPath $metaCs -Encoding UTF8

  $refs = @(
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    ('/r:' + (Join-Path $fwDir 'System.IO.Compression.dll')),
    ('/r:' + (Join-Path $fwDir 'System.IO.Compression.FileSystem.dll'))
  )
  $sfxIcon = Join-Path $sfxWork 'app.ico'
  $hasIcon = Test-Path -LiteralPath $icoPath
  if ($hasIcon) { Copy-Item -LiteralPath $icoPath -Destination $sfxIcon -Force }

  $uninstExe = Join-Path $sfxWork 'uninstaller.exe'
  $uninstArgs = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/define:UNINSTALLER') + $refs
  if ($hasIcon) { $uninstArgs += ("/win32icon:" + $sfxIcon) }
  $uninstArgs += @("/out:$uninstExe", $metaCs, $installerSrc)
  & $csc @uninstArgs
  if ($LASTEXITCODE -ne 0) { throw "Failed to compile uninstaller.exe (exit code $LASTEXITCODE)" }
  Invoke-AuthenticodeSign $uninstExe

  $setupName = "My-Mate-ADE-Windows-x64$suffix-Setup.exe"
  $setupOut = Join-Path $sfxWork $setupName
  $setupArgs = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+') + $refs
  if ($hasIcon) { $setupArgs += ("/win32icon:" + $sfxIcon) }
  $setupArgs += @("/resource:$out,payload.zip", "/resource:$uninstExe,uninstaller.exe", "/out:$setupOut", $metaCs, $installerSrc)
  # A compiler success with a large managed resource may still be missing
  # metadata. Exit the inspection process before signing or copying the file.
  foreach ($alignment in @(4096, 512)) {
    & $csc @setupArgs "/filealign:$alignment"
    if ($LASTEXITCODE -ne 0) { throw "Failed to compile Setup.exe (exit code $LASTEXITCODE)" }
    & powershell.exe -NoProfile -NonInteractive -File (Join-Path $root 'scripts/verify-windows-release.ps1') -Setup $setupOut -Archive $out -PayloadOnly
    if ($LASTEXITCODE -eq 0) { break }
    if ($alignment -eq 512) { throw 'Setup metadata or payload failed inspection. No installer was published.' }
    Write-Warning 'Setup failed inspection. Recompiling with standard file alignment.'
  }
  Invoke-AuthenticodeSign $setupOut

  if ($isPublic) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zipCheck = [System.IO.Compression.ZipFile]::OpenRead($out)
    try {
      foreach ($entry in $zipCheck.Entries) {
        if ($entry.FullName -match '(?i)hosted-relay\.local\.json$') {
          Remove-Item -LiteralPath $setupOut -Force -ErrorAction SilentlyContinue
          throw 'Public Setup.exe safety check failed: hosted-relay.local.json leaked into public payload.'
        }
      }
    } finally {
      $zipCheck.Dispose()
    }
  }

  Copy-Item -LiteralPath $setupOut -Destination (Join-Path $root "dist\$setupName") -Force
  $setupOut = Join-Path $root "dist\$setupName"
  Write-Sha256Sidecar $setupOut
  Write-Output "Installer: $setupOut"
  $versionedSetup = Join-Path $root "dist\My-Mate-ADE-$version-Windows-x64$suffix-Setup.exe"
  Copy-Item -LiteralPath $setupOut -Destination $versionedSetup -Force
  Write-Sha256Sidecar $versionedSetup
  Write-Output "Versioned installer: $versionedSetup"
} finally {
  Remove-Item -LiteralPath $sfxWork -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output "Stage: $stage"
