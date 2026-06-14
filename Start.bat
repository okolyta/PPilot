@echo off
chcp 65001 >nul
title PreisPilot
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  ============================================================
  echo   PreisPilot braucht Node.js, das wurde nicht gefunden.
  echo.
  echo   Loesung: https://nodejs.org oeffnen, den gruenen Knopf
  echo   "LTS" herunterladen, installieren ^(immer "Weiter"^),
  echo   dann diese Datei erneut doppelklicken.
  echo  ============================================================
  echo.
  pause
  exit /b 1
)

echo.
echo  PreisPilot startet ... das Dashboard oeffnet sich gleich im Browser.
echo  Dieses schwarze Fenster bitte NICHT schliessen - einfach minimieren.
echo  (Bei einem Absturz startet PreisPilot von selbst neu.)
echo.

call Start-Kern.bat
