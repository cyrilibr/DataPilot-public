# Fresh PowerShell process only. No pulls, builds, exposed ports or external projects.
param([ValidateSet('none','recover','issuer','orphan','supervisor','proxy')][string]$Scenario = 'none')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ((Get-Location).Path -ne $root) { throw 'Run at backend root' }
if ($env:DOCKER_HOST -or $env:DOCKER_CONTEXT -or $env:COMPOSE_PROFILES) { throw 'Unexpected Docker overrides' }
function Invoke-CandidateDocker {
    docker @args
    if ($LASTEXITCODE) { throw 'Candidate Docker command failed' }
}
$endpoint = Invoke-CandidateDocker context inspect --format '{{.Endpoints.docker.Host}}'
if ($endpoint -notin 'npipe:////./pipe/dockerDesktopLinuxEngine','npipe:////./pipe/docker_engine') { throw 'Local Linux Docker required' }
$info = Invoke-CandidateDocker info --format '{{.OSType}} {{.MemTotal}} {{.NCPU}}'
$osType,$memory,$cores = $info.Split(' ')
if ($osType -ne 'linux' -or [long]$memory -lt 4GB -or [int]$cores -lt 2 -or
    (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory -lt (4GB / 1KB)) { throw 'Require 4 GiB free host RAM and 4 GiB / 2 CPUs in Docker' }
$project = 'dp05b5-synthetic-' + [guid]::NewGuid().ToString('N')
Write-Host "Disposable project $project"
$env:COMPOSE_DISABLE_ENV_FILE = '1'
$env:DP05_CLUSTER = 'unset'
$wheel = Join-Path $root '.venv/dp05b1/sqlglot-28.10.1-py3-none-any.whl'
if ((Get-FileHash $wheel).Hash -ne '214aef51fd4ce16407022f81cfc80c173409dab6d0f6ae18c52b43f43b31d4dd') { throw 'Wheel mismatch' }
$env:DP05_WHEEL = $wheel.Replace('\','/')
$compose = @('compose','-p',$project,'-f','infra/compose.candidate.yaml','--profile','isolated')
function Invoke-CandidateService {
    Invoke-CandidateDocker @compose @args
}
$config = Invoke-CandidateService --profile '*' config --format json | ConvertFrom-Json
if ($config.name -ne $project) { throw 'Project mismatch' }
foreach ($net in $config.networks.PSObject.Properties.Value) {
    if (!$net.internal -or $net.external -or !$net.name.StartsWith($project + '_')) { throw 'Network boundary' }
}
foreach ($volume in $config.volumes.PSObject.Properties.Value) {
    if ($volume.external -or $volume.driver_opts -or !$volume.name.StartsWith($project + '_')) { throw 'Volume boundary' }
}
foreach ($service in $config.services.PSObject.Properties.Value) {
    if ($service.ports -or $service.privileged -or $service.build -or $service.pull_policy -ne 'never' -or
        ($service.network_mode -and $service.network_mode -ne 'none')) { throw 'Unsafe service' }
    foreach ($mount in $service.volumes) {
        if ($mount.type -eq 'volume' -and $config.volumes.($mount.source)) { continue }
        if ($mount.type -ne 'bind' -or !$mount.read_only -or
            !(Resolve-Path -LiteralPath $mount.source).Path.StartsWith($root + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected mount' }
    }
}
foreach ($image in ($config.services.PSObject.Properties.Value.image | Sort-Object -Unique)) {
    Invoke-CandidateDocker image inspect --format '{{.Id}}' $image
}
# Verify routes and capacity manually as well. Docker must reject conflicting IPAM.
if (Invoke-CandidateDocker ps -aq --filter "label=com.docker.compose.project=$project") { throw 'Project occupied' }
$python = (Resolve-Path '.venv/dp05b1/local/Scripts/python.exe').Path
$env:DP05_GENERATION = [guid]::NewGuid().ToString('N')
Invoke-CandidateService run --rm --no-deps setup
Invoke-CandidateService up --wait --no-deps db
if ((Invoke-CandidateDocker network inspect "${project}_private" --format '{{.Internal}}') -ne 'true') { throw 'DB network' }
$env:DP05_CLUSTER = Invoke-CandidateService exec -T db psql -XAt -U postgres -d datapilot -c 'SELECT system_identifier FROM pg_control_system()'
if ($env:DP05_CLUSTER -notmatch '^[1-9][0-9]{0,19}$') { throw 'Cluster identity' }
Write-Host "Synthetic cluster $env:DP05_CLUSTER generation $env:DP05_GENERATION"
Invoke-CandidateService up -d --no-deps analytics router
foreach ($name in 'private','reports','entry') {
    if ((Invoke-CandidateDocker network inspect "${project}_$name" --format '{{.Internal}}') -ne 'true') { throw 'Public network' }
}
Invoke-CandidateService run --rm --no-deps probe closed
& $python -I -B infra/candidate_supervisor.py $project $Scenario
if ($LASTEXITCODE) {
    # Independent of the Python supervisor's finally block. Never re-arm after a failure.
    $workerId = Invoke-CandidateService ps -aq worker
    if ($workerId -cmatch '^[0-9a-f]{64}$') {
        $labels = Invoke-CandidateDocker inspect --format '{{json .Config.Labels}}' $workerId | ConvertFrom-Json
        if ($labels.'com.docker.compose.project' -ceq $project -and $labels.'dp.generation' -cmatch '^[0-9a-f]{32}$') {
            $env:DP05_GENERATION = $labels.'dp.generation'
            & $python -I -B infra/candidate_supervisor.py $project contain
            if ($LASTEXITCODE) { throw 'Containment unresolved. Preserve project for owner recovery.' }
        }
    }
    throw 'Lifecycle failed. Preserve project and verify containment independently.'
}
Invoke-CandidateService down --volumes --remove-orphans --timeout 5
if ((Invoke-CandidateDocker ps -aq --filter "label=com.docker.compose.project=$project") -or
    (Invoke-CandidateDocker volume ls -q --filter "label=com.docker.compose.project=$project") -or
    (Invoke-CandidateDocker network ls -q --filter "label=com.docker.compose.project=$project")) { throw 'Cleanup unconfirmed' }
Write-Host 'Disposable project cleanup verified'
