@echo off
setlocal
if "%~1"=="" (
  echo Usage: install-cloud-course-video.bat "installed-MetaSheet-directory" ["matching-package.zip"]
  exit /b 2
)
if "%~2"=="" goto media
set "APP_ENV=%~f1\docker\app.env"
if exist "%~f1\app.env" (
  if exist "%~f1\docker\app.env" (
    echo Both app.env and docker\app.env exist. Confirm which configuration is effective before upgrading.
    exit /b 2
  )
  set "APP_ENV=%~f1\app.env"
)
if not exist "%APP_ENV%" (
  echo The installed application environment file is missing.
  exit /b 2
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ops\multitable-onprem-package-upgrade-inplace.ps1" -RootDir "%~f1" -PackageArchive "%~f2" -EnvFile "%APP_ENV%"
if not "%ERRORLEVEL%"=="0" exit /b %ERRORLEVEL%
:media
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ops\install-elearning-silo.ps1" -AppRoot "%~f1" -PayloadRoot "%~dp0media-runtime\windows-amd64"
exit /b %ERRORLEVEL%
