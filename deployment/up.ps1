#Requires -Version 7.6
#Requires -PSEdition Core
param([switch]$CheckEnvironment)
$ErrorActionPreference = 'Stop'
$vkrRuntime = & (Join-Path $PSScriptRoot 'check-runtime.ps1')
if ($CheckEnvironment) { $vkrRuntime | ConvertTo-Json; return }
$vkrRoot = Split-Path -Parent $PSScriptRoot
Push-Location $vkrRoot
try {
    node deployment/prepare.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Local setup failed' }
    $vkrRuntime | ConvertTo-Json | Set-Content -LiteralPath deployment/.local/runtime.json -Encoding utf8
    & (Join-Path $PSScriptRoot 'prepare-tls.ps1')
    $env:NODE_EXTRA_CA_CERTS = Join-Path $PSScriptRoot '.local/tls/root.pem'
    # Preserve all volumes; do not run the JVM build beside a complete stack.
    docker compose -p bankdiploma-demo --env-file deployment/.local/stack.env -f deployment/compose.yaml -f deployment/compose.https.yaml stop
    if ($LASTEXITCODE -ne 0) { throw 'Stack stop before build failed' }
    ./gradlew.bat :services:banking-core:bootJar :services:notifications:bootJar --console=plain
    if ($LASTEXITCODE -ne 0) { throw 'Core build failed' }
    Push-Location web
    try {
        npm.cmd ci --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Web dependencies failed' }
        npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'Web build failed' }
    } finally { Pop-Location }
    docker compose -p bankdiploma-demo --env-file deployment/.local/stack.env -f deployment/compose.yaml -f deployment/compose.https.yaml up -d --build
    if ($LASTEXITCODE -ne 0) { throw 'Stack startup failed' }
    $vkrReady = $false
    for ($vkrAttempt = 0; $vkrAttempt -lt 60; $vkrAttempt++) {
        try {
            $vkrOidc = Invoke-WebRequest -Uri 'https://localhost:18443/realms/bank/.well-known/openid-configuration' -TimeoutSec 3
            $vkrSchema = docker compose -p bankdiploma-demo --env-file deployment/.local/stack.env -f deployment/compose.yaml -f deployment/compose.https.yaml exec -T postgres psql -U bank -d bank -Atc "SELECT count(*) FROM information_schema.columns WHERE table_name='account' AND column_name='display_reference'"
            $vkrSchemaReady = $LASTEXITCODE -eq 0 -and $vkrSchema.Trim() -eq '1'
            $vkrApiReady = $false
            try { Invoke-WebRequest -Uri 'https://localhost:18448/api/accounts' -TimeoutSec 3 | Out-Null }
            catch { $vkrApiReady = $_.Exception.Response.StatusCode.value__ -eq 401 }
            $vkrNotificationsReady = $false
            try { Invoke-WebRequest -Uri 'https://localhost:18448/api/notifications' -TimeoutSec 3 | Out-Null }
            catch { $vkrNotificationsReady = $_.Exception.Response.StatusCode.value__ -eq 401 }
            if ($vkrOidc.StatusCode -eq 200 -and $vkrSchemaReady -and $vkrApiReady -and $vkrNotificationsReady) { $vkrReady = $true; break }
        } catch { }
        Start-Sleep -Seconds 2
    }
    if (-not $vkrReady) { throw 'Startup timeout. Inspect docker compose logs locally.' }
    & (Join-Path $PSScriptRoot 'maintain.ps1') -AppOrigin 'https://localhost:18448'
    Get-Content -LiteralPath deployment/.local/seed.sql -Raw | docker compose -p bankdiploma-demo --env-file deployment/.local/stack.env -f deployment/compose.yaml -f deployment/compose.https.yaml exec -T postgres psql -v ON_ERROR_STOP=1 -U bank -d bank
    if ($LASTEXITCODE -ne 0) { throw 'Synthetic data initialization failed' }
    Write-Output 'Ready: https://localhost:18448 — credentials are in deployment/.local/users.json'
} finally { Pop-Location }
