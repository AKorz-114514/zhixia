param(
  [Parameter(Mandatory = $true)]
  [string]$PfxPath,

  [string]$PfxPassword,

  [string]$Target = (Join-Path (Split-Path -Parent $PSScriptRoot) 'dist\win-unpacked\zhixia.exe'),

  [string]$TimestampServer = 'http://timestamp.digicert.com'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $PfxPath)) {
  throw "PFX not found: $PfxPath"
}
if (-not (Test-Path -LiteralPath $Target)) {
  throw "Target EXE not found: $Target"
}

if (-not $PfxPassword) {
  $secure = Read-Host 'PFX password' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $PfxPassword = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

$flags = [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::PersistKeySet
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($PfxPath, $PfxPassword, $flags)
if (-not $cert.HasPrivateKey) {
  throw 'The certificate has no private key. Export a PFX that includes the private key.'
}

$codeSigningOid = '1.3.6.1.5.5.7.3.3'
if (-not ($cert.EnhancedKeyUsageList | Where-Object { $_.ObjectId -eq $codeSigningOid })) {
  Write-Warning 'The certificate has no Code Signing EKU; Windows may reject the signature.'
}

Write-Host "Signing $Target"
$result = Set-AuthenticodeSignature -FilePath $Target -Certificate $cert -TimestampServer $TimestampServer -HashAlgorithm SHA256
if ($result.Status -ne 'Valid') {
  throw "Signing failed: $($result.Status) - $($result.StatusMessage)"
}

$result | Format-List Status, StatusMessage, SignerCertificate, TimeStamperCertificate
Write-Host 'Signature is valid. Do not distribute the PFX: it contains your private key.'
