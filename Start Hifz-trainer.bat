@echo off
rem Opent de Hifz-trainer in Google Chrome (of Edge als Chrome ontbreekt).
set "APP=%~dp0index.html"
set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if exist "%CHROME%" (
  start "" "%CHROME%" "%APP%"
  exit /b
)
start "" msedge "%APP%"
