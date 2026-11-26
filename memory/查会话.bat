@echo off
chcp 65001 >nul
title 查历史会话
cd /d "%~dp0"

echo ================================================
echo   翻 DSH 的历史对话
echo ================================================
echo.
echo 直接回车 = 看最近 25 个会话
echo 输入关键词 = 全库搜索（比如：油猴、GGUF、字幕）
echo.
set /p KW=请输入关键词：

echo.
if "%KW%"=="" (
  node locate.mjs
) else (
  node locate.mjs %KW%
)

echo.
echo ================================================
echo 想看你当时说的原话，复制上面的 ID 再跑：
echo   node locate.mjs --dump 8位ID --all
echo ================================================
pause
