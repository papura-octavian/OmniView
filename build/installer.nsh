; Registers the Explorer thumbnail handler (native/thumbnail-provider.cpp). electron-builder includes this file
; on its own. SHELL_CONTEXT is HKCU or HKLM, depending on whether the app is installed for one user or for everyone.

!define THUMBS_CLSID "{6F1B2C0E-3D5A-4B7E-9C41-8E2A7D90B5F3}"
!define THUMBS_CLSID_KEY "Software\Classes\CLSID\${THUMBS_CLSID}"
!define THUMBS_DLL "$INSTDIR\resources\shell\omniview-thumbnails.dll"
; The shell extension point for "gives thumbnails"
!define THUMBS_HANDLER "ShellEx\{E357FCCD-A995-4576-B01F-234630154E96}"

; Only formats Windows cannot read by itself, or only with a codec from the Store.
; Not here: JPG, PNG, GIF, BMP, TIFF and ICO always work; .ts is also the TypeScript extension.
!macro THUMBS_EACH_EXT ACTION
  !insertmacro ${ACTION} "heic"
  !insertmacro ${ACTION} "heif"
  !insertmacro ${ACTION} "avif"
  !insertmacro ${ACTION} "webp"
  !insertmacro ${ACTION} "apng"
  !insertmacro ${ACTION} "hevc"
  !insertmacro ${ACTION} "h265"
  !insertmacro ${ACTION} "265"
  !insertmacro ${ACTION} "mp4"
  !insertmacro ${ACTION} "m4v"
  !insertmacro ${ACTION} "mov"
  !insertmacro ${ACTION} "mkv"
  !insertmacro ${ACTION} "webm"
  !insertmacro ${ACTION} "avi"
  !insertmacro ${ACTION} "wmv"
  !insertmacro ${ACTION} "3gp"
  !insertmacro ${ACTION} "mts"
  !insertmacro ${ACTION} "m2ts"
  !insertmacro ${ACTION} "mpg"
  !insertmacro ${ACTION} "mpeg"
!macroend

; Windows looks in both places. Whatever was there is kept under our own key and put back on uninstall.
!macro THUMBS_SET KEY
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\${KEY}\${THUMBS_HANDLER}" ""
  ${If} $R0 != "${THUMBS_CLSID}"
    WriteRegStr SHELL_CONTEXT "${THUMBS_CLSID_KEY}\Previous" "${KEY}" "$R0"
    WriteRegStr SHELL_CONTEXT "Software\Classes\${KEY}\${THUMBS_HANDLER}" "" "${THUMBS_CLSID}"
  ${EndIf}
!macroend

!macro THUMBS_RESTORE KEY
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\${KEY}\${THUMBS_HANDLER}" ""
  ${If} $R0 == "${THUMBS_CLSID}"
    ReadRegStr $R1 SHELL_CONTEXT "${THUMBS_CLSID_KEY}\Previous" "${KEY}"
    ${If} $R1 == ""
      DeleteRegKey SHELL_CONTEXT "Software\Classes\${KEY}\${THUMBS_HANDLER}"
      DeleteRegKey /ifempty SHELL_CONTEXT "Software\Classes\${KEY}\ShellEx"
      DeleteRegKey /ifempty SHELL_CONTEXT "Software\Classes\${KEY}"
    ${Else}
      WriteRegStr SHELL_CONTEXT "Software\Classes\${KEY}\${THUMBS_HANDLER}" "" "$R1"
    ${EndIf}
  ${EndIf}
!macroend

!macro THUMBS_REGISTER_EXT EXT
  !insertmacro THUMBS_SET ".${EXT}"
  !insertmacro THUMBS_SET "SystemFileAssociations\.${EXT}"
!macroend

!macro THUMBS_UNREGISTER_EXT EXT
  !insertmacro THUMBS_RESTORE ".${EXT}"
  !insertmacro THUMBS_RESTORE "SystemFileAssociations\.${EXT}"
!macroend

; An empty TypeOverlay stops Explorer from drawing the app icon in the corner of the thumbnail.
; The installer has just pointed every extension at one of our own file classes ("HEIC Image"...).
!macro THUMBS_NO_BADGE EXT
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\.${EXT}" ""
  ${If} $R0 != ""
    WriteRegStr SHELL_CONTEXT "Software\Classes\$R0" "TypeOverlay" ""
  ${EndIf}
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${THUMBS_CLSID_KEY}" "" "OmniView Thumbnails"
  ; Explorer only gives a file path, needed to seek in large videos, to handlers that ask to run in its own process
  WriteRegDWORD SHELL_CONTEXT "${THUMBS_CLSID_KEY}" "DisableProcessIsolation" 1
  WriteRegStr SHELL_CONTEXT "${THUMBS_CLSID_KEY}\InprocServer32" "" "${THUMBS_DLL}"
  WriteRegStr SHELL_CONTEXT "${THUMBS_CLSID_KEY}\InprocServer32" "ThreadingModel" "Apartment"
  !insertmacro THUMBS_EACH_EXT THUMBS_REGISTER_EXT
  !insertmacro THUMBS_EACH_EXT THUMBS_NO_BADGE
  !insertmacro THUMBS_NO_BADGE "jpg"
  !insertmacro THUMBS_NO_BADGE "jpeg"
  !insertmacro THUMBS_NO_BADGE "jfif"
  !insertmacro THUMBS_NO_BADGE "png"
  !insertmacro THUMBS_NO_BADGE "gif"
  !insertmacro THUMBS_NO_BADGE "bmp"
  !insertmacro THUMBS_NO_BADGE "tif"
  !insertmacro THUMBS_NO_BADGE "tiff"
  !insertmacro THUMBS_NO_BADGE "ico"
  !insertmacro THUMBS_NO_BADGE "ts"
  !insertmacro UPDATEFILEASSOC
!macroend

!macro customUnInstall
  !insertmacro THUMBS_EACH_EXT THUMBS_UNREGISTER_EXT
  DeleteRegKey SHELL_CONTEXT "${THUMBS_CLSID_KEY}"

  ; Explorer may still have the DLL loaded. It cannot be deleted then, only renamed on the same drive;
  ; without this, updating or uninstalling would stop at a busy file.
  Delete "$INSTDIR\..\omniview-thumbnails-*.old"
  ClearErrors
  ${If} ${FileExists} "${THUMBS_DLL}"
    Delete "${THUMBS_DLL}"
    ${If} ${FileExists} "${THUMBS_DLL}"
      System::Call 'kernel32::GetTickCount() i .R0'
      Rename "${THUMBS_DLL}" "$INSTDIR\..\omniview-thumbnails-$R0.old"
      Delete /REBOOTOK "$INSTDIR\..\omniview-thumbnails-$R0.old"
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend
