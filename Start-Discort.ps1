param(
    [int]$AppPort = 5080,
    [int]$DbPort = 33306,
    [string]$MysqlBin,
    [string]$DbPath,
    [string]$AdminUsername,
    [string]$RemoveAdminUsername,
    [switch]$SkipBuild,
    [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
if ($AdminUsername -and $RemoveAdminUsername) { throw 'Choose either -AdminUsername or -RemoveAdminUsername.' }
$project = $PSScriptRoot
$local = Join-Path $project '.local'
New-Item -ItemType Directory -Path $local -Force | Out-Null
$utf8 = [Text.UTF8Encoding]::new($false)

function Assert-NativeSuccess([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)." }
}

if (-not $MysqlBin) {
    $installed = Get-Command mysqld.exe -ErrorAction SilentlyContinue
    if ($installed) {
        $MysqlBin = Split-Path -Parent $installed.Source
    } else {
        $MysqlBin = Get-ChildItem (Join-Path $env:ProgramFiles 'MySQL') -Directory -Filter 'MySQL Server 8.*' -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'bin' } |
            Where-Object { Test-Path (Join-Path $_ 'mysqld.exe') } | Select-Object -First 1
    }
}
if (-not $MysqlBin) { throw 'Install MySQL Server 8.x, or pass -MysqlBin with its bin directory.' }
$mysql = Join-Path $MysqlBin 'mysql.exe'
$mysqlAdmin = Join-Path $MysqlBin 'mysqladmin.exe'
$mysqld = Join-Path $MysqlBin 'mysqld.exe'

if (-not $DbPath) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $folder = [BitConverter]::ToString($hash.ComputeHash($utf8.GetBytes($project))).Replace('-', '').Substring(0, 12) }
    finally { $hash.Dispose() }
    $DbPath = Join-Path $env:LOCALAPPDATA "Discort\$folder"
}
$DbPath = [IO.Path]::GetFullPath($DbPath)
New-Item -ItemType Directory -Path $DbPath -Force | Out-Null
$data = Join-Path $DbPath 'data'
$adminConfig = Join-Path $DbPath 'admin.cnf'
$appPasswordFile = Join-Path $DbPath 'app-password'
$bootstrap = Join-Path $DbPath 'bootstrap.sql'
$dbLog = Join-Path $DbPath 'server.log'
$mysqlHome = Split-Path -Parent $MysqlBin
$baseArgs = @('--no-defaults', "--basedir=$mysqlHome", "--datadir=$data")

if (-not (Test-Path -LiteralPath (Join-Path $data 'mysql'))) {
    $rootPassword = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
    $appPassword = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($appPasswordFile, $appPassword, $utf8)
    $clientConfig = @"
[client]
user=root
password=$rootPassword
host=localhost
port=$DbPort
protocol=tcp
default-character-set=utf8mb4
"@
    [IO.File]::WriteAllText($adminConfig, $clientConfig + [Environment]::NewLine, $utf8)
    $sql = @"
ALTER USER 'root'@'localhost' IDENTIFIED BY '$rootPassword';
CREATE DATABASE IF NOT EXISTS discort_app CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'discort'@'127.0.0.1';
ALTER USER 'discort'@'127.0.0.1' IDENTIFIED BY '$appPassword';
GRANT SELECT, INSERT, UPDATE, DELETE ON discort_app.* TO 'discort'@'127.0.0.1';
"@
    [IO.File]::WriteAllText($bootstrap, $sql + [Environment]::NewLine, $utf8)
    Write-Host 'Initializing Discort MySQL...'
    & $mysqld @baseArgs --initialize-insecure "--log-error=$DbPath\initialize.log"
    Assert-NativeSuccess "MySQL initialization. See $DbPath\initialize.log"
}

$admin = [IO.File]::ReadAllText($adminConfig) -replace '(?m)^port=\d+', "port=$DbPort"
[IO.File]::WriteAllText($adminConfig, $admin, $utf8)
$appPassword = [IO.File]::ReadAllText($appPasswordFile)

