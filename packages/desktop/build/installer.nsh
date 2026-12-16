!include nsDialogs.nsh
!include FileFunc.nsh

!ifndef KANBANOS_INSTALLER_DEFAULT_LOG_PATH
  !define KANBANOS_INSTALLER_DEFAULT_LOG_PATH "$TEMP\KanbanOS-installer.log"
!endif
!ifndef KANBANOS_INSTALLER_ELEVATED_LOG_PATH
  !define KANBANOS_INSTALLER_ELEVATED_LOG_PATH "$WINDIR\Logs\KanbanOS-installer.log"
!endif
!ifndef KANBANOS_INSTALLER_IS_ELEVATED_INNER
  ; 修复原因：来源只在测试夹具模拟内层，正式默认恒假会让提权进程继续使用调用方 /LOG。
  ; 使用 electron-builder 同一 UAC 判据；隔离夹具仍可显式替换，不改变真正的提权流程。
  !include UAC.nsh
  !define KANBANOS_INSTALLER_IS_ELEVATED_INNER `${UAC_IsInnerInstance}`
!endif

!ifndef KANBANOS_INSTALLER_PROCESS_HELPER
  ; CR-01 修复原因：普通 NSIS 只有 APP_64/APP_ARM64（压缩包路径），没有 APP_DIR_*；
  ; 正式构建由 afterPack 落盘按架构的 helper define 文件（见 electron-builder.config.js），
  ; 编译时按目标架构 include；缺失不在此报错，宏内在真正使用处明确失败。
  !ifdef APP_ARM64
    !include /NONFATAL "${__FILEDIR__}\generated\kanbanos-process-helper-arm64.nsh"
  !else
    !include /NONFATAL "${__FILEDIR__}\generated\kanbanos-process-helper-x64.nsh"
  !endif
!endif

!ifndef KANBANOS_INSTALL_MANIFEST_NAME
  !define KANBANOS_INSTALL_MANIFEST_NAME ".kanbanos-install-manifest"
!endif

!ifndef KANBANOS_UNINSTALLER_LOG_PATH
  !define KANBANOS_UNINSTALLER_LOG_PATH "$TEMP\KanbanOS-uninstaller.log"
!endif
!ifndef KANBANOS_UNINSTALLER_FUNCTION_PREFIX
  !define KANBANOS_UNINSTALLER_FUNCTION_PREFIX "un."
!endif

