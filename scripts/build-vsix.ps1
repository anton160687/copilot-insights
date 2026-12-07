# Builds a .vsix without npm. The extension has no dependencies and no build step.
param(
    [string]$OutputDir = ""
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoRoot = Split-Path -Parent $PSScriptRoot
$extensionDir = Join-Path $repoRoot 'extension'
$manifestPath = Join-Path $extensionDir 'package.json'

if (-not (Test-Path $manifestPath)) {
    throw "Не найден $manifestPath"
}

$packageText = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
$package = $packageText | ConvertFrom-Json
$version = $package.version
$publisher = $package.publisher
$name = $package.name
$displayName = $package.displayName
$description = $package.description
$engine = $package.engines.vscode

if (-not $OutputDir) {
    $OutputDir = Join-Path $repoRoot 'dist'
}
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$vsixPath = Join-Path $OutputDir ("{0}-{1}.vsix" -f $name, $version)
if (Test-Path $vsixPath) {
    Remove-Item $vsixPath -Force
}

$staging = Join-Path ([System.IO.Path]::GetTempPath()) ("insights-vsix-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging | Out-Null
$extensionStage = Join-Path $staging 'extension'
New-Item -ItemType Directory -Path $extensionStage | Out-Null

Copy-Item (Join-Path $extensionDir 'package.json') $extensionStage
Copy-Item (Join-Path $extensionDir 'extension.js') $extensionStage
Copy-Item (Join-Path $extensionDir 'README.md') $extensionStage -ErrorAction SilentlyContinue
Copy-Item (Join-Path $extensionDir 'src') $extensionStage -Recurse
Copy-Item (Join-Path $extensionDir 'media') $extensionStage -Recurse

# Bundle the daemon so the installed extension is self-contained.
$daemonSource = Join-Path $repoRoot 'daemon\insights'
if (-not (Test-Path $daemonSource)) {
    throw "Не найден $daemonSource"
}
$daemonStage = Join-Path $extensionStage 'daemon\insights'
New-Item -ItemType Directory -Path $daemonStage -Force | Out-Null
Get-ChildItem $daemonSource -Recurse -File |
    Where-Object { $_.FullName -notmatch '__pycache__' -and $_.Extension -eq '.py' } |
    ForEach-Object {
        $relative = $_.FullName.Substring($daemonSource.Length + 1)
        $target = Join-Path $daemonStage $relative
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        Copy-Item $_.FullName $target
    }

$manifest = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$name" Version="$version" Publisher="$publisher" />
    <DisplayName>$displayName</DisplayName>
    <Description xml:space="preserve">$description</Description>
    <Tags>copilot,chat,analytics,tokens</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$engine" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
"@
[System.IO.File]::WriteAllText((Join-Path $staging 'extension.vsixmanifest'), $manifest, (New-Object System.Text.UTF8Encoding($false)))

$contentTypes = @"
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
"@
[System.IO.File]::WriteAllText((Join-Path $staging '[Content_Types].xml'), $contentTypes, (New-Object System.Text.UTF8Encoding($false)))

$zip = [System.IO.Compression.ZipFile]::Open($vsixPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    $files = Get-ChildItem -Path $staging -Recurse -File
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($staging.Length + 1).Replace('\', '/')
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file.FullName, $relative) | Out-Null
    }
}
finally {
    $zip.Dispose()
    Remove-Item $staging -Recurse -Force
}

$size = [math]::Round((Get-Item $vsixPath).Length / 1KB, 1)
Write-Output "Готово: $vsixPath ($size KB)"
Write-Output "Установка: code --install-extension `"$vsixPath`""
