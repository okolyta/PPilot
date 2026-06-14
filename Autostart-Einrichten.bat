@echo off
chcp 65001 >nul
title PreisPilot - Autostart einrichten
cd /d "%~dp0"

powershell -NoProfile -Command ^
  "$ws = New-Object -ComObject WScript.Shell;" ^
  "$lnk = $ws.CreateShortcut([Environment]::GetFolderPath('Startup') + '\PreisPilot.lnk');" ^
  "$lnk.TargetPath = '%~dp0Start-Leise.vbs';" ^
  "$lnk.WorkingDirectory = '%~dp0';" ^
  "$lnk.Description = 'PreisPilot Preisueberwachung';" ^
  "$lnk.Save()"

if errorlevel 1 (
  echo Das hat leider nicht geklappt.
) else (
  echo.
  echo  Fertig! PreisPilot startet ab jetzt automatisch und unsichtbar,
  echo  sobald der Rechner hochfaehrt.
  echo.
  echo  Dashboard im Browser: http://localhost:3210
  echo  Rueckgaengig machen: "Autostart-Entfernen.bat" doppelklicken.
)
echo.
pause
