#Requires -Version 7.6
#Requires -PSEdition Core
param([switch]$Json)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion -lt [Version]'7.6.5') {
    throw 'BankDiploma requires PowerShell Core 7.6.5 or later. Run pwsh -File ./deployment/up.ps1.'
}
if (-not [System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([System.Runtime.InteropServices.OSPlatform]::Windows)) {
    throw 'The local certificate workflow is tested on Windows only.'
}
# Probe the actual crypto calls in memory, without accessing trust or local files.
$vkrProbeKey = [System.Security.Cryptography.RSA]::Create(2048)
try {
    $vkrProbeRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=BankDiploma Runtime Probe',$vkrProbeKey,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $vkrProbeCertificate = $vkrProbeRequest.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-1),[DateTimeOffset]::UtcNow.AddMinutes(1))
    try {
        $null = $vkrProbeCertificate.ExportCertificatePem()
        $null = $vkrProbeKey.ExportPkcs8PrivateKeyPem()
    } finally { $vkrProbeCertificate.Dispose() }
} finally { $vkrProbeKey.Dispose() }
$vkrRuntime = [ordered]@{
    powerShell = $PSVersionTable.PSVersion.ToString()
    edition = $PSVersionTable.PSEdition
    dotNet = [System.Runtime.InteropServices.RuntimeInformation]::FrameworkDescription
    os = [System.Runtime.InteropServices.RuntimeInformation]::OSDescription
    minimumPowerShell = '7.6.5'
    cryptoProbe = 'passed; ephemeral objects only, no trust or filesystem mutation'
}
if ($Json) { $vkrRuntime | ConvertTo-Json -Compress } else { [PSCustomObject]$vkrRuntime }
