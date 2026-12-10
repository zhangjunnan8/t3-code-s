!macro customInstall
  WriteRegStr HKCU "Software\Classes\t3codes" "" "URL:T3 Code S"
  WriteRegStr HKCU "Software\Classes\t3codes" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\t3codes\DefaultIcon" "" '"$INSTDIR\T3 Code S.exe",0'
  WriteRegStr HKCU "Software\Classes\t3codes\shell\open\command" "" '"$INSTDIR\T3 Code S.exe" "%1"'
!macroend

!macro customUnInstall
  ReadRegStr $0 HKCU "Software\Classes\t3codes\shell\open\command" ""
  StrCmp $0 '"$INSTDIR\T3 Code S.exe" "%1"' 0 +2
  DeleteRegKey HKCU "Software\Classes\t3codes"
!macroend
