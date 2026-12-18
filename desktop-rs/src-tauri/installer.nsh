; The app adds its own "Open when Windows starts" entry and keeps its settings
; and unsent work in its own folder, so the uninstaller has to know about both.
; Never during an update: people would lose their settings.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SATrackDesktop"
    ${If} $DeleteAppDataCheckboxState = 1 ; "Delete the application data" was ticked
      RMDir /r "$APPDATA\SA Track Desktop"
    ${EndIf}
  ${EndIf}
!macroend