$previousEnvironment = @{}
foreach ($name in @('DOTNET_CLI_HOME', 'DOTNET_CLI_TELEMETRY_OPTOUT', 'DOTNET_GENERATE_ASPNET_CERTIFICATE',
        'NUGET_PACKAGES', 'npm_config_cache', 'ConnectionStrings__Discort', 'Discort__DataPath', 'Discort__PublicOrigin')) {
    $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
Push-Location $project
$dbProcess = $null
$appProcess = $null
try {
    $env:DOTNET_CLI_HOME = Join-Path $local 'dotnet'
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    $env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
    $env:NUGET_PACKAGES = Join-Path $local 'nuget'
    $env:npm_config_cache = Join-Path $local 'npm'
    if (-not $SkipBuild) {
        Push-Location (Join-Path $project 'web')
        try {
            if (-not (Test-Path -LiteralPath 'node_modules\vite\package.json')) {
                npm.cmd ci --no-audit --no-fund
                Assert-NativeSuccess 'Frontend dependency installation'
            }
            npm.cmd run build
            Assert-NativeSuccess 'Frontend build'
        } finally { Pop-Location }
        dotnet build (Join-Path $project 'server\Discort.csproj') --nologo
        Assert-NativeSuccess 'Backend build'
    }

    $dll = Join-Path $project 'server\bin\Debug\net10.0\Discort.dll'
    if (-not (Test-Path -LiteralPath $dll) -or -not (Test-Path -LiteralPath 'server\wwwroot\index.html')) {
        throw 'Build the React frontend and C# backend before using -SkipBuild.'
    }
    $arguments = @('--no-defaults', ('--basedir="{0}"' -f $mysqlHome), ('--datadir="{0}"' -f $data),
        '--bind-address=127.0.0.1', "--port=$DbPort", '--mysqlx=OFF', ('--log-error="{0}"' -f $dbLog))
    if (Test-Path -LiteralPath $bootstrap) { $arguments += ('--init-file="{0}"' -f $bootstrap) }
    $dbProcess = Start-Process -FilePath $mysqld -ArgumentList $arguments -WindowStyle Hidden -PassThru

    $ready = $false
    for ($attempt = 0; $attempt -lt 24 -and -not $dbProcess.HasExited; $attempt++) {
        $probe = & $mysql "--defaults-file=$adminConfig" --connect-timeout=1 --batch --skip-column-names '--execute=SELECT 1' 2>&1
        if ($LASTEXITCODE -eq 0 -and $probe -eq '1') { $ready = $true; break }
        Start-Sleep -Milliseconds 350
    }
    if (-not $ready) { throw "MySQL did not become available on port $DbPort. See $dbLog. $probe" }
    if (Test-Path -LiteralPath $bootstrap) { Remove-Item -LiteralPath $bootstrap }

    $base = & $mysql "--defaults-file=$adminConfig" --batch --skip-column-names "--execute=SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='discort_app' AND table_name='users'"
    Assert-NativeSuccess 'Checking the database'
    if ($base -eq '0') {
        & $mysql "--defaults-file=$adminConfig" '--execute=source database/schema.sql'
        Assert-NativeSuccess 'Importing database/schema.sql'
    }
    $extensions = & $mysql "--defaults-file=$adminConfig" --batch --skip-column-names "--execute=SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='discort_app' AND table_name IN ('room_reads','direct_messages','notifications')"
    Assert-NativeSuccess 'Checking the application schema'
    if ($extensions -ne '3') {
        & $mysql "--defaults-file=$adminConfig" '--execute=source database/002_features.sql'
        Assert-NativeSuccess 'Importing database/002_features.sql'
    }
    $accounts = & $mysql "--defaults-file=$adminConfig" --batch --skip-column-names "--execute=SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='discort_app' AND table_name='account_tokens'"
    Assert-NativeSuccess 'Checking the account schema'
    if ($accounts -eq '0') {
        & $mysql "--defaults-file=$adminConfig" '--execute=source database/003_accounts.sql'
        Assert-NativeSuccess 'Importing database/003_accounts.sql'
    }
    $platform = & $mysql "--defaults-file=$adminConfig" --batch --skip-column-names "--execute=SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='discort_app' AND table_name IN ('platform_admins','platform_bans','platform_audit')"
    Assert-NativeSuccess 'Checking the platform administration schema'
    if ($platform -ne '3') {
        & $mysql "--defaults-file=$adminConfig" '--execute=source database/004_platform_admin.sql'
        Assert-NativeSuccess 'Importing database/004_platform_admin.sql'
    }

    & $mysql "--defaults-file=$adminConfig" '--execute=source database/005_message_retention.sql'
    Assert-NativeSuccess 'Importing database/005_message_retention.sql'

    $url = "http://127.0.0.1:$AppPort"
    $env:ConnectionStrings__Discort = "Server=127.0.0.1;Port=$DbPort;Database=discort_app;User ID=discort;Password=$appPassword;SslMode=Preferred;"
    if ($AdminUsername) {
        dotnet $dll --grant-admin $AdminUsername
        Assert-NativeSuccess 'Granting platform administrator permissions'
    } elseif ($RemoveAdminUsername) {
        dotnet $dll --revoke-admin $RemoveAdminUsername
        Assert-NativeSuccess 'Revoking platform administrator permissions'
    }
    if (-not $env:Discort__DataPath) { $env:Discort__DataPath = Join-Path $local 'runtime' }
    if (-not $env:Discort__PublicOrigin -and $env:Discort__Mail__LocalOutbox -eq 'true') { $env:Discort__PublicOrigin = $url }
    $appLog = Join-Path $local "app-$AppPort.log"
    $appError = Join-Path $local "app-$AppPort.error.log"
    $appOptions = @{
        FilePath = (Get-Command dotnet).Source
        ArgumentList = @(('"{0}"' -f $dll), '--urls', $url)
        WorkingDirectory = Join-Path $project 'server'
        WindowStyle = 'Hidden'
        PassThru = $true
        RedirectStandardOutput = $appLog
        RedirectStandardError = $appError
    }
    $appProcess = Start-Process @appOptions
    $ready = $false
    for ($attempt = 0; $attempt -lt 30 -and -not $appProcess.HasExited; $attempt++) {
        try { $ready = (Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 2).status -eq 'ok' }
        catch { $ready = $false }
        if ($ready) { break }
        Start-Sleep -Milliseconds 350
    }
    if (-not $ready) { throw "Discort did not start. See $appLog and $appError." }
    Write-Host "Discort: $url"
    Write-Host 'Press Ctrl+C to stop.'
    if (-not $NoOpen) { Start-Process $url }
    while (-not $appProcess.WaitForExit(1000)) {}
    if ($appProcess.ExitCode -ne 0) { throw "Discort stopped with exit code $($appProcess.ExitCode). See $appLog." }
} finally {
    if ($appProcess -and -not $appProcess.HasExited) { $appProcess.Kill() }
    if ($dbProcess -and -not $dbProcess.HasExited) {
        & $mysqlAdmin "--defaults-file=$adminConfig" --connect-timeout=2 shutdown 2>&1 | Out-Null
        if (-not $dbProcess.WaitForExit(5000)) { $dbProcess.Kill() }
    }
    foreach ($name in $previousEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], 'Process')
    }
    Pop-Location
}
