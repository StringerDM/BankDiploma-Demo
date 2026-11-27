#Requires -Version 7.6
#Requires -PSEdition Core
param([string]$Project = 'bankdiploma-demo', [string]$AppOrigin = 'https://localhost:18448')
$ErrorActionPreference = 'Stop'
$null = & (Join-Path $PSScriptRoot 'check-runtime.ps1')
if ($Project -ne 'bankdiploma-demo') { throw 'Unsupported maintenance project' }
if ($AppOrigin -notmatch '^https://localhost:[0-9]{1,5}$' -or ([uri]$AppOrigin).Port -lt 1) { throw 'Unsupported local app origin' }
docker run --rm --memory 128m --memory-swap 128m --cpus 0.25 --network "${Project}_default" --env "BANK_DEMO_APP_ORIGIN=$AppOrigin" --mount "type=bind,source=$PSScriptRoot,target=/deployment" node:24.16.0-alpine node /deployment/maintenance.mjs
if ($LASTEXITCODE -ne 0) { throw 'Private maintenance failed' }
