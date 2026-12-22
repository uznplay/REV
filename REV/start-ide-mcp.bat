@echo off
setlocal
cd /d "%~dp0"
echo [REV Agent IDE MCP] Starting local Agent IDE + REV Browser MCP server + HTTPS tunnel...
node src/agent-ide-mcp-server.js
pause
