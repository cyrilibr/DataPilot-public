# Run in a fresh PowerShell process. No pulls, builds, published ports or external mounts.
param([switch]$OperationalOnly)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ((Get-Location).Path -ne $root) { throw 'Run from the DataPilot-backend root' }
$wheel = Join-Path $root '.venv/dp05b1/sqlglot-28.10.1-py3-none-any.whl'
if ((Get-FileHash -LiteralPath $wheel).Hash -ne '214aef51fd4ce16407022f81cfc80c173409dab6d0f6ae18c52b43f43b31d4dd') {
    throw 'Missing or unapproved SQLGlot wheel'
}
$project = 'dp05b2-synthetic-' + [guid]::NewGuid().ToString('N')
$compose = @('compose','-p',$project,'-f','infra/compose.copilot.yaml')
$env:COMPOSE_DISABLE_ENV_FILE = '1'
$env:DP05_WHEEL = $wheel.Replace('\','/')
$names = 'DP05_ADMIN','DP05_LOADER','DP05_DBT','DP05_API','DP05_COPILOT','DP05_KEY'
foreach ($name in $names) {
    [Environment]::SetEnvironmentVariable($name, [guid]::NewGuid().ToString('N'), 'Process')
}
$key = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($key)
$env:DP05_KEY = [BitConverter]::ToString($key).Replace('-', '')
$env:DP05_SCENARIO = 'normal'
$env:DP05_PHASE = if ($OperationalOnly) { 'operational' } else { 'checks' }
function Invoke-IsolatedSuite($service) {
    docker @compose up -d --pull never --no-build --no-deps --force-recreate $service
    if ($LASTEXITCODE) { throw 'Isolated suite failed to start' }
    $container = docker @compose ps -aq $service
    if ($LASTEXITCODE -or !$container) { throw 'Missing suite container' }
    $code = docker wait $container
    if ($LASTEXITCODE) { throw 'Cannot confirm checks completion' }
    docker @compose logs --no-log-prefix $service | Out-Host
    if ($code -ne '0') { throw 'Isolated acceptance stopped' }
}
try {
    docker @compose up --pull never --no-build --wait db
    if ($LASTEXITCODE) { throw 'Isolated bootstrap failed' }
    $network = docker network inspect ($project + '_isolated') --format '{{.Internal}}'
    if ($LASTEXITCODE -or $network -ne 'true') { throw 'Expected an internal-only network' }
    $env:DP05_CLUSTER = docker @compose exec -T db psql -XAt -U postgres -d datapilot -c 'SELECT system_identifier FROM pg_control_system()'
    if ($LASTEXITCODE -or !$env:DP05_CLUSTER) { throw 'Missing cluster identity' }
    Invoke-IsolatedSuite checks
    docker @compose exec -T db sh -c 'psql -X -w -U datapilot_copilot -d datapilot -c SELECT 2>&1 | grep -q pg_hba.conf.*rejects'
    if ($LASTEXITCODE) { throw 'Local socket denial not confirmed' }
    Write-Output 'Local socket rejection confirmed'
    Invoke-IsolatedSuite setup
    docker @compose up -d --pull never --no-build issuer
    if ($LASTEXITCODE) { throw 'Issuer failed to start' }
    try {
        Invoke-IsolatedSuite worker
        # Load a wrong local rule, then restore the file without reloading. Catalog alone now looks safe.
        docker @compose exec -T db sh -ec 'cd $PGDATA && cp pg_hba.conf reviewed && sed -i /local.*all.*datapilot_copilot/s/reject/scram-sha-256/ pg_hba.conf'
        if ($LASTEXITCODE) { throw 'Cannot stage synthetic HBA drift' }
        docker @compose exec -T db psql -X -U postgres -d datapilot -c 'SELECT pg_reload_conf()'
        if ($LASTEXITCODE) { throw 'Cannot load synthetic HBA drift' }
        docker @compose exec -T db sh -ec 'cd $PGDATA && sleep 1 && psql -X -w -U datapilot_copilot -d datapilot -c SELECT 2>&1 | grep -q no.password.supplied && mv reviewed pg_hba.conf'
        if ($LASTEXITCODE) { throw 'Expected an active password challenge' }
        $env:DP05_SCENARIO = 'stale-hba'
        Invoke-IsolatedSuite worker
        docker @compose exec -T db psql -X -U postgres -d datapilot -c 'SELECT pg_reload_conf()'
        if ($LASTEXITCODE) { throw 'Cannot restore synthetic HBA' }
    }
    finally { docker @compose logs --no-log-prefix issuer | Out-Host }
    docker @compose stop issuer
    if ($LASTEXITCODE) { throw 'Cannot stop issuer' }
    if (!$OperationalOnly) {
        $env:DP05_PHASE = 'regress'
        Invoke-IsolatedSuite checks
    }
} finally {
    docker @compose down --volumes --timeout 5
    $cleanup = $LASTEXITCODE
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
}
if ($cleanup) { throw 'Isolated project cleanup failed' }
exit 0
