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

; In an update: 1 while the installer waits for the app to be closed, 2 once Cancel was
; clicked meanwhile.
Var AppWait

; NSIS would end the installer under its running section: the wait ends it instead.
!define MUI_CUSTOMFUNCTION_ABORT StopTheWait
Function StopTheWait
  ${If} $AppWait <> 0
    StrCpy $AppWait 2
    Abort
  ${EndIf}
FunctionEnd

!macro EnableCancel enable
  GetDlgItem $0 $HWNDPARENT 2
  EnableWindow $0 ${enable}
!macroend

; This window above the other programs' windows, once: -1 is topmost, -2 not topmost,
; 0x13 no move, no size, no activation. Windows can refuse the installer the front (the
; app that started it has hidden its windows), and then opens any new window of it, a
; message box too, behind the active one. It does not refuse this. Another program
; comes in front again when the user turns to it; the one that stayed active meanwhile
; only by its title bar or close button (Windows raises a window when it activates it).
!macro ShowInFront
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p -1, i 0, i 0, i 0, i 0, i 0x13)'
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p -2, i 0, i 0, i 0, i 0, i 0x13)'
!macroend

; In an update, the app that started it asked about its own unsaved work and is
; exiting. A file opened from Explorer from then on runs in a process of its own, as does
; a copy started as administrator, and nobody has asked those: after about three seconds
; this page says that the app is still open, and the update goes on once it is closed, or
; ends with Cancel, before any file has changed.
!macro WaitForTheUpdatedApp
  !insertmacro AppStartedThis
  ${If} $R5 = 1
  ${AndIfNot} ${Silent}
    !insertmacro ShowInFront
    Push $5
    StrCpy $5 0
    ${Do}
      !insertmacro AppIsOpen
      ${If} $R5 = 0
      ${OrIf} $AppWait = 2
        ${ExitDo}
      ${EndIf}
      IntOp $5 $5 + 1
      ${If} $5 = 10
        !insertmacro MUI_HEADER_TEXT "SQLite Explorer is still open" "Save your changes and close it. The update then goes on by itself."
        DetailPrint "Waiting for SQLite Explorer to be closed. To stop the update, click Cancel."
        StrCpy $AppWait 1
        !insertmacro EnableCancel 1
        !insertmacro ShowInFront
        System::Call 'user32::FlashWindow(p $HWNDPARENT, i 1)'
      ${EndIf}
      Sleep 250
    ${Loop}
    ${If} $AppWait <> 0
      !insertmacro EnableCancel 0
      ; Read after the button is off: no click can come any more.
      ${If} $AppWait = 2
        Quit
      ${EndIf}
      StrCpy $AppWait 0
      !insertmacro MUI_HEADER_TEXT "$(MUI_TEXT_INSTALLING_TITLE)" "$(MUI_TEXT_INSTALLING_SUBTITLE)"
    ${EndIf}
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
; the uninstaller has no check at its start. An update runs no uninstaller.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro WaitForTheUpdatedApp
  !insertmacro WaitUntilAppIsClosed 'Abort "SQLite Explorer is still open. Close it, then try again."'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro WaitUntilAppIsClosed 'Abort "SQLite Explorer is still open. Close it, then try again."'
!macroend
