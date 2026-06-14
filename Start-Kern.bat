@echo off
rem PreisPilot - Kernstart mit Wiederbelebung: stuerzt der Motor ab, startet er
rem nach 5 Sekunden automatisch neu. Normales Beenden (Code 0) beendet auch hier.
chcp 65001 >nul
cd /d "%~dp0"
:neustart
node --no-warnings app\server.js
if "%errorlevel%"=="0" goto ende
echo.
echo  PreisPilot wurde unerwartet beendet (Code %errorlevel%).
echo  Automatischer Neustart in 5 Sekunden ... (Fenster schliessen = endgueltig beenden)
timeout /t 5 /nobreak >nul
goto neustart
:ende
