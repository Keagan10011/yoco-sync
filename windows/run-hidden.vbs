' Starts the Yoco sync with no window. Used by the "Black Daisy Yoco Sync"
' scheduled task (runs when you log in to Windows).
Set fso = CreateObject("Scripting.FileSystemObject")
botDir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = botDir
' 0 = hidden window, True = wait (so Task Scheduler knows it's still running)
shell.Run "cmd /c node sync.mjs >> data\console.log 2>&1", 0, True
