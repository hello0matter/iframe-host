$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dist = Join-Path $root "dist"
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$stage = Join-Path $dist "iframe-host-package"
$archive = Join-Path $dist ("iframe-host-" + $stamp + ".zip")

if (Test-Path $stage) {
    Remove-Item -LiteralPath $stage -Recurse -Force
}

New-Item -ItemType Directory -Path $stage | Out-Null

$items = @(
    "check-config.js",
    "config.example.json",
    "package.json",
    "package-lock.json",
    "README.md",
    "server.js",
    "captcha-service.js",
    "api-proxy.js",
    "callback-service.js",
    "callback-routes.js",
    "site-checkout.js",
    "callback-script-worker.js",
    "test-callback-service.js",
    "test-callback-migration.js",
    "test-api-proxy.js",
    "test-admin-ui.js",
    "test-captcha-service.js",
    "test-captcha-client.js",
    "public",
    "deploy"
)

foreach ($item in $items) {
    Copy-Item -LiteralPath (Join-Path $root $item) -Destination $stage -Recurse -Force
}

if (Test-Path $archive) {
    Remove-Item -LiteralPath $archive -Force
}

Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $archive -CompressionLevel Optimal
Remove-Item -LiteralPath $stage -Recurse -Force

Write-Host ("Created archive: " + $archive)