!ifdef BUILD_UNINSTALLER
  Var KanbanOSUninstallerLogUnavailable

  ; 卸载器只在更新时删除旧文件；单独记录清理阶段，避免外层把权限/空间错误误报成应用仍在运行。
  !macro KanbanOSReportUninstallerStage MESSAGE
    DetailPrint "KanbanOS: ${MESSAGE}"
    Push "${MESSAGE}"
    Call ${KANBANOS_UNINSTALLER_FUNCTION_PREFIX}KanbanOSWriteUninstallerLog
  !macroend

  Function ${KANBANOS_UNINSTALLER_FUNCTION_PREFIX}KanbanOSWriteUninstallerLog
    Exch $R9
    Push $R0
    Push $R1
    Push $R2

    StrCmp $KanbanOSUninstallerLogUnavailable "1" kanbanosUninstallerLogDone
    ClearErrors
    FileOpen $R1 "${KANBANOS_UNINSTALLER_LOG_PATH}" a
    IfErrors kanbanosUninstallerLogFailed kanbanosUninstallerLogWrite
    kanbanosUninstallerLogWrite:
      System::Call "kernel32::GetCurrentProcessId() i.R0"
      FileSeek $R1 0 END
      FileWrite $R1 "[pid=$R0] $R9$\r$\n"
      FileClose $R1
      Goto kanbanosUninstallerLogDone
    kanbanosUninstallerLogFailed:
      ; 日志不可写不应改变卸载结果，保留原始清理错误供外层处理。
      StrCpy $KanbanOSUninstallerLogUnavailable "1"
      ClearErrors
    kanbanosUninstallerLogDone:
      Pop $R2
      Pop $R1
      Pop $R0
      Pop $R9
  FunctionEnd

  !macro customRemoveFilesDiagnosticsStart
    !insertmacro KanbanOSReportUninstallerStage "cleanup-started"
  !macroend

  !macro customRemoveFilesDiagnosticsComplete
    !insertmacro KanbanOSReportUninstallerStage "cleanup-completed"
  !macroend

  ; $R1 为清单相对路径；$R3 返回 present、missing 或失败原因，$R2 为 Win32 错误码。
  Function ${KANBANOS_UNINSTALLER_FUNCTION_PREFIX}KanbanOSCheckOwnedPath
    StrCpy $R3 "invalid-path"
    StrCpy $R2 0
    StrCpy $0 $R1 1
    StrCmp $0 "" kanbanosCheckPathDone
    StrCmp $0 "\" kanbanosCheckPathDone
    StrCpy $1 0
    StrCpy $3 ""
    kanbanosCheckPathChar:
      StrCpy $0 $R1 1 $1
      StrCmp $0 "" kanbanosCheckPathEndComponent
      StrCmp $0 ":" kanbanosCheckPathDone
      StrCmp $0 "/" kanbanosCheckPathDone
      StrCmp $0 "*" kanbanosCheckPathDone
      StrCmp $0 "?" kanbanosCheckPathDone
      StrCmp $0 '"' kanbanosCheckPathDone
      StrCmp $0 "<" kanbanosCheckPathDone
      StrCmp $0 ">" kanbanosCheckPathDone
      StrCmp $0 "|" kanbanosCheckPathDone
      StrCmp $0 "$\r" kanbanosCheckPathDone
      StrCmp $0 "$\n" kanbanosCheckPathDone
      StrCmp $0 "$\t" kanbanosCheckPathDone
      StrCmp $0 "\" 0 kanbanosCheckPathAdvance
    kanbanosCheckPathEndComponent:
      StrCmp $3 "." kanbanosCheckPathDone
      StrCmp $3 " " kanbanosCheckPathDone
      StrCmp $3 "\" kanbanosCheckPathDone
      StrCmp $0 "" kanbanosCheckPathAbsolute
    kanbanosCheckPathAdvance:
      StrCpy $3 $0
      IntOp $1 $1 + 1
      Goto kanbanosCheckPathChar
    kanbanosCheckPathAbsolute:
      StrCpy $0 "$INSTDIR\$R1"
      StrLen $1 $INSTDIR
      StrLen $3 $R1
      IntOp $1 $1 + $3
      IntOp $1 $1 + 1
      StrLen $3 $0
      StrCmp $1 $3 0 kanbanosCheckPathDone
      ; GetFullPathName 会因已被删除的条目失败；用字面组件约束路径，再检查实际属性。
      ; 逐级检查实际属性，防止词法上在树内、实际却经过 junction 的路径被清理。
      ${GetRoot} $0 $2
      StrCmp $2 "" kanbanosCheckPathDone
      StrCpy $R3 "present"
      StrCpy $4 "file"
    kanbanosCheckPathAttributes:
      System::Call 'kernel32::GetFileAttributesW(w r0) i.r1 ?e'
      Pop $R2
      ${If} $1 == -1
        ${If} $R2 != 2
        ${AndIf} $R2 != 3
          StrCpy $R3 "unsafe-path"
          Goto kanbanosCheckPathDone
        ${EndIf}
        ${If} $4 == "file"
          StrCpy $R3 "missing"
        ${EndIf}
      ${Else}
        IntOp $3 $1 & 0x400
        ${If} $3 != 0
          StrCpy $R3 "reparse-point"
          Goto kanbanosCheckPathDone
        ${EndIf}
        IntOp $3 $1 & 0x10
        ${If} $4 == "file"
        ${AndIf} $3 != 0
          StrCpy $R3 "unsafe-path"
          Goto kanbanosCheckPathDone
        ${EndIf}
      ${EndIf}
      ${GetParent} $0 $1
      StrCmp $1 "" kanbanosCheckPathDone
      StrCmp $1 $0 kanbanosCheckPathDone
      ; 路径根以上没有安装目录；不能把裸盘符当成当前驱动器目录读取。
      StrCmp $1 $2 kanbanosCheckPathDone
      StrCmp $1 "$2\" kanbanosCheckPathDone
      StrCpy $0 $1
      StrCpy $4 "directory"
      Goto kanbanosCheckPathAttributes
    kanbanosCheckPathDone:
  FunctionEnd

  Var KanbanOSOwnedCleanupIsUpdate

  !macro customRemoveFiles
    ; 修复：electron-builder 的 isUpdated 会覆盖 $R9；先保存模式，随后 $R9 专用于清单解码缓冲区。
    StrCpy $KanbanOSOwnedCleanupIsUpdate "0"
    ${if} ${isUpdated}
      StrCpy $KanbanOSOwnedCleanupIsUpdate "1"
    ${endIf}
    ${if} $KanbanOSOwnedCleanupIsUpdate == "0"
      SetOutPath $TEMP
    ${endIf}
    !insertmacro customRemoveFilesDiagnosticsStart
    StrCpy $R0 ""
    StrCpy $R4 "validate"
    StrCpy $R8 0
    StrCpy $R9 0
    StrCpy $R1 "${KANBANOS_INSTALL_MANIFEST_NAME}"
    StrCpy $R5 0
    ClearErrors
    GetFullPathName $0 "$INSTDIR"
    IfErrors kanbanosOwnedBadManifest
    StrCmp $0 "$INSTDIR" 0 kanbanosOwnedBadManifest
    ${GetRoot} "$INSTDIR" $0
    StrCmp $0 "" kanbanosOwnedBadManifest
    StrCmp $0 "$INSTDIR" kanbanosOwnedBadManifest
    StrCmp "$0\" "$INSTDIR" kanbanosOwnedBadManifest
    StrCpy $0 $INSTDIR 1 -1
    StrCmp $0 "\" kanbanosOwnedBadManifest
    Call ${KANBANOS_UNINSTALLER_FUNCTION_PREFIX}KanbanOSCheckOwnedPath
    ${If} $R3 == "missing"
      ${if} $KanbanOSOwnedCleanupIsUpdate == "1"
        ; 仅确实缺少清单时保留历史安装的兼容行为。
        !insertmacro KanbanOSReportUninstallerStage "cleanup-skipped reason=manifest-missing action=preserve"
        Goto kanbanosOwnedCleanupComplete
      ${endIf}
      StrCpy $R3 "manifest-missing"
    ${EndIf}
    StrCmp $R3 "present" 0 kanbanosOwnedCleanupFailed
    ; 两遍共用同一个只读句柄；只共享读访问，防止验证后清单被修改或替换。
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\$R1", i 0x80000000, i 1, p 0, i 3, i 0, p 0) p.r0 ?e'
    Pop $R2
    ${If} $0 == -1
      Goto kanbanosOwnedBadManifestWithError
    ${EndIf}
    StrCpy $R0 $0
    ClearErrors
    FileSeek $R0 0 END $R6
    IfErrors kanbanosOwnedBadManifest
    IntOp $0 ${NSIS_MAX_STRLEN} * 4
    System::Alloc $0
    Pop $R8
    IntOp $0 ${NSIS_MAX_STRLEN} * 2
    System::Alloc $0
    Pop $R9
    ${If} $R8 == 0
    ${OrIf} $R9 == 0
      Goto kanbanosOwnedBadManifest
    ${EndIf}
    StrCpy $R5 ""
    StrCpy $R7 0

    ; 修复：旧更新边读边删并跳过坏条目，可能带着部分清理的旧版本继续安装。
    ; 两种模式都完整校验后才删除；只有普通卸载会再移除空目录和卸载元数据。
    kanbanosOwnedPass:
      ClearErrors
      FileSeek $R0 0 SET
      IfErrors kanbanosOwnedBadManifest
    kanbanosOwnedRead:
      ClearErrors
      FileSeek $R0 0 CUR $5
      IfErrors kanbanosOwnedBadManifest
      FileRead $R0 $R1
      IfErrors kanbanosOwnedEndPass
      FileSeek $R0 0 CUR $6
      IfErrors kanbanosOwnedBadManifest
      ; FileRead 按系统代码页解码，只用它定位行尾，再按打包约定解码原始 UTF-8 字节。
      IntOp $6 $6 - $5
      IntOp $0 ${NSIS_MAX_STRLEN} * 4
      ${If} $6 < 3
      ${OrIf} $6 > $0
        Goto kanbanosOwnedBadManifest
      ${EndIf}
      FileSeek $R0 $5 SET
      IfErrors kanbanosOwnedBadManifest
      System::Call 'kernel32::ReadFile(p R0, p R8, i r6, *i .r5, p 0) i.r0'
      StrCmp $0 0 kanbanosOwnedBadManifest
      StrCmp $5 $6 0 kanbanosOwnedBadManifest
      IntOp $0 ${NSIS_MAX_STRLEN} - 1
      System::Call 'kernel32::MultiByteToWideChar(i 65001, i 8, p R8, i r6, p R9, i r0) i.r5'
      StrCmp $5 0 kanbanosOwnedBadManifest
      IntOp $6 $5 * 2
      IntOp $6 $R9 + $6
      System::Call '*$6(&i2 0)'
      System::Call '*$R9(&w${NSIS_MAX_STRLEN} .R1)'
      StrLen $0 $R1
      StrCmp $0 $5 0 kanbanosOwnedBadManifest
      StrCpy $0 $R1 2 -2
      StrCmp $0 "$\r$\n" 0 kanbanosOwnedBadManifest
      StrCpy $R1 $R1 -2
      Call ${KANBANOS_UNINSTALLER_FUNCTION_PREFIX}KanbanOSCheckOwnedPath
      StrCmp $R3 "present" kanbanosOwnedChecked
      StrCmp $R3 "missing" 0 kanbanosOwnedCleanupFailed
    kanbanosOwnedChecked:
      StrCmp $R1 "${APP_EXECUTABLE_FILENAME}" 0 +2
      StrCpy $R5 "1"
      ; 卸载入口和清单留到最后；受管文件失败时用户可以重试。
      StrCmp $R1 "${UNINSTALL_FILENAME}" kanbanosOwnedRead
      StrCmp $R1 "${KANBANOS_INSTALL_MANIFEST_NAME}" kanbanosOwnedRead
      StrCmp $R4 "validate" kanbanosOwnedRead
      StrCmp $R4 "prune" kanbanosOwnedPrune
      StrCmp $R3 "missing" kanbanosOwnedRead
      !insertmacro KanbanOSReportUninstallerStage "cleanup-file path=$R1"
      ${if} $KanbanOSOwnedCleanupIsUpdate == "1"
        ; 条目已拒绝通配符；保留更新时 NSIS 对只读受管文件的删除行为。
        ClearErrors
        Delete "$INSTDIR\$R1"
        IfErrors 0 kanbanosOwnedRead
        System::Call 'kernel32::GetLastError() i.R2'
        Goto kanbanosOwnedDeleteFailed
      ${endIf}
      System::Call 'kernel32::DeleteFileW(w "$INSTDIR\$R1") i.r0 ?e'
      Pop $R2
      StrCmp $0 0 kanbanosOwnedDeleteFailed
      Goto kanbanosOwnedRead
    kanbanosOwnedPrune:
      StrCpy $0 "$INSTDIR\$R1"
    kanbanosOwnedPruneParent:
      ${GetParent} $0 $1
      StrCmp $1 "" kanbanosOwnedRead
      StrCmp $1 "$INSTDIR" kanbanosOwnedRead
      RMDir "$1"
      StrCpy $0 $1
      Goto kanbanosOwnedPruneParent
    kanbanosOwnedEndPass:
      ClearErrors
      FileSeek $R0 0 CUR $0
      IfErrors kanbanosOwnedBadManifest
      StrCmp $0 $R6 0 kanbanosOwnedBadManifest
      ${If} $R4 == "validate"
        StrCmp $R5 "1" 0 kanbanosOwnedBadManifest
        ${if} $KanbanOSOwnedCleanupIsUpdate == "1"
          StrCpy $R4 "delete"
          Goto kanbanosOwnedPass
        ${endIf}
        Goto kanbanosOwnedArtifact
      ${ElseIf} $R4 == "delete"
        ${if} $KanbanOSOwnedCleanupIsUpdate == "0"
          StrCpy $R4 "prune"
          Goto kanbanosOwnedPass
        ${endIf}
      ${EndIf}
      FileClose $R0
      StrCpy $R0 ""
      System::Free $R8
      System::Free $R9
      StrCpy $R8 0
      StrCpy $R9 0
      StrCpy $R5 0
      ${if} $KanbanOSOwnedCleanupIsUpdate == "1"
        Goto kanbanosOwnedCleanupComplete
      ${endIf}

      ; 这些名称由 NSIS 在打包清单生成后写入安装树，不扫描其余内容。
    kanbanosOwnedArtifact:
      ${Select} $R7
        ${Case} 0
          StrCpy $R1 "uninstallerIcon.ico"
        ${Case} 1
          StrCpy $R1 "resources\elevate.exe"
        ${Case} 2
          StrCpy $R1 "${KANBANOS_INSTALL_MANIFEST_NAME}"
        ${Case} 3
          StrCpy $R1 "${UNINSTALL_FILENAME}"
        ${Default}
          ${If} $R4 == "validate"
            StrCpy $R7 0
            StrCpy $R4 "delete"
            Goto kanbanosOwnedPass
          ${EndIf}
          Goto kanbanosOwnedCleanupDone
      ${EndSelect}
      Call ${KANBANOS_UNINSTALLER_FUNCTION_PREFIX}KanbanOSCheckOwnedPath
      StrCmp $R3 "missing" kanbanosOwnedNextArtifact
      StrCmp $R3 "present" 0 kanbanosOwnedCleanupFailed
      StrCmp $R4 "validate" kanbanosOwnedNextArtifact
      ${If} $R7 == 2
        ; 卸载器自身可能仍被占用；先备份小型清单，失败时保留原卸载入口可重试。
        InitPluginsDir
        System::Call 'kernel32::CopyFileW(w "$INSTDIR\$R1", w "$PLUGINSDIR\$R1", i 1) i.r0 ?e'
        Pop $R2
        ${If} $0 == 0
          StrCpy $R3 "manifest-copy-failed"
          Goto kanbanosOwnedCleanupFailed
        ${EndIf}
      ${EndIf}
      System::Call 'kernel32::DeleteFileW(w "$INSTDIR\$R1") i.r0 ?e'
      Pop $R2
      StrCmp $0 0 kanbanosOwnedDeleteFailed
      ${If} $R7 == 2
        StrCpy $R5 1
      ${EndIf}
    kanbanosOwnedNextArtifact:
      ${If} $R4 != "validate"
      ${AndIf} $R7 == 1
        ; 只有已通过文件/父路径检查才尝试移除该目录；非空属于正常情况。
        RMDir "$INSTDIR\resources"
      ${EndIf}
      IntOp $R7 $R7 + 1
      Goto kanbanosOwnedArtifact
    kanbanosOwnedDeleteFailed:
      StrCpy $R3 "delete-failed"
      Goto kanbanosOwnedCleanupFailed
    kanbanosOwnedBadManifest:
      StrCpy $R2 0
    kanbanosOwnedBadManifestWithError:
      StrCpy $R3 "invalid-manifest"
    kanbanosOwnedCleanupFailed:
      ${if} $KanbanOSOwnedCleanupIsUpdate == "1"
      ${andIf} $R4 == "validate"
        StrCpy $R3 "invalid-manifest"
      ${endIf}
      ${If} $R0 != ""
        FileClose $R0
      ${EndIf}
      ${If} $R8 != 0
        System::Free $R8
      ${EndIf}
      ${If} $R9 != 0
        System::Free $R9
      ${EndIf}
      !insertmacro KanbanOSReportUninstallerStage "cleanup-failed reason=$R3 path=$R1 win32-error=$R2"
      ${If} $R4 == "prune"
      ${AndIf} $R5 == 1
        ; 保留失败路径的诊断；仅在原路径仍安全且缺失时恢复清单。
        Push $R1
        Push $R2
        Push $R3
        StrCpy $R1 "${KANBANOS_INSTALL_MANIFEST_NAME}"
        Call ${KANBANOS_UNINSTALLER_FUNCTION_PREFIX}KanbanOSCheckOwnedPath
        ${If} $R3 == "missing"
          System::Call 'kernel32::CopyFileW(w "$PLUGINSDIR\$R1", w "$INSTDIR\$R1", i 1) i.r0 ?e'
          Pop $R2
          ${If} $0 == 0
            !insertmacro KanbanOSReportUninstallerStage "cleanup-manifest-restore-failed win32-error=$R2"
          ${EndIf}
        ${ElseIf} $R3 != "present"
          !insertmacro KanbanOSReportUninstallerStage "cleanup-manifest-restore-failed reason=$R3"
        ${EndIf}
        Pop $R3
        Pop $R2
        Pop $R1
      ${EndIf}
      SetErrorLevel 2
      ${If} $LANGUAGE == 2052
        Abort "无法安全卸载 KanbanOS：$R1（$R3，Win32 错误 $R2）"
      ${Else}
        Abort "KanbanOS could not uninstall safely: $R1 ($R3, Win32 error $R2)"
      ${EndIf}
    kanbanosOwnedCleanupDone:
      RMDir "$INSTDIR"
    kanbanosOwnedCleanupComplete:
      ClearErrors
      !insertmacro customRemoveFilesDiagnosticsComplete
  !macroend
