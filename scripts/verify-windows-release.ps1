param(
  [Parameter(Mandatory=$true)][string]$Setup,
  [Parameter(Mandatory=$true)][string]$Archive,
  [string]$Companion,
  [switch]$PayloadOnly
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Read-ReleaseSigner([string]$File) {
  $signature = Get-AuthenticodeSignature -LiteralPath $File
  if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate -or -not $signature.TimeStamperCertificate) {
    throw 'A required Windows component is unsigned, untrusted, or missing its timestamp.'
  }
  $algorithm = [Security.Cryptography.SHA256]::Create()
  try {
    return [BitConverter]::ToString($algorithm.ComputeHash($signature.SignerCertificate.RawData)).Replace('-','').ToLowerInvariant()
  } finally { $algorithm.Dispose() }
}
if (-not $PayloadOnly) { $publisher = Read-ReleaseSigner $Setup }
# Check the actual installer metadata and compare the embedded archive
# without executing any code from that installer (Windows PowerShell 5.1).
$assembly = [Reflection.Assembly]::ReflectionOnlyLoadFrom([IO.Path]::GetFullPath($Setup))
if (-not $assembly.EntryPoint) { throw 'Missing setup entry point.' }
$payload = $assembly.GetManifestResourceStream('payload.zip')
if (-not $payload -or $payload.Length -ne (Get-Item -LiteralPath $Archive).Length) { throw 'Invalid embedded payload length.' }
try {
  if ((Get-FileHash -Algorithm SHA256 -InputStream $payload).Hash -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $Archive).Hash) {
    throw 'The installer and portable archive do not contain the same release.'
  }
} finally { $payload.Dispose() }
$zip = [IO.Compression.ZipFile]::OpenRead($Archive)
$folder = Join-Path ([IO.Path]::GetTempPath()) ('ade-publisher-' + [Guid]::NewGuid().ToString('N'))
$files = @()
try {
  $null = New-Item -ItemType Directory -Path $folder
  $uninstall = $assembly.GetManifestResourceStream('uninstaller.exe')
  if (-not $uninstall -or $uninstall.Length -lt 2048 -or $uninstall.Length -gt 32MB) { throw 'Invalid embedded uninstaller.' }
  $file = Join-Path $folder 'uninstaller.exe'
  $files += $file
  $dst = [IO.File]::Open($file,[IO.FileMode]::CreateNew)
  try { $uninstall.CopyTo($dst) } finally { $dst.Dispose(); $uninstall.Dispose() }
  $null = [Reflection.AssemblyName]::GetAssemblyName($file)
  if ($PayloadOnly) {
    Write-Output 'Verified setup and uninstaller metadata and embedded ZIP checksum.'
    return
  }
  if ((Read-ReleaseSigner $file) -ne $publisher) { throw 'Uninstaller publisher mismatch.' }
  $expected = @('ade.exe','My Mate ADE.exe','resources/app/dist/agents/ade-job.exe')
  if ($Companion) { $expected += 'resources/app/dist/' + [IO.Path]::GetFileName($Companion) }
  foreach ($name in $expected) {
    $entries = @($zip.Entries | Where-Object { $_.FullName.Replace('\','/') -eq $name })
    if ($entries.Count -ne 1 -or $entries[0].Length -gt 512MB) { throw 'Missing, oversized or ambiguous archive component.' }
    # Use our own regular-file names. Do not extract paths supplied by an archive.
    $file = Join-Path $folder ([IO.Path]::GetFileName($name))
    $files += $file
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0],$file,$false)
    if ($name.EndsWith('.apk')) {
      if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $Companion).Hash) {
        throw 'The desktop package includes a different mobile companion.'
      }
    } elseif ((Read-ReleaseSigner $file) -ne $publisher) {
      throw 'The Windows components are signed by different publishers.'
    }
  }
  [pscustomobject]@{ valid=$true; sha256=$publisher; executables=5; payload=$true; timestamped=$true; companion=[bool]$Companion } | ConvertTo-Json -Compress
} finally {
  $zip.Dispose()
  foreach ($file in $files) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force } }
  if (Test-Path -LiteralPath $folder) { [IO.Directory]::Delete($folder) }
}
