' WorkBuddy Account Center - start panel in background (no console window)
' Double-click this file to start the panel without keeping a console open.
Option Explicit

Dim sh, fso, base, node, candidates, i, verBase, f

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

base = fso.GetParentFolderName(WScript.ScriptFullName)

node = ""
candidates = Array( _
  "C:\Program Files\nodejs\node.exe", _
  "C:\Program Files (x86)\nodejs\node.exe", _
  sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe"))

For i = 0 To UBound(candidates)
  If node = "" And fso.FileExists(candidates(i)) Then node = candidates(i)
Next

If node = "" Then
  verBase = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.workbuddy\binaries\node\versions"
  If fso.FolderExists(verBase) Then
    For Each f In fso.GetFolder(verBase).SubFolders
      If node = "" And fso.FileExists(f.Path & "\node.exe") Then node = f.Path & "\node.exe"
    Next
  End If
End If

If node = "" Then
  MsgBox "Node.js not found. Please install Node.js 22+.", 16, "WorkBuddy Account Center"
  WScript.Quit 1
End If

sh.CurrentDirectory = base
sh.Run """" & node & """ """ & base & "\src\server.mjs""", 0, False