!endif

!ifndef BUILD_UNINSTALLER
  Var KanbanOSInstallerLogPath
  Var KanbanOSInstallerLogUnavailable
  Var KanbanOSInstallerProcessRole
  Var KanbanOSUninstallerDetailsUnavailable
  Var KanbanOSPreviousUninstallerSupportsManifest

  ; 详情面板和文件日志共用同一条阶段事件，避免静默安装丢失关键上下文。
  !macro KanbanOSReportInstallerStage MESSAGE
    SetDetailsPrint listonly
    DetailPrint "KanbanOS: ${MESSAGE}"
    Push "${MESSAGE}"
    Call KanbanOSWriteInstallerLog
  !macroend

  Function KanbanOSWriteInstallerLog
    Exch $R9
    Push $R0
    Push $R1
    Push $R2

    StrCmp $KanbanOSInstallerLogPath "" kanbanosInstallerLogDone
    StrCmp $KanbanOSInstallerLogUnavailable "1" kanbanosInstallerLogDone
    StrCpy $R2 0
    kanbanosInstallerLogOpen:
      ClearErrors
      FileOpen $R1 $KanbanOSInstallerLogPath a
      IfErrors kanbanosInstallerLogRetry kanbanosInstallerLogWrite
    kanbanosInstallerLogRetry:
      IntOp $R2 $R2 + 1
      IntCmp $R2 3 kanbanosInstallerLogFailed kanbanosInstallerLogWait kanbanosInstallerLogFailed
    kanbanosInstallerLogWait:
      Sleep 50
      Goto kanbanosInstallerLogOpen
    kanbanosInstallerLogWrite:
      System::Call "kernel32::GetCurrentProcessId() i.R0"
      FileSeek $R1 0 END
      FileWrite $R1 "[pid=$R0] $R9$\r$\n"
      FileClose $R1
      Goto kanbanosInstallerLogDone
    kanbanosInstallerLogFailed:
      StrCpy $KanbanOSInstallerLogUnavailable "1"
      ClearErrors
    kanbanosInstallerLogDone:
      Pop $R2
      Pop $R1
      Pop $R0
      Pop $R9
  FunctionEnd

  Function KanbanOSResetUninstallerLog
    StrCpy $KanbanOSUninstallerDetailsUnavailable ""
    ClearErrors
    FileOpen $R0 "${KANBANOS_UNINSTALLER_LOG_PATH}" w
    IfErrors kanbanosUninstallerDetailsResetFailed kanbanosUninstallerDetailsResetSucceeded
    kanbanosUninstallerDetailsResetSucceeded:
      FileClose $R0
      Goto kanbanosUninstallerDetailsResetDone
    kanbanosUninstallerDetailsResetFailed:
      ; 外层详情不能读取旧卸载器日志时仍继续安装，文件日志和退出码仍是最终依据。
      StrCpy $KanbanOSUninstallerDetailsUnavailable "1"
      ClearErrors
    kanbanosUninstallerDetailsResetDone:
  FunctionEnd

  Function KanbanOSShowUninstallerCleanupDetails
    Push $R0
    Push $R1
    Push $R2

    StrCmp $KanbanOSUninstallerDetailsUnavailable "1" kanbanosShowUninstallerDetailsDone
    ClearErrors
    FileOpen $R0 "${KANBANOS_UNINSTALLER_LOG_PATH}" r
    IfErrors kanbanosShowUninstallerDetailsDone
    kanbanosShowUninstallerDetailsRead:
      ClearErrors
      FileRead $R0 $R1
      IfErrors kanbanosShowUninstallerDetailsClose
      StrCmp $R1 "" kanbanosShowUninstallerDetailsRead
      SetDetailsPrint listonly
      DetailPrint "KanbanOS: cleanup-log $R1"
      Goto kanbanosShowUninstallerDetailsRead
    kanbanosShowUninstallerDetailsClose:
      FileClose $R0
    kanbanosShowUninstallerDetailsDone:
      Pop $R2
      Pop $R1
      Pop $R0
  FunctionEnd

  !macro preInit
    Call KanbanOSInitializeInstallerLog
  !macroend

  !macro customInit
    IfSilent kanbanosInstallerInitSilent kanbanosInstallerInitInteractive
    kanbanosInstallerInitSilent:
      !insertmacro KanbanOSReportInstallerStage "installer-initialized mode=silent"
      Goto kanbanosInstallerInitDone
    kanbanosInstallerInitInteractive:
      !insertmacro KanbanOSReportInstallerStage "installer-initialized mode=interactive"
    kanbanosInstallerInitDone:
  !macroend

  ; 这些宏由打包时的 electron-builder installSection.nsh 补丁按安装顺序调用。
  ; 只有阶段 marker 写入详情和日志，解压文件明细由 NSIS 的 File 命令在 listonly 模式输出。
  !macro customInstallSectionStarted
    !insertmacro KanbanOSReportInstallerStage "install-started"
  !macroend

  !macro customInstallCleanupStarted
    Call KanbanOSResetUninstallerLog
    !insertmacro KanbanOSReportInstallerStage "cleanup-started"
  !macroend

  !macro customInstallCleanupCompleted
    !insertmacro KanbanOSReportInstallerStage "cleanup-completed"
    Call KanbanOSShowUninstallerCleanupDetails
  !macroend

  !macro customInstallExtractStarted
    !insertmacro KanbanOSReportInstallerStage "extract-started"
  !macroend

  !macro customInstallExtractCompleted
    !insertmacro KanbanOSReportInstallerStage "extract-completed"
  !macroend

  !macro customInstallShortcutsStarted
    !insertmacro KanbanOSReportInstallerStage "shortcuts-started"
  !macroend

  !macro customInstallShortcutsCompleted
    !insertmacro KanbanOSReportInstallerStage "shortcuts-completed"
  !macroend

  Function KanbanOSDetectPreviousUninstallerCapabilities
    StrCpy $KanbanOSPreviousUninstallerSupportsManifest "0"
    ; manifest 是卸载器能力标记：存在即表示旧卸载器会按清单选择性删除。
    IfFileExists "$INSTDIR\${KANBANOS_INSTALL_MANIFEST_NAME}" 0 kanbanosPreviousUninstallerCapabilityCheckNested
      StrCpy $KanbanOSPreviousUninstallerSupportsManifest "1"
      Return

    kanbanosPreviousUninstallerCapabilityCheckNested:
      ; assisted installer 的目录页会在后续 instfilesPre 才补上 APP_FILENAME 子目录，提前兼容两种形态。
      IfFileExists "$INSTDIR\${APP_FILENAME}\${KANBANOS_INSTALL_MANIFEST_NAME}" 0 kanbanosPreviousUninstallerCapabilityDone
        StrCpy $KanbanOSPreviousUninstallerSupportsManifest "1"

    kanbanosPreviousUninstallerCapabilityDone:
  FunctionEnd

  !macro KanbanOSCleanupErrorMessage CHINESE ENGLISH
    ${If} $LANGUAGE == 2052
      MessageBox MB_OK|MB_ICONSTOP "${CHINESE}" /SD IDOK
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP "${ENGLISH}" /SD IDOK
    ${EndIf}
  !macroend

  Var KanbanOSCleanupSource
  Var KanbanOSCleanupBackup
  Var KanbanOSCleanupMode
  Var KanbanOSCleanupFailed
  Var KanbanOSCleanupManifest
  Var KanbanOSCleanupManifestHasSelf

  ; 修复原因：PowerShell 或 Add-Type 被禁用时不能阻断已退出应用的更新；随包 helper 按路径验证句柄。
  !macro KanbanOSStopPreviousInstallProcesses
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    ; CR-01 修复原因：普通 NSIS 只有 APP_64/APP_ARM64（压缩包路径），没有 APP_DIR_*；
    ; helper 来源由文件顶层的生成 define 提供，缺失在此明确失败，不得回退压缩包宏。
    !ifndef KANBANOS_INSTALLER_PROCESS_HELPER
      !error "Installer process helper requires KANBANOS_INSTALLER_PROCESS_HELPER or generated define"
    !endif
    File /oname=kanbanos-installer-process-helper.exe "${KANBANOS_INSTALLER_PROCESS_HELPER}"
    nsExec::ExecToStack /TIMEOUT=30000 `"$PLUGINSDIR\kanbanos-installer-process-helper.exe" "$installationDir\${APP_EXECUTABLE_FILENAME}"`
    Pop $R1
    Pop $R2
    StrCmp $R1 "0" kanbanosPreviousProcessesStopped
    !insertmacro KanbanOSReportInstallerStage "process-cleanup-failed exit-code=$R1 install-dir=$installationDir details=$R2"
    !insertmacro KanbanOSCleanupErrorMessage "无法验证或关闭旧版本进程，安装已停止。请关闭 KanbanOS 后重试。进程信息：$R2" "Cannot verify or close previous-version processes. Setup stopped. Close KanbanOS and retry. Process details: $R2"
    SetErrorLevel 2
    Quit
    kanbanosPreviousProcessesStopped:
      !insertmacro KanbanOSReportInstallerStage "process-cleanup-completed install-dir=$installationDir details=$R2"
  !macroend

  ; 旧卸载器已删除的文件不会自行恢复。新安装器在调用旧代码前尽力保存受管文件，
  ; 只有完整备份才能用于清理失败后的恢复；备份失败不阻断安装。
  ; 自定义 include 先于 common.nsh；延迟展开，确保卸载器名称已定义，避免正式打包 warning 6000。
  !macro KanbanOSDefineCleanupSnapshot
  Function KanbanOSCleanupSnapshot
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    StrCpy $4 0
    StrCpy $R5 ""
    StrCpy $KanbanOSCleanupFailed "0"
    StrCmp $KanbanOSCleanupMode "restore" kanbanosSnapshotRead
    StrCpy $KanbanOSCleanupBackup ""
    StrCpy $KanbanOSCleanupManifestHasSelf "0"
    IfFileExists "$KanbanOSCleanupSource\${KANBANOS_INSTALL_MANIFEST_NAME}" 0 kanbanosSnapshotDone
    ${GetParent} $KanbanOSCleanupSource $R0
    ClearErrors
    GetTempFileName $KanbanOSCleanupBackup $R0
    IfErrors kanbanosSnapshotFailed
    Delete "$KanbanOSCleanupBackup"
    CreateDirectory "$KanbanOSCleanupBackup"
    IfErrors kanbanosSnapshotFailed
    System::Call 'kernel32::CopyFileW(w "$KanbanOSCleanupSource\${KANBANOS_INSTALL_MANIFEST_NAME}", w "$KanbanOSCleanupBackup\${KANBANOS_INSTALL_MANIFEST_NAME}", i 1) i.R3 ?e'
    Pop $R4
    StrCmp $R3 "0" kanbanosSnapshotFailed
    GetTempFileName $KanbanOSCleanupManifest "$KanbanOSCleanupBackup"
    IfErrors kanbanosSnapshotFailed
    FileOpen $R5 "$KanbanOSCleanupManifest" w
    IfErrors kanbanosSnapshotFailed
    IntOp $0 ${NSIS_MAX_STRLEN} * 4
    System::Alloc $0
    Pop $4
    StrCmp $4 0 kanbanosSnapshotFailed

    kanbanosSnapshotRead:
      StrCmp $KanbanOSCleanupBackup "" kanbanosSnapshotDone
      ClearErrors
      FileOpen $R0 "$KanbanOSCleanupBackup\${KANBANOS_INSTALL_MANIFEST_NAME}" r
      IfErrors kanbanosSnapshotFailed
      FileSeek $R0 0 END $3
      IfErrors kanbanosSnapshotFailedClose
      FileSeek $R0 0 SET
      IfErrors kanbanosSnapshotFailedClose
    kanbanosSnapshotNext:
      ClearErrors
      FileSeek $R0 0 CUR $1
      IfErrors kanbanosSnapshotFailedClose
      FileRead $R0 $R1
      IfErrors kanbanosSnapshotEof
      ; 兼容旧清单时只移除自引用，不能补齐坏行或按系统代码页改写 UTF-8 文件名。
      StrCpy $R2 $R1 2 -2
      StrCmp $R2 "$\r$\n" 0 kanbanosSnapshotFailedClose
      StrCpy $R1 $R1 -2
      StrCmp $R1 "" kanbanosSnapshotFailedClose
      StrCmp $KanbanOSCleanupMode "restore" kanbanosSnapshotValidateEntry
      StrCmp $R1 "${KANBANOS_INSTALL_MANIFEST_NAME}" kanbanosSnapshotSelfEntry
      FileSeek $R0 0 CUR $2
      IfErrors kanbanosSnapshotFailedClose
      IntOp $2 $2 - $1
      IntOp $0 ${NSIS_MAX_STRLEN} * 4
      ${If} $2 < 3
      ${OrIf} $2 > $0
        Goto kanbanosSnapshotFailedClose
      ${EndIf}
      FileSeek $R0 $1 SET
      IfErrors kanbanosSnapshotFailedClose
      System::Call 'kernel32::ReadFile(p R0, p r4, i r2, *i .r1, p 0) i.r0'
      StrCmp $0 0 kanbanosSnapshotFailedClose
      StrCmp $1 $2 0 kanbanosSnapshotFailedClose
      System::Call 'kernel32::WriteFile(p R5, p r4, i r2, *i .r1, p 0) i.r0'
      StrCmp $0 0 kanbanosSnapshotFailedClose
      StrCmp $1 $2 0 kanbanosSnapshotFailedClose
      Goto kanbanosSnapshotValidateEntry
    kanbanosSnapshotEof:
      ClearErrors
      FileSeek $R0 0 CUR $0
      IfErrors kanbanosSnapshotFailedClose
      StrCmp $0 $3 kanbanosSnapshotClose kanbanosSnapshotFailedClose
    kanbanosSnapshotSelfEntry:
      StrCpy $KanbanOSCleanupManifestHasSelf "1"
      Goto kanbanosSnapshotNext
    kanbanosSnapshotFailedClose:
      StrCpy $KanbanOSCleanupFailed "1"
      Goto kanbanosSnapshotClose
    kanbanosSnapshotValidateEntry:
      ; 只接受清单中规范的相对路径，拒绝越界、通配符和卸载器自身。
      StrCpy $R2 $R1 1
      StrCmp $R2 "\" kanbanosSnapshotNext
      StrCmp $R2 "/" kanbanosSnapshotNext
      StrCpy $R2 $R1 2
      StrCmp $R2 ".." kanbanosSnapshotNext
      StrCmp $R1 "${UNINSTALL_FILENAME}" kanbanosSnapshotNext
      ; 清单已在循环前单独备份；自引用时再次排他复制会因目标存在而中止更新。
      StrCmp $R1 "${KANBANOS_INSTALL_MANIFEST_NAME}" kanbanosSnapshotNext
      ; Windows NSIS 对已删除的目标返回空路径；恢复时校验仍存在的备份，不能跳过待补回文件。
      StrCpy $R3 "$KanbanOSCleanupSource"
      StrCmp $KanbanOSCleanupMode "restore" 0 +2
        StrCpy $R3 "$KanbanOSCleanupBackup"
      GetFullPathName $R2 "$R3\$R1"
      StrCmp $R2 "$R3\$R1" 0 kanbanosSnapshotNext
      StrCpy $R2 0
    kanbanosSnapshotValidate:
      StrCpy $R3 $R1 1 $R2
      StrCmp $R3 "" kanbanosSnapshotCopy
      StrCmp $R3 "*" kanbanosSnapshotInvalidPath
      StrCmp $R3 "?" kanbanosSnapshotInvalidPath
      StrCmp $R3 ":" kanbanosSnapshotInvalidPath
      IntOp $R2 $R2 + 1
      Goto kanbanosSnapshotValidate
    kanbanosSnapshotInvalidPath:
      StrCpy $KanbanOSCleanupFailed "1"
      Goto kanbanosSnapshotClose
    kanbanosSnapshotCopy:
      StrCmp $KanbanOSCleanupMode "restore" kanbanosSnapshotRestore
      IfFileExists "$KanbanOSCleanupSource\$R1" 0 kanbanosSnapshotNext
      ${GetParent} "$KanbanOSCleanupBackup\$R1" $R2
      CreateDirectory "$R2"
      System::Call 'kernel32::CopyFileW(w "$KanbanOSCleanupSource\$R1", w "$KanbanOSCleanupBackup\$R1", i 1) i.R3 ?e'
      Pop $R4
      Goto kanbanosSnapshotCopyResult
    kanbanosSnapshotRestore:
      IfFileExists "$KanbanOSCleanupBackup\$R1" 0 kanbanosSnapshotNext
      IfFileExists "$KanbanOSCleanupSource\$R1" 0 kanbanosSnapshotRestoreMissing
      ; 同名目录不能充当恢复后的文件，否则会误报已恢复主程序。
      System::Call 'kernel32::GetFileAttributesW(w "$KanbanOSCleanupSource\$R1") i.R3'
      IntOp $R3 $R3 & 0x10
      StrCmp $R3 0 kanbanosSnapshotNext
      StrCpy $KanbanOSCleanupFailed "1"
      Goto kanbanosSnapshotNext
    kanbanosSnapshotRestoreMissing:
      ${GetParent} "$KanbanOSCleanupSource\$R1" $R2
      CreateDirectory "$R2"
      System::Call 'kernel32::CopyFileW(w "$KanbanOSCleanupBackup\$R1", w "$KanbanOSCleanupSource\$R1", i 1) i.R3 ?e'
      Pop $R4
    kanbanosSnapshotCopyResult:
      ; System 的 ?e 在 CopyFileW 返回时保存 Win32 错误，避免插件后续调用覆盖 GetLastError。
      StrCmp $R3 "0" 0 kanbanosSnapshotNext
      !insertmacro KanbanOSReportInstallerStage "cleanup-$KanbanOSCleanupMode-file-failed path=$R1 win32-error=$R4"
      StrCpy $KanbanOSCleanupFailed "1"
      StrCmp $KanbanOSCleanupMode "restore" kanbanosSnapshotNext
    kanbanosSnapshotClose:
      FileClose $R0
      StrCmp $KanbanOSCleanupMode "restore" kanbanosSnapshotRestoreManifest
      FileClose $R5
      StrCpy $R5 ""
      StrCmp $KanbanOSCleanupFailed "1" kanbanosSnapshotDone
      StrCmp $KanbanOSCleanupManifestHasSelf "1" 0 kanbanosSnapshotDone
      ; 旧卸载器也会删除打开中的清单。完整备份后，仅原子移除自引用项供旧代码读取。
      System::Call 'kernel32::MoveFileExW(w "$KanbanOSCleanupManifest", w "$KanbanOSCleanupSource\${KANBANOS_INSTALL_MANIFEST_NAME}", i 9) i.R3 ?e'
      Pop $R4
      StrCmp $R3 "0" kanbanosSnapshotFailed kanbanosSnapshotDone
    kanbanosSnapshotRestoreManifest:
      ; 旧清单可能仍存在但已去掉自引用；失败回滚须恢复原始字节，而非仅补不存在的文件。
      System::Call 'kernel32::CopyFileW(w "$KanbanOSCleanupBackup\${KANBANOS_INSTALL_MANIFEST_NAME}", w "$KanbanOSCleanupSource\${KANBANOS_INSTALL_MANIFEST_NAME}", i 0) i.R3 ?e'
      Pop $R4
      StrCmp $R3 "0" kanbanosSnapshotFailed kanbanosSnapshotDone
    kanbanosSnapshotFailed:
      StrCpy $KanbanOSCleanupFailed "1"
    kanbanosSnapshotDone:
      StrCmp $R5 "" +2
        FileClose $R5
      StrCmp $4 0 +2
        System::Free $4
      !insertmacro KanbanOSReportInstallerStage "cleanup-$KanbanOSCleanupMode-completed failed=$KanbanOSCleanupFailed backup=$KanbanOSCleanupBackup"
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
  FunctionEnd
  !macroend

  !macro customOldUninstallPrepare
    StrCpy $KanbanOSCleanupSource "$installationDir"
    !insertmacro KanbanOSStopPreviousInstallProcesses
    StrCpy $KanbanOSCleanupMode "backup"
    Call KanbanOSCleanupSnapshot
    ${If} $KanbanOSCleanupFailed == "1"
      ; 修复原因：备份是可选保护；失败时弃用半份备份，避免旧卸载失败后误用它恢复。
      !insertmacro KanbanOSReportInstallerStage "cleanup-backup-skipped path=$KanbanOSCleanupBackup"
      StrCmp $KanbanOSCleanupBackup "" kanbanosPreviousBackupCleanupDone
      ClearErrors
      RMDir /r "$KanbanOSCleanupBackup"
      IfErrors kanbanosPreviousBackupCleanupFailed
      Goto kanbanosPreviousBackupCleanupDone
      kanbanosPreviousBackupCleanupFailed:
        !insertmacro KanbanOSReportInstallerStage "cleanup-backup-delete-failed path=$KanbanOSCleanupBackup"
      kanbanosPreviousBackupCleanupDone:
      StrCpy $KanbanOSCleanupBackup ""
    ${EndIf}
  !macroend

  !macro customOldUninstallRetryFailed
    ; 上游把任意卸载非零都显示成应用未关闭；实际进程检查仍由 CHECK_APP_RUNNING 负责。
    ; 备份失败被弃用后没有可恢复的完整备份；提示必须与能否恢复一致，不能在无备份时承诺恢复。
    StrCmp $KanbanOSCleanupBackup "" kanbanosRetryExhaustedNoBackup
    !insertmacro KanbanOSReportInstallerStage "cleanup-retries-exhausted exit-code=$R0 recoverable=1"
    ${If} $LANGUAGE == 2052
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "旧版本清理失败（错误码 $R0）。请排除文件占用或权限问题后重试，或取消以恢复旧版本。日志：$KanbanOSInstallerLogPath" /SD IDCANCEL IDRETRY OneMoreAttempt
    ${Else}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Previous version cleanup failed (exit code $R0). Resolve file locks or permissions and retry, or cancel to restore the previous version. Log: $KanbanOSInstallerLogPath" /SD IDCANCEL IDRETRY OneMoreAttempt
    ${EndIf}
    Goto kanbanosRetryExhaustedDone
    kanbanosRetryExhaustedNoBackup:
    !insertmacro KanbanOSReportInstallerStage "cleanup-retries-exhausted exit-code=$R0 recoverable=0"
    ${If} $LANGUAGE == 2052
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "旧版本清理失败（错误码 $R0）。本次更新没有完整备份：排除占用后可重试，取消将退出安装且无法自动恢复旧版本文件。日志：$KanbanOSInstallerLogPath" /SD IDCANCEL IDRETRY OneMoreAttempt
    ${Else}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Previous version cleanup failed (exit code $R0). No complete backup exists for this update: retry after resolving file locks, or cancel to exit setup without automatic restore. Log: $KanbanOSInstallerLogPath" /SD IDCANCEL IDRETRY OneMoreAttempt
    ${EndIf}
    kanbanosRetryExhaustedDone:
  !macroend

  Function KanbanOSFinishOldUninstall
    ${If} $R0 != 0
      ; 修复原因：没有完整备份时不能用半份文件恢复，旧卸载失败仍由原流程报告。
      StrCmp $KanbanOSCleanupBackup "" kanbanosFinishOldUninstallDone
      StrCpy $KanbanOSCleanupMode "restore"
      Call KanbanOSCleanupSnapshot
      ${If} $KanbanOSCleanupFailed == "1"
        !insertmacro KanbanOSCleanupErrorMessage "旧版本文件恢复失败，备份已保留：$KanbanOSCleanupBackup。详细日志：$KanbanOSInstallerLogPath" "Cannot restore the previous version. Backup retained: $KanbanOSCleanupBackup. Log: $KanbanOSInstallerLogPath"
        Return
      ${EndIf}
    ${EndIf}
    StrCmp $KanbanOSCleanupBackup "" kanbanosFinishOldUninstallDone
    ClearErrors
    RMDir /r "$KanbanOSCleanupBackup"
    IfErrors kanbanosFinishOldUninstallBackupDeleteFailed
    StrCpy $KanbanOSCleanupBackup ""
    Goto kanbanosFinishOldUninstallDone
    kanbanosFinishOldUninstallBackupDeleteFailed:
      ; 修复原因：备份清理故障不影响旧卸载结果及后续新版本安装，只保留路径供排查。
      !insertmacro KanbanOSReportInstallerStage "cleanup-backup-delete-failed path=$KanbanOSCleanupBackup"
    kanbanosFinishOldUninstallDone:
  FunctionEnd

  !macro customUnInstallCheck
    Call KanbanOSFinishOldUninstall
    ; handleUninstallResult 会把旧卸载器的退出码放在 $R0；失败时显示清理诊断，
    ; 不再复用 appCannotBeClosed（该文案只适用于进程占用）。
    ${if} $R0 != 0
      ; 修复原因：静默自动更新无人值守，未设置 /SD 的模态框会一直等待用户点击，
      ; 使明确的退出码无法返回 electron-updater。静默时自动采用 IDOK，交互时仍显示提示。
      SetDetailsPrint listonly
      DetailPrint "KanbanOS: cleanup-failed exit-code=$R0"
      Call KanbanOSShowUninstallerCleanupDetails
      ; 最终错误也沿用安装器语言，避免英文 Retry/Cancel 之后固定切回中文。
      !insertmacro KanbanOSCleanupErrorMessage "旧版本清理失败（错误码 $R0）。可能是文件被占用、权限不足或磁盘空间不足。详细日志：${KANBANOS_UNINSTALLER_LOG_PATH}" "Previous version cleanup failed (exit code $R0). Files may be in use, permissions may be insufficient, or disk space may be low. Log: ${KANBANOS_UNINSTALLER_LOG_PATH}"
      SetErrorLevel 2
      Quit
    ${endif}
  !macroend

  !macro customUnInstallCheckCurrentUser
    ; per-machine 安装切换到 HKCU 旧版本时，electron-builder 会走另一条 hook；
    ; 复用同一诊断，避免同一个清理失败因注册表根键不同又退回默认文案。
    !insertmacro customUnInstallCheck
  !macroend
