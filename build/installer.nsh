; VideoRescue's own installer look (electron-builder includes this file).
; Near-black pages like the app, the damage strip as artwork, plain words, and no "for me / all users" question.
; Art: build/installerSidebar.bmp, build/installerHeader.bmp (drawn by tools/installer-art.cjs).

!macro brandColors
  !define MUI_BGCOLOR "0D1014"
  !define MUI_TEXTCOLOR "E6EDF3"
  !define MUI_INSTFILESPAGE_PROGRESSBAR "smooth"
  !define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH "FitControl"
  !define MUI_HEADERIMAGE_BITMAP_STRETCH "FitControl"
!macroend

; Always install for the current user, so updates stay in the same place and never ask for an administrator.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifndef BUILD_UNINSTALLER
  !macro customWelcomePage
    !insertmacro brandColors
    !define MUI_WELCOMEPAGE_TITLE "Welcome to VideoRescue"
    !define MUI_WELCOMEPAGE_TEXT "VideoRescue repairs videos that won't play: recordings that were cut off, downloads that never finished, files with missing parts.$\r$\n$\r$\nYour original video is never changed unless you ask for it.$\r$\n$\r$\nClick Install to begin. It takes a few seconds."
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW vrWelcomeShow
    !insertmacro MUI_PAGE_WELCOME
  !macroend

  ; Same as electron-builder's own finish page, plus VideoRescue's words and checkbox colours.
  !macro customFinishPage
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
    !define MUI_FINISHPAGE_RUN_TEXT "Open VideoRescue"
    !define MUI_FINISHPAGE_TITLE "VideoRescue is ready"
    !define MUI_FINISHPAGE_TEXT "Drop a damaged video on the window to see how much of it can be saved.$\r$\n$\r$\nVideoRescue keeps itself up to date."
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW vrFinishShow
    !insertmacro MUI_PAGE_FINISH

    ; Themed checkboxes ignore the page's text colour, so draw this one unthemed (light on near-black).
    Function vrFinishShow
      StrCpy $0 $mui.FinishPage.Run
      System::Call 'UXTHEME::SetWindowTheme(p r0, w " ", w " ")'
      SetCtlColors $mui.FinishPage.Run "E6EDF3" "0D1014"
    FunctionEnd
  !macroend

  Function vrWelcomeShow
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 0x000C 0 "STR:Install" ; WM_SETTEXT
  FunctionEnd

!else
  !macro customUnWelcomePage
    !insertmacro brandColors
    !define MUI_WELCOMEPAGE_TITLE "Remove VideoRescue"
    !define MUI_WELCOMEPAGE_TEXT "This removes the VideoRescue app from this computer.$\r$\n$\r$\nYour videos are not touched. Your settings are kept, in case you install VideoRescue again."
    !insertmacro MUI_UNPAGE_WELCOME
  !macroend
!endif

!macro customHeader
  ShowInstDetails nevershow
  ShowUninstDetails nevershow
!macroend

; Removing the app also removes its "Repair with VideoRescue" right-click entries, but only the ones that
; point at this installed copy (a portable copy elsewhere keeps its own), and never during an update.
!macro vrDropMenu EXT
  ReadRegStr $0 HKCU "Software\Classes\SystemFileAssociations\${EXT}\shell\VideoRescue\command" ""
  ${if} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
    DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\${EXT}\shell\VideoRescue"
  ${endif}
!macroend
!macro customUnInstall
  ${ifNot} ${isUpdated}
    !insertmacro vrDropMenu ".mkv"
    !insertmacro vrDropMenu ".mp4"
    !insertmacro vrDropMenu ".mov"
    !insertmacro vrDropMenu ".m4v"
    !insertmacro vrDropMenu ".avi"
    !insertmacro vrDropMenu ".ts"
    !insertmacro vrDropMenu ".m2ts"
    !insertmacro vrDropMenu ".mts"
    !insertmacro vrDropMenu ".webm"
    !insertmacro vrDropMenu ".flv"
    !insertmacro vrDropMenu ".mpg"
    !insertmacro vrDropMenu ".mpeg"
    !insertmacro vrDropMenu ".fdmdownload"
    !insertmacro vrDropMenu ".part"
    !insertmacro vrDropMenu ".crdownload"
    ReadRegStr $0 HKCU "Software\Classes\Applications\VideoRescue.exe\shell\open\command" ""
    ${if} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
      DeleteRegKey HKCU "Software\Classes\Applications\VideoRescue.exe"
    ${endif}
  ${endif}
!macroend
