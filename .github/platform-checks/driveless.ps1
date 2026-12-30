# Makes the volume pi-vfs's test a_handle_on_a_volume_with_no_drive_letter_makes_its_calls_there
# needs on a Windows leg: a 64 MiB VHDX under the runner's temporary directory, attached,
# partitioned and formatted NTFS by diskpart, with every drive letter and mount point removed, so
# the volume is reached by its GUID path alone. The runner's user is an administrator, which
# diskpart needs. Prints that path (\\?\Volume{...}\) as its last line and exits 0; exits 1, saying
# why on standard error, when it cannot make the volume or the volume still has a drive letter or a
# mount point. leg.sh then leaves the test's variable unset, and the test is UNCHECKED.
$ErrorActionPreference = 'Stop'
$label = 'PIVFSNOLTR'
$temp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$vhd = Join-Path $temp "pi-vfs-driveless-$PID.vhdx"
$commands = Join-Path $temp "pi-vfs-driveless-$PID.txt"
Set-Content -Path $commands -Encoding ascii -Value @(
	"create vdisk file=`"$vhd`" maximum=64 type=expandable",
	"select vdisk file=`"$vhd`"",
	"attach vdisk",
	"create partition primary",
	"format fs=ntfs quick label=$label",
	"remove all noerr"
)
$said = & diskpart.exe /s $commands 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) {
	[Console]::Error.WriteLine("diskpart exited $LASTEXITCODE`n$said")
	exit 1
}
$volume = @(Get-Volume -FileSystemLabel $label -ErrorAction SilentlyContinue)
if ($volume.Count -ne 1) {
	[Console]::Error.WriteLine("$($volume.Count) volumes are labelled $label, not 1`n$said")
	exit 1
}
$path = $volume[0].Path
# A letter or mount point diskpart's `remove` left (Windows can assign a letter as the volume
# comes online) is removed here; the check below reads the volume again.
$partition = $volume[0] | Get-Partition
foreach ($other in @($partition.AccessPaths | Where-Object { $_ -and $_ -ne $path })) {
	Remove-PartitionAccessPath -DiskNumber $partition.DiskNumber -PartitionNumber $partition.PartitionNumber -AccessPath $other
}
$volume = @(Get-Volume -FileSystemLabel $label)
$partition = $volume[0] | Get-Partition
$others = @($partition.AccessPaths | Where-Object { $_ -and $_ -ne $path })
if ($volume[0].DriveLetter -or $others.Count -ne 0) {
	[Console]::Error.WriteLine("the volume $path is still reached by $($volume[0].DriveLetter) $($others -join ', ')")
	exit 1
}
if (-not ($path -match '^\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\$') -or -not (Test-Path -LiteralPath $path)) {
	[Console]::Error.WriteLine("the volume's path '$path' is no GUID path that can be read")
	exit 1
}
Write-Output $path
