; Hooks for Tauri's Windows installer and uninstaller (tauri.windows.conf.json,
; "installerHooks").
;
; Tauri's own check for a running app offers "Click OK to kill it", which ends the
; app with every edit that is not saved. So whoever runs the installer or the
; uninstaller by hand is asked first to save and close the app, and it waits. Tauri's
; check still runs after this one and then finds the app closed.
;
; The template includes this file before it sets its own names: PRODUCTNAME,
; MAINBINARYNAME and PassiveMode do not exist here yet.
!define APP_EXECUTABLE "sqlite-explorer-desktop.exe"

; $R5: 1 when a process runs the installed app, asked of the Restart Manager as
; Tauri's CheckIfAppIsRunning asks it. 0 also when it cannot tell: Tauri's check is
; still to come. Uses $0 to $4.
!macro AppIsOpen
  StrCpy $R5 0
  !insertmacro RestartManager_StartSession $4
  ${If} $4 != ""
    !insertmacro RestartManager_RegisterFile $4 "$INSTDIR\${APP_EXECUTABLE}"
    ${If} $0 = 0
      System::Call 'RSTRTMGR::RmGetList(i $4, *i .r1, *i .r2, p 0, *i .r3) i .r0'
      ${If} $0 = 234 ; ERROR_MORE_DATA: there is a process to list
        StrCpy $R5 1
      ${EndIf}
    ${EndIf}
    !insertmacro RestartManager_EndSession $4
  ${EndIf}
!macroend

; $R5: 1 in an update the app started (/P, /UPDATE).
!macro AppStartedThis
  StrCpy $R5 1
  ClearErrors
  ${GetOptions} $CMDLINE "/P" $0
  ${If} ${Errors}
    ClearErrors
    ${GetOptions} $CMDLINE "/UPDATE" $0
    ${If} ${Errors}
      StrCpy $R5 0
    ${EndIf}
  ${EndIf}
!macroend

; Asks until the app is closed, or runs onCancel. A silent run (/S) has nobody to ask.
!macro WaitUntilAppIsClosed onCancel
  ${IfNot} ${Silent}
    ${Do}
      !insertmacro AppIsOpen
      ${If} $R5 = 0
        ${ExitDo}
      ${EndIf}
      ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_SETFOREGROUND "SQLite Explorer is open.$\n$\nSave your changes and close it, then click Retry.$\nTo stop without closing it, click Cancel." IDCANCEL`
        ${onCancel}
      ${EndIf}
    ${Loop}
  ${EndIf}
!macroend

; In an update, the app that started it asked about its own unsaved work and is
; exiting: gives it about twelve seconds to go. A file opened from Explorer runs in a
; process of its own, which nobody has asked: what is open after that is asked about.
!macro WaitForTheUpdatedApp
  !insertmacro AppStartedThis
  ${If} $R5 = 1
  ${AndIfNot} ${Silent}
    Push $5
    ${For} $5 1 40
      !insertmacro AppIsOpen
      ${If} $R5 = 0
        ${ExitFor}
      ${EndIf}
      Sleep 250
    ${Next}
    Pop $5
  ${EndIf}
!macroend

; Before the first page: the page that offers to uninstall an older version runs that
; version's own uninstaller, whose question is still Tauri's. An update shows no such
; page and is asked before the files are replaced.
!define MUI_CUSTOMFUNCTION_GUIINIT WaitUntilAppIsClosedAtStart
Function WaitUntilAppIsClosedAtStart
  !insertmacro AppStartedThis
  ${If} $R5 = 0
    !insertmacro WaitUntilAppIsClosed "Quit"
  ${EndIf}
FunctionEnd

; Again before files are replaced or removed: the app can have been opened since, and
; the uninstaller has no check at its start.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro WaitForTheUpdatedApp
  !insertmacro WaitUntilAppIsClosed 'Abort "SQLite Explorer is still open. Close it, then try again."'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro WaitForTheUpdatedApp
  !insertmacro WaitUntilAppIsClosed 'Abort "SQLite Explorer is still open. Close it, then try again."'
!macroend
