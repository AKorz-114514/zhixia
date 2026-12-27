#requires -Version 5.1
<#
  Zhixia local OCR bridge - Windows PowerShell 5.1 + Windows.Media.Ocr.

  This file is deliberately ASCII-only: Windows PowerShell 5.1 reads BOM-less
  scripts with the ANSI code page, so localized text lives in local-ocr.ts.
  The script prints exactly one UTF-8 JSON object to stdout. Exit code 0 means
  the JSON was produced (it may still be {"ok":false,...}); Node parses both.

  Modes:
    detect    -> { ok, available, languages:[tag], defaultLanguage, maxImageDimension }
    recognize -> { ok, language, width, height, lines:[{ text, x, y, w, h }] }

  Errors: { ok:false, code, message } with code one of OCR_UNAVAILABLE,
  LANGUAGE_UNAVAILABLE, IMAGE_DECODE_FAILED, OCR_FAILED, INVALID_ARGUMENT.
#>
[CmdletBinding()]
param(
  [ValidateSet('detect', 'recognize')]
  [string]$Mode = 'detect',
  [string]$ImagePath = '',
  [string]$Language = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'

try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {
  # Keep going: output may fall back to the console code page, which Node
  # detects as unparseable JSON and reports as INVALID_OUTPUT.
}

$script:AsTaskGeneric = $null

function Write-Json($Object) {
  $json = $Object | ConvertTo-Json -Depth 8 -Compress
  [Console]::Out.WriteLine($json)
}

function Get-ErrorText($ErrorRecord) {
  $message = ''
  if ($null -ne $ErrorRecord -and $null -ne $ErrorRecord.Exception) {
    $message = [string]$ErrorRecord.Exception.Message
    $inner = $ErrorRecord.Exception.InnerException
    if ($null -ne $inner -and $inner.Message) {
      $message = $message + ' / ' + [string]$inner.Message
    }
  }
  if (-not $message) { $message = 'Unknown error' }
  return $message
}

function Fail([string]$Code, [string]$Message) {
  Write-Json ([ordered]@{ ok = $false; code = $Code; message = $Message })
  exit 1
}

function Initialize-WinRt {
  [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapTransform, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Storage.Streams.IRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType = WindowsRuntime]
  if ($null -eq $script:AsTaskGeneric) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $script:AsTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and
        $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
      } | Select-Object -First 1)
  }
  if ($null -eq $script:AsTaskGeneric) { throw 'WinRT AsTask helper not found.' }
}

function Await($Operation, [Type]$ResultType) {
  if ($null -eq $script:AsTaskGeneric) { throw 'WinRT helper is not initialized.' }
  $method = $script:AsTaskGeneric.MakeGenericMethod($ResultType)
  $task = $method.Invoke($null, @($Operation))
  [void]$task.Wait(-1)
  return $task.Result
}

function Find-LanguageByTag($Languages, [string]$Tag) {
  foreach ($lang in $Languages) {
    if ([string]::Equals([string]$lang.LanguageTag, $Tag, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $lang
    }
  }
  return $null
}

function Find-ChineseLanguage($Languages) {
  $preferred = @('zh-Hans-CN', 'zh-Hans', 'zh-CN', 'zh-Hans-SG', 'zh-Hant', 'zh-Hant-TW', 'zh-Hant-HK', 'zh-Hant-MO')
  foreach ($tag in $preferred) {
    $found = Find-LanguageByTag $Languages $tag
    if ($null -ne $found) { return $found }
  }
  foreach ($lang in $Languages) {
    if ([string]$lang.LanguageTag -match '^zh($|-)') { return $lang }
  }
  return $null
}

try {
  Initialize-WinRt
} catch {
  Fail 'OCR_UNAVAILABLE' ('Windows.Media.Ocr could not be loaded: ' + (Get-ErrorText $_))
}

try {
  $languages = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages)
} catch {
  Fail 'OCR_UNAVAILABLE' ('Could not enumerate OCR languages: ' + (Get-ErrorText $_))
}

$availableTags = @()
foreach ($lang in $languages) { $availableTags += [string]$lang.LanguageTag }
$availableText = ($availableTags -join ', ')

