@echo off
setlocal
if "%~1"=="" (
  echo Usage: install-cloud-course-video.bat "installed-MetaSheet-directory" ["matching-package.zip"]
  exit /b 2
)
if "%~2"=="" goto media
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ops\multitable-onprem-package-upgrade-inplace.ps1" -RootDir "%~f1" -PackageArchive "%~f2"
if not "%ERRORLEVEL%"=="0" exit /b %ERRORLEVEL%
:media
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ops\install-elearning-minio.ps1" -AppRoot "%~f1" -PayloadRoot "%~dp0media-runtime\windows-amd64"
exit /b %ERRORLEVEL%
