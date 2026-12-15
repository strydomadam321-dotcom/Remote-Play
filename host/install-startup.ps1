# Makes the host start by itself whenever you log in to Windows (hidden, in the tray).
#
#   Run:   powershell -ExecutionPolicy Bypass -File install-startup.ps1
#   Undo:  delete "Remote Play Host" from the folder that Win+R > shell:startup opens
#
# Run it again if you ever move this folder, so the shortcut points at the new place.

$dir = $PSScriptRoot
$electron = Join-Path $dir 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) { throw "Electron isn't installed yet. Run 'npm install' in $dir first." }

$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Remote Play Host.lnk'
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
$shortcut.TargetPath = $electron
$shortcut.Arguments = '. --hidden'
$shortcut.WorkingDirectory = $dir
$shortcut.IconLocation = Join-Path $dir 'icon.ico'
$shortcut.Description = 'Remote Play host (starts hidden in the tray)'
$shortcut.Save()
Write-Output "Created $link"