!endif

!define KANBANOS_INSTALL_DIR_BACK_BUTTON_WIDTH 180

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    !insertmacro KanbanOSDefineCleanupSnapshot
    ; 修复原因：异步生成的 header 可能先 include 本文件，再注册 UAC 插件目录。
    ; 在 customHeader 展开函数，确保插件已注册；preInit 仍调用同一函数和真实 UAC 判据。
    Function KanbanOSInitializeInstallerLog
      Push $R0
      Push $R1
      Push $R2
      StrCpy $KanbanOSInstallerLogUnavailable ""
      ${If} ${KANBANOS_INSTALLER_IS_ELEVATED_INNER}
        StrCpy $KanbanOSInstallerProcessRole "elevated-inner"
        StrCpy $KanbanOSInstallerLogPath "${KANBANOS_INSTALLER_ELEVATED_LOG_PATH}"
      ${Else}
        StrCpy $KanbanOSInstallerProcessRole "outer"
        StrCpy $R0 $CMDLINE
        ClearErrors
        ${GetOptions} $R0 "/LOG=" $R1
        IfErrors kanbanosInstallerLogUseDefault
        StrCmp $R1 "" kanbanosInstallerLogUseDefault
        StrCpy $KanbanOSInstallerLogPath $R1
        Goto kanbanosInstallerLogPathReady
        kanbanosInstallerLogUseDefault:
          StrCpy $KanbanOSInstallerLogPath "${KANBANOS_INSTALLER_DEFAULT_LOG_PATH}"
        kanbanosInstallerLogPathReady:
          ${GetParent} $KanbanOSInstallerLogPath $R2
          StrCmp $R2 "" kanbanosInstallerLogInitialized
          CreateDirectory "$R2"
      ${EndIf}
      kanbanosInstallerLogInitialized:
        !insertmacro KanbanOSReportInstallerStage "installer-process-started role=$KanbanOSInstallerProcessRole"
      Pop $R2
      Pop $R1
      Pop $R0
    FunctionEnd

    ; 修复原因：electron-builder 的 common.nsh 先设置 ShowInstDetails nevershow；
    ; hide 在该模板组合下仍可能留下空白列表且没有可展开入口，因此直接常显阶段详情。
    ShowInstDetails show
    !ifdef allowToChangeInstallationDirectory
      ; 修复原因：electron-builder 已在 assistedInstaller.nsh 中用该开关生成安装目录页面，
      ; 但 installUtil.nsh 随后还会用它禁止无 --updated 的手动覆盖保留快捷方式，导致旧卸载器
      ; 调用 UninstShortcut 注销开始菜单固定项。页面生成后撤掉开关，让自动更新和手动覆盖
      ; 在同一安装目录覆盖时都通过 KeepShortcuts 保留同一个 .lnk。
      !undef allowToChangeInstallationDirectory
    !endif
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
  ; 修复原因：electron-builder 会先编译卸载器，但快捷方式目标读取只在安装更新流程中调用。
  ; 若把函数带入卸载器，NSIS 会产生 6010 未引用告警，并在 /WX 下直接中断 Windows CI。
  Function KanbanOSReadShortcutTarget
    Exch $R9
    Push $R1
    Push $R2

    StrCpy $R2 ""
    System::Call 'Kernel32::SetEnvironmentVariableW(w "KANBANOS_SHORTCUT_PATH", w "$R9") i.R1'
    StrCmp $R1 "0" kanbanosReadShortcutTargetDone 0

    nsExec::ExecToStack /TIMEOUT=5000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "[Console]::Out.Write(([Activator]::CreateInstance([type]::GetTypeFromProgID('WScript.Shell'))).CreateShortcut([Environment]::GetEnvironmentVariable('KANBANOS_SHORTCUT_PATH')).TargetPath)"`
    Pop $R1
    Pop $R2
    StrCmp $R1 "0" kanbanosReadShortcutTargetDone 0
    StrCpy $R2 ""

    kanbanosReadShortcutTargetDone:
      System::Call 'Kernel32::SetEnvironmentVariableW(w "KANBANOS_SHORTCUT_PATH", p 0) i.R1'
      StrCpy $R9 "$R2"
      Pop $R2
      Pop $R1
      Exch $R9
  FunctionEnd
!endif

!macro KanbanOSRepairShortcutIfNeeded SHORTCUT_PATH LABEL_PREFIX
  ${if} ${FileExists} "${SHORTCUT_PATH}"
    Push "${SHORTCUT_PATH}"
    Call KanbanOSReadShortcutTarget
    Pop $R0
    StrCmp $R0 "$appExe" ${LABEL_PREFIX}Done 0

    ; 修复原因：历史版本可能留下指向已移动 exe 的 .lnk，但无条件覆盖正确快捷方式会让
    ; 部分 Windows 11 丢失“所有应用”索引或用户固定关系，因此只修复目标不一致的项。
    ClearErrors
    CreateShortCut "${SHORTCUT_PATH}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    IfErrors ${LABEL_PREFIX}Failed ${LABEL_PREFIX}Succeeded
    ${LABEL_PREFIX}Failed:
      DetailPrint "Unable to repair shortcut: ${SHORTCUT_PATH}"
      ClearErrors
      Goto ${LABEL_PREFIX}Done
    ${LABEL_PREFIX}Succeeded:
      WinShell::SetLnkAUMI "${SHORTCUT_PATH}" "${APP_ID}"
      ; 修复后的 .lnk 必须在最后一次写入后通知 Shell，避免开始菜单继续使用旧索引。
      System::Call 'Shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "${SHORTCUT_PATH}", p 0)'
    ${LABEL_PREFIX}Done:
  ${endIf}
!macroend

!macro customInstall
  !ifndef BUILD_UNINSTALLER
    !insertmacro KanbanOSReportInstallerStage "install-finalization-started"
  !endif
  ${if} ${isUpdated}
  ${orIf} $keepShortcuts == "true"
    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      !insertmacro KanbanOSRepairShortcutIfNeeded "$newStartMenuLink" kanbanosStartMenuShortcutRepair
    !endif

    !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
      !insertmacro KanbanOSRepairShortcutIfNeeded "$newDesktopLink" kanbanosDesktopShortcutRepair
    !endif
  ${endIf}

  ; 修复原因：手动覆盖没有 --updated，继承旧快捷方式时仍需检查目标；首次安装没有旧项，
  ; 不应额外启动 PowerShell。用户已删除的快捷方式也不会重建。
  ; assisted installer 完成页始终直接运行本次安装落盘的 exe。
  ; 修复原因：安装信息键的 InstallLocation 用于旧卸载器路径解析；卸载注册表键也写入相同值，
  ; 避免 Windows 应用列表中的卸载项长期为空，并为后续迁移提供确定目录。
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}" InstallLocation "$INSTDIR"
  !endif
  StrCpy $launchLink "$appExe"
  !ifndef BUILD_UNINSTALLER
    !insertmacro KanbanOSReportInstallerStage "install-completed"
  !endif
!macroend

!macro customPageAfterChangeDir
  Function KanbanOSResizeInstallDirBackButton
    GetDlgItem $1 $HWNDPARENT 3
    StrCmp $1 0 kanbanosResizeInstallDirBackButtonDone 0

    System::Call "*(i 0, i 0, i 0, i 0) p.r2"
    StrCmp $2 0 kanbanosResizeInstallDirBackButtonDone 0
    System::Call "user32::GetWindowRect(p r1, p r2)"
    System::Call "user32::MapWindowPoints(p 0, p $HWNDPARENT, p r2, i 2)"
    System::Call "*$2(i.r3,i.r4,i.r5,i.r6)"
    System::Free $2

    IntOp $7 $5 - $3
    IntOp $8 $6 - $4
    IntCmp $7 ${KANBANOS_INSTALL_DIR_BACK_BUTTON_WIDTH} kanbanosResizeInstallDirBackButtonDone kanbanosResizeInstallDirBackButtonResize kanbanosResizeInstallDirBackButtonDone

    kanbanosResizeInstallDirBackButtonResize:
      ; 修复原因：阻断页把“上一步”改成中文动作文案，NSIS 默认按钮宽度可能裁掉文字。
      ; 保持右边缘不动向左扩宽，避免和右侧“安装/取消”按钮重叠。
      IntOp $3 $5 - ${KANBANOS_INSTALL_DIR_BACK_BUTTON_WIDTH}
      System::Call "user32::MoveWindow(p r1, i r3, i r4, i ${KANBANOS_INSTALL_DIR_BACK_BUTTON_WIDTH}, i r8, i 1)"

    kanbanosResizeInstallDirBackButtonDone:
  FunctionEnd

  Function KanbanOSFindNestedDataDir
    Exch $R9
    Push $0
    Push $1

    StrCpy $R2 ""

    IfFileExists "$R9\.kanbanos\*.*" 0 +2
      StrCpy $R2 "$R9\.kanbanos"
    StrCmp $R2 "" 0 kanbanosFindNestedDataDirDone
    IfFileExists "$R9\.kanbanos" 0 kanbanosFindNestedDataDirListChildren
      StrCpy $R2 "$R9\.kanbanos"
    StrCmp $R2 "" 0 kanbanosFindNestedDataDirDone

    kanbanosFindNestedDataDirListChildren:
      FindFirst $0 $1 "$R9\*"
      IfErrors kanbanosFindNestedDataDirDone

    kanbanosFindNestedDataDirNext:
      StrCmp $1 "" kanbanosFindNestedDataDirClose
      StrCmp $1 "." kanbanosFindNestedDataDirContinue
      StrCmp $1 ".." kanbanosFindNestedDataDirContinue
      IfFileExists "$R9\$1\*.*" 0 kanbanosFindNestedDataDirContinue
        Push "$R9\$1"
        Call KanbanOSFindNestedDataDir
        StrCmp $R2 "" kanbanosFindNestedDataDirContinue kanbanosFindNestedDataDirClose

    kanbanosFindNestedDataDirContinue:
      FindNext $0 $1
      IfErrors kanbanosFindNestedDataDirClose
      Goto kanbanosFindNestedDataDirNext

    kanbanosFindNestedDataDirClose:
      FindClose $0

    kanbanosFindNestedDataDirDone:
      Pop $1
      Pop $0
      Pop $R9
  FunctionEnd

  Function KanbanOSBlockInstallDirContainsData
    Call KanbanOSDetectPreviousUninstallerCapabilities
    StrCmp $KanbanOSPreviousUninstallerSupportsManifest "1" kanbanosInstallDirDataBlockSkip

    ; Bugfix: 用户可能把数据存储目录放进安装目录，Windows 更新覆盖安装目录时会清掉 .kanbanos。
    ; assisted installer 会把不含应用名的选择目录补成 "$INSTDIR\${APP_FILENAME}"，所以这里按相同规则计算最终安装目录。
    ${StrContains} $R1 "${APP_FILENAME}" "$INSTDIR"
    StrCmp $R1 "" 0 kanbanosInstallDirDataBlockUseSelectedDir
    StrCpy $R0 "$INSTDIR\${APP_FILENAME}"
    Goto kanbanosInstallDirDataBlockCheckDir

    kanbanosInstallDirDataBlockUseSelectedDir:
      StrCpy $R0 "$INSTDIR"

    kanbanosInstallDirDataBlockCheckDir:
      ; 修复原因：旧阻断只检查最终安装目录直属的 .kanbanos，漏掉 data\.kanbanos 等子目录数据。
      ; 安装器覆盖安装时会管理整个安装目录树，递归命中任意 .kanbanos 都必须阻断。
      Push "$R0"
      Call KanbanOSFindNestedDataDir
      StrCmp $R2 "" kanbanosInstallDirDataBlockSkip kanbanosInstallDirDataBlockFound

    kanbanosInstallDirDataBlockFound:
      IfSilent kanbanosInstallDirDataBlockSilent

      !insertmacro MUI_HEADER_TEXT "需要修改安装目录" "当前安装目录或其子目录包含 KanbanOS 数据目录"
      nsDialogs::Create 1018
      Pop $0
      StrCmp $0 error kanbanosInstallDirDataBlockDialogFailed 0

      ${NSD_CreateLabel} 0u 0u 300u 44u "检测到该安装目录或其子目录中存在 .kanbanos 数据目录：$\r$\n$R2"
      Pop $1
      ${NSD_CreateLabel} 0u 54u 300u 70u "为避免历史会话和配置被安装器清理，请返回上一步选择其他安装目录。$\r$\n$\r$\n当前目录不能继续安装。"
      Pop $1

      GetDlgItem $1 $HWNDPARENT 1
      EnableWindow $1 0
      GetDlgItem $1 $HWNDPARENT 3
      EnableWindow $1 1
      SendMessage $1 ${WM_SETTEXT} 0 "STR:重选目录"
      Call KanbanOSResizeInstallDirBackButton

      nsDialogs::Show
      Return

    kanbanosInstallDirDataBlockDialogFailed:
      MessageBox MB_OK|MB_ICONSTOP "检测到安装目录或其子目录中存在 .kanbanos 数据目录，安装已停止。请重新运行安装器并选择其他安装目录。"
      SetErrorLevel 1
      Quit

    kanbanosInstallDirDataBlockSilent:
      SetErrorLevel 1
      Quit

    kanbanosInstallDirDataBlockSkip:
      Abort
  FunctionEnd

  Function KanbanOSBlockInstallDirContainsDataLeave
    ; 修复原因：阻断页的下一步按钮已禁用，但自动化或系统快捷键仍可能触发下一页。
    ; leave 回调只处理继续前进的路径，这里强制留在当前页，确保用户只能返回修改安装目录。
    Abort
  FunctionEnd

  Page custom KanbanOSBlockInstallDirContainsData KanbanOSBlockInstallDirContainsDataLeave
!macroend
