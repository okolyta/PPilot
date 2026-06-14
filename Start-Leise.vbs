' PreisPilot - startet die Ueberwachung unsichtbar im Hintergrund (kein schwarzes Fenster).
' Inklusive automatischem Neustart bei Absturz.
' Dashboard danach im Browser: http://localhost:3210
' Beenden: Task-Manager -> "Node.js JavaScript Runtime" und "Windows-Befehlsprozessor" beenden, oder Rechner neu starten.
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = appDir
shell.Run "cmd /c """ & appDir & "\Start-Kern.bat""", 0, False