if ($Mode -eq 'detect') {
  $defaultLanguage = $null
  try {
    $profileEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -ne $profileEngine) {
      $defaultLanguage = [string]$profileEngine.RecognizerLanguage.LanguageTag
    }
  } catch {
    $defaultLanguage = $null
  }
  $maxDimension = 0
  try { $maxDimension = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension } catch { $maxDimension = 0 }
  Write-Json ([ordered]@{
      ok                = $true
      available         = ($availableTags.Count -gt 0)
      languages         = @($availableTags)
      defaultLanguage   = $defaultLanguage
      maxImageDimension = $maxDimension
    })
  exit 0
}

if (-not $ImagePath) {
  Fail 'INVALID_ARGUMENT' 'ImagePath is required.'
}
try {
  $fullPath = [System.IO.Path]::GetFullPath($ImagePath)
} catch {
  Fail 'INVALID_ARGUMENT' 'ImagePath is not a valid path.'
}
if (-not [System.IO.File]::Exists($fullPath)) {
  Fail 'INVALID_ARGUMENT' 'The image file does not exist.'
}
if ($env:ZHIXIA_OCR_DEBUG_LOG) {
  $info = [System.IO.FileInfo]::new($fullPath)
  Add-Content -LiteralPath $env:ZHIXIA_OCR_DEBUG_LOG -Value ("path=" + $fullPath + " length=" + $info.Length + " cwd=" + [System.IO.Directory]::GetCurrentDirectory())
}

# ---------------------------------------------------------------------------
# Pick the recognizer. No -Language (or empty): require a Chinese recognizer.
# -Language auto: user profile languages. Any other value: exact tag match.
# ---------------------------------------------------------------------------
$engine = $null
try {
  if ($Language -and $Language -ine 'auto') {
    $selected = Find-LanguageByTag $languages $Language
    if ($null -eq $selected) {
      Fail 'LANGUAGE_UNAVAILABLE' ("Requested OCR language '" + $Language + "' is not installed. Available: " + $availableText)
    }
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($selected)
    if ($null -eq $engine) {
      Fail 'OCR_UNAVAILABLE' ("Could not create the OCR engine for '" + $Language + "'.")
    }
  } elseif ($Language -ieq 'auto') {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -eq $engine) {
      Fail 'OCR_UNAVAILABLE' 'No OCR engine matches the user profile languages.'
    }
  } else {
    $chinese = Find-ChineseLanguage $languages
    if ($null -eq $chinese) {
      Fail 'LANGUAGE_UNAVAILABLE' ("No Chinese OCR recognizer is installed; local OCR requires Chinese by default (zh-Hans/zh-Hant). Available: " + $availableText)
    }
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($chinese)
    if ($null -eq $engine) {
      Fail 'OCR_UNAVAILABLE' ("Could not create a Chinese OCR engine for '" + [string]$chinese.LanguageTag + "'.")
    }
  }
} catch {
  Fail 'OCR_UNAVAILABLE' ('Could not create an OCR engine: ' + (Get-ErrorText $_))
}

