[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$QtRoot,
  [Parameter(Mandatory=$true)][string]$DependencyRoot,
  [string]$BuildDirectory, [string]$InstallDirectory,
  [ValidateRange(1,8)][int]$Parallel=2, [switch]$ConfigureOnly
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
if (-not $BuildDirectory) { $BuildDirectory=Join-Path $root 'build/editor' }
if (-not $InstallDirectory) { $InstallDirectory=Join-Path $root 'install' }
$qt=(Resolve-Path -LiteralPath $QtRoot).Path
$deps=(Resolve-Path -LiteralPath $DependencyRoot).Path
$cmake=(Get-Command cmake.exe -CommandType Application -ErrorAction SilentlyContinue|Select-Object -First 1).Source
if (-not $cmake) {
  $where=Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  $vs=& $where -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if(-not $vs){throw 'Install Visual Studio 2022 C++ with the CMake tools.'}
  $cmake=Join-Path $vs 'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe'
}
$env:PATH="$qt\bin;$deps\bin;$deps\Python;$env:PATH"
$cmargs=@('-S',(Join-Path $root 'lyx'),'-B',$BuildDirectory,'-G','Visual Studio 17 2022','-A','x64', "-DCMAKE_PREFIX_PATH=$qt","-DCMAKE_INSTALL_PREFIX=$InstallDirectory","-DLYX_INSTALL_PREFIX=$InstallDirectory","-DGNUWIN32_DIR=$deps",'-DSUPERLYX_BUILD_COMMIT=public-0.1.0','-DLYX_USE_QT=QT6','-DLYX_INSTALL=ON','-DLYX_CONSOLE=OFF','-DLYX_EXTERNAL_DTL=OFF','-DLYX_ENABLE_EXPORT_TESTS=OFF','-DLYX_ENABLE_KEYTESTS=OFF')
& $cmake @cmargs
if($LASTEXITCODE -ne 0){throw 'CMake configure failed; see its diagnostics.'}
if($ConfigureOnly){return}
& $cmake --build $BuildDirectory --config Release --target LyX tex2lyx --parallel $Parallel
if($LASTEXITCODE -ne 0){throw 'Native build failed.'}
Write-Host 'Built editor and converter. See docs/BUILD.md before staging a runtime.'
