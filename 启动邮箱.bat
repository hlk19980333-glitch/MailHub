@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo   ============================================
echo      MailHub - 本地邮箱客户端
echo   ============================================
echo.

REM 检查 node
where node >nul 2>nul
if errorlevel 1 (
  echo   [错误] 没有找到 Node.js，请先安装：https://nodejs.org
  echo.
  pause
  exit /b 1
)

REM 检查依赖
if not exist "node_modules" (
  echo   首次运行，正在安装依赖，请稍候...
  echo.
  call npm install --omit=dev
  if errorlevel 1 (
    echo   [错误] 依赖安装失败
    pause
    exit /b 1
  )
)

echo   服务已启动，正在打开浏览器...
echo   地址: http://127.0.0.1:8787
echo   按 Ctrl+C 停止服务
echo.
start "" http://127.0.0.1:8787
node server.js
pause
