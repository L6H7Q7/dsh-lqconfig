@echo off
chcp 65001 >nul
title 刷新会话索引
cd /d "%~dp0"

echo ================================================
echo   重新扫描会话库（约 2-5 秒）
echo ================================================
echo.

node build-index.mjs

if errorlevel 1 (
  echo.
  echo  出错了。检查一下 node 是否可用：node -v
  pause
  exit /b 1
)

echo.
choice /c YN /n /m "现在打开索引页面吗？(Y/N)"
if errorlevel 2 goto done
start "" "会话索引.html"

:done
echo.
echo 关掉这个窗口就行。
timeout /t 3 >nul