# ---------------------------------------------------------------------------
# Decode the image. Respect EXIF orientation and scale down when the picture
# exceeds OcrEngine.MaxImageDimension (coordinates are mapped back afterward).
# ---------------------------------------------------------------------------
$srcWidth = 0
$srcHeight = 0
$bitmap = $null
$maxDimension = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
try {
  # Read through .NET and decode from memory. The WinRT StorageFile API can
  # reject files created by Electron child processes even when .NET can read
  # them; avoid it so local OCR works in both the app and standalone runs.
  $bytes = [System.IO.File]::ReadAllBytes($fullPath)
  if ($null -eq $bytes -or $bytes.Length -eq 0) { throw 'The image file is empty.' }
  $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  try {
    $output = $stream.GetOutputStreamAt(0)
    $writer = New-Object Windows.Storage.Streams.DataWriter($output)
    $writer.WriteBytes($bytes)
    [void](Await ($writer.StoreAsync()) ([uint32]))
    [void](Await ($writer.FlushAsync()) ([bool]))
    [void]$writer.DetachStream()
    [void]$stream.Seek(0)
    if ($env:ZHIXIA_OCR_DEBUG_LOG) {
      Add-Content -LiteralPath $env:ZHIXIA_OCR_DEBUG_LOG -Value ("decode-source=memory bytes=" + [string]$bytes.Length)
    }
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $srcWidth = [int]$decoder.OrientedPixelWidth
    $srcHeight = [int]$decoder.OrientedPixelHeight
    if ($srcWidth -le 0 -or $srcHeight -le 0) { throw 'The image has no pixels.' }
    $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
    if ($maxDimension -gt 0 -and ($srcWidth -gt $maxDimension -or $srcHeight -gt $maxDimension)) {
      $scale = [Math]::Min($maxDimension / [double]$srcWidth, $maxDimension / [double]$srcHeight)
      $transform.ScaledWidth = [uint32][Math]::Max(1, [Math]::Floor($srcWidth * $scale))
      $transform.ScaledHeight = [uint32][Math]::Max(1, [Math]::Floor($srcHeight * $scale))
    }
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
        [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,
        $transform,
        [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,
        [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
  } finally {
    $stream.Dispose()
  }
} catch {
  if ($env:ZHIXIA_OCR_DEBUG_LOG) {
    $err = $_
    Add-Content -LiteralPath $env:ZHIXIA_OCR_DEBUG_LOG -Value ("decode-error=" + (Get-ErrorText $err))
    $ex = $err.Exception
    $level = 0
    while ($null -ne $ex -and $level -lt 6) {
      Add-Content -LiteralPath $env:ZHIXIA_OCR_DEBUG_LOG -Value ("  level=" + $level + " type=" + [string]$ex.GetType().FullName + " hresult=" + $ex.HResult + " msg=" + [string]$ex.Message)
      $ex = $ex.InnerException
      $level++
    }
  }
  Fail 'IMAGE_DECODE_FAILED' ('Could not decode the image: ' + (Get-ErrorText $_))
}

# ---------------------------------------------------------------------------
# Recognize and build line bounding boxes (union of the line's word rects).
# ---------------------------------------------------------------------------
try {
  $ocrResult = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
} catch {
  Fail 'OCR_FAILED' ('OCR recognition failed: ' + (Get-ErrorText $_))
}

$ratioX = 1.0
$ratioY = 1.0
try {
  if ($null -ne $bitmap -and $bitmap.PixelWidth -gt 0 -and $bitmap.PixelHeight -gt 0) {
    $ratioX = [double]$srcWidth / [double]$bitmap.PixelWidth
    $ratioY = [double]$srcHeight / [double]$bitmap.PixelHeight
  }
} catch {
  $ratioX = 1.0
  $ratioY = 1.0
}

$lines = @()
foreach ($line in @($ocrResult.Lines)) {
  $entry = [ordered]@{ text = [string]$line.Text }
  $words = @($line.Words)
  if ($words.Count -gt 0) {
    $minX = [double]::MaxValue
    $minY = [double]::MaxValue
    $maxX = 0.0
    $maxY = 0.0
    foreach ($word in $words) {
      $rect = $word.BoundingRect
      $rx = [double]$rect.X
      $ry = [double]$rect.Y
      $rw = [double]$rect.Width
      $rh = [double]$rect.Height
      if ($rx -lt $minX) { $minX = $rx }
      if ($ry -lt $minY) { $minY = $ry }
      if (($rx + $rw) -gt $maxX) { $maxX = $rx + $rw }
      if (($ry + $rh) -gt $maxY) { $maxY = $ry + $rh }
    }
    if ($minX -le $maxX -and $minY -le $maxY) {
      $entry['x'] = [int][Math]::Round($minX * $ratioX)
      $entry['y'] = [int][Math]::Round($minY * $ratioY)
      $entry['w'] = [int][Math]::Round(($maxX - $minX) * $ratioX)
      $entry['h'] = [int][Math]::Round(($maxY - $minY) * $ratioY)
    }
  }
  $lines += $entry
}

Write-Json ([ordered]@{
    ok       = $true
    language = [string]$engine.RecognizerLanguage.LanguageTag
    width    = [int]$srcWidth
    height   = [int]$srcHeight
    lines    = @($lines)
  })
exit 0
