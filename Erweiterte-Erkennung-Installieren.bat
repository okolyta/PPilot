@echo off
chcp 65001 >nul
title PreisPilot - Erweiterte Erkennung installieren
cd /d "%~dp0app"

echo.
echo  Installiert die "Erweiterte Erkennung" (unsichtbarer Mini-Browser).
echo  Damit funktionieren der Klick-Helfer und geschuetzte Shops wie MediaMarkt.
echo  Dauert je nach Internet ein paar Minuten - bitte Fenster offen lassen.
echo.
echo  Tipp: Normalerweise geht das bequemer per Knopf im Dashboard unter
echo  Einstellungen - Erweiterte Erkennung. Diese Datei ist nur der Notnagel.
echo.

call npm install playwright --no-fund --no-audit
if errorlevel 1 goto fehler
call npx playwright install chromium
if errorlevel 1 goto fehler

echo.
echo  Fertig! PreisPilot einmal neu starten (Fenster schliessen, Start.bat doppelklicken).
echo.
pause
exit /b 0

:fehler
echo.
echo  Da ist etwas schiefgegangen. Haeufigste Ursache: kein Internet oder
echo  Node.js fehlt. Den Text oben abfotografieren, damit kann man dir helfen.
echo.
pause
