@echo off
chcp 65001 >nul
title PreisPilot - Autostart entfernen

powershell -NoProfile -Command "Remove-Item ([Environment]::GetFolderPath('Startup') + '\PreisPilot.lnk') -ErrorAction SilentlyContinue"

echo.
echo  Erledigt. PreisPilot startet nicht mehr automatisch mit Windows.
echo  Du kannst es weiterhin jederzeit ueber "Start.bat" starten.
echo.
pause
