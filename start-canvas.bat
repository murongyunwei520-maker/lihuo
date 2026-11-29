@echo off
rem Unified entry: start-canvas and open-canvas now behave the same.
rem open-canvas rebuilds web\dist when the source changed, starts the bridge,
rem serves the built bundle and opens /canvas.
rem (vite dev caused white screens: stale module URLs 404 -> index.html served as JS.)
call "%~dp0open-canvas.bat"
exit /b %ERRORLEVEL%
