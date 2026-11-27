#Requires -Version 7.6
#Requires -PSEdition Core
# Project-specific local CA. Never changes machine-wide trust or disables TLS checks.
param([switch]$RemoveTrust)
$ErrorActionPreference = 'Stop'
$null = & (Join-Path $PSScriptRoot 'check-runtime.ps1')
$tlsDirectory = Join-Path $PSScriptRoot '.local/tls'
$trustFile = Join-Path $tlsDirectory 'trust.json'
$store = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root','CurrentUser')
$store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
try {
    if ($RemoveTrust) {
        $store.Close(); $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        $metadata = Get-Content -LiteralPath $trustFile -Raw | ConvertFrom-Json
        $cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new((Join-Path $tlsDirectory 'root.cer'))
        if ($metadata.thumbprint -ne $cert.Thumbprint -or $cert.Subject -notlike 'CN=BankDiploma Local Demo CA *') { throw 'Unexpected CA identity' }
        foreach ($item in $store.Certificates) { if ($item.Thumbprint -eq $cert.Thumbprint) { $store.Remove($item) } }
        Write-Output 'Only this project CA was removed from current-user trust.'
        return
    }
    New-Item -ItemType Directory -Path $tlsDirectory -Force | Out-Null
    if (-not (Test-Path -LiteralPath $trustFile)) {
        $rootKey = [System.Security.Cryptography.RSA]::Create(2048)
        $hash = [System.Security.Cryptography.HashAlgorithmName]::SHA256
        $padding = [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
        $id = [guid]::NewGuid().ToString('N').Substring(0,12)
        $rootRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=BankDiploma Local Demo CA $id",$rootKey,$hash,$padding)
        $rootRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true,$true,0,$true))
        $rootRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign,$true))
        $now = [DateTimeOffset]::UtcNow
        $root = $rootRequest.CreateSelfSigned($now.AddMinutes(-5),$now.AddYears(1))
        $leafKey = [System.Security.Cryptography.RSA]::Create(2048)
        $leafRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost',$leafKey,$hash,$padding)
        $leafRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
        $leafRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature -bor [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment,$true))
        $usages = [System.Security.Cryptography.OidCollection]::new()
        $usages.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1')) | Out-Null
        $leafRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usages,$true))
        $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
        $san.AddDnsName('localhost'); $san.AddIpAddress([System.Net.IPAddress]::Loopback)
        $leafRequest.CertificateExtensions.Add($san.Build())
        $serial = [byte[]]::new(16); [System.Security.Cryptography.RandomNumberGenerator]::Fill($serial)
        $leaf = $leafRequest.Create($root,$now.AddMinutes(-5),$now.AddDays(90),$serial)
        [IO.File]::WriteAllBytes((Join-Path $tlsDirectory 'root.cer'),$root.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert))
        [IO.File]::WriteAllText((Join-Path $tlsDirectory 'root.pem'),$root.ExportCertificatePem()+"`n")
        [IO.File]::WriteAllText((Join-Path $tlsDirectory 'localhost.pem'),$leaf.ExportCertificatePem()+"`n")
        [IO.File]::WriteAllText((Join-Path $tlsDirectory 'localhost-key.pem'),$leafKey.ExportPkcs8PrivateKeyPem()+"`n")
        @{thumbprint=$root.Thumbprint;subject=$root.Subject;leafExpiresUtc=$leaf.NotAfter.ToUniversalTime().ToString('o')} | ConvertTo-Json | Set-Content -LiteralPath $trustFile -Encoding utf8
        $leafKey.Dispose(); $rootKey.Dispose(); $leaf.Dispose(); $root.Dispose()
    }
    $metadata = Get-Content -LiteralPath $trustFile -Raw | ConvertFrom-Json
    if (([DateTime]$metadata.leafExpiresUtc).ToUniversalTime() -le [DateTime]::UtcNow) { throw 'Local certificate expired; remove old trust and explicitly renew the local TLS directory.' }
    $cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new((Join-Path $tlsDirectory 'root.cer'))
    if ($cert.Thumbprint -ne $metadata.thumbprint -or $cert.Subject -notlike 'CN=BankDiploma Local Demo CA *') { throw 'Unexpected CA identity' }
    if (-not ($store.Certificates | Where-Object { $_.Thumbprint -eq $cert.Thumbprint })) {
        $store.Close(); $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite); $store.Add($cert)
    }
    Write-Output 'Project CA trusted for current Windows user; private keys remain in ignored deployment/.local/tls.'
} finally { $store.Close() }
