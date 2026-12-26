@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if not "%ERRORLEVEL%"=="0" goto :no_node

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>nul
if not "%ERRORLEVEL%"=="0" goto :old_node

if not exist "node_modules" goto :no_modules

node "scripts\dev.mjs" --open %*
set "EXIT_CODE=%ERRORLEVEL%"
if "%EXIT_CODE%"=="0" exit /b 0
echo.
echo Офис завершился с ошибкой (код %EXIT_CODE%).
pause
exit /b %EXIT_CODE%

:no_node
echo Node.js не найден. Установите Node.js версии 24 или новее: https://nodejs.org/
pause
exit /b 1

:old_node
echo Требуется Node.js версии 24 или новее. Обнаружена версия:
node -v
echo Скачайте актуальную версию на https://nodejs.org/
pause
exit /b 1

:no_modules
echo Зависимости не установлены (папка node_modules отсутствует).
echo Выполните в этой папке команду: npm install --ignore-scripts
pause
exit /b 1
