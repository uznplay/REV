--
-- REV / Cheat Engine MCP loader
--
-- Ensures the AITools MCP server (Extensions\AITools\mcpserver.lua) is running
-- so that the REV Node MCP bridge can talk to Cheat Engine over
-- 127.0.0.1:<port> using line-delimited JSON-RPC.
--
-- Cheat Engine loads folder based extensions (Extensions\AITools) before the
-- scripts in this autorun folder, so MCPServer is normally already defined here.
--
-- Port resolution order:
--   1. environment variable REV_CE_PORT
--   2. Cheat Engine setting  MCPServer / Port  (the "MCP Server Port" field)
--   3. 20000
--

local REV_PORT_DEFAULT = 20000
local REV_MCP_TIMEOUT_SECONDS = 120

local function revResolvePort()
  local envPort = nil
  if os and os.getenv then
    envPort = tonumber(os.getenv('REV_CE_PORT'))
  end
  if envPort and envPort > 0 and envPort < 65536 then
    return envPort
  end

  local ok, s = try(function() return getSettings('MCPServer', true) end)
  if ok and s and s.Value then
    local p = tonumber(s.Value['Port'])
    if p and p > 0 and p < 65536 then
      return p
    end
  end

  return REV_PORT_DEFAULT
end

local function revLoadExtension()
  -- Fallback only: used when the Extensions loader did not run (e.g. CE started
  -- with autorun-only scripting, or the extension folder was renamed).
  local sep = (getOperatingSystem() == 0) and '\\' or '/'
  local base = getCheatEngineDir() .. sep .. 'Extensions' .. sep .. 'AITools' .. sep
  if not io or not io.open or not io.open(base .. 'mcpserver.lua', 'r') then
    return false
  end

  local files = { 'aibase.lua', 'skills.lua', 'tools' .. sep .. 'aitools.lua', 'mcpserver.lua' }
  for _, f in ipairs(files) do
    local full = base .. f
    local fh = io.open(full, 'r')
    if fh then
      fh:close()
      local loaded = try(function() return dofile(full) end)
      if not loaded then
        print('[REV] failed to load ' .. full)
      end
    end
  end
  return MCPServer ~= nil
end

local function revStart()
  if MCPServer == nil then
    if not revLoadExtension() then
      print('[REV] AITools extension not found. From REV call ce_install_extension({ apply:true }), or paste the ce_hot_load chunk into the Lua Engine.')
      return
    end
  end

  if MCPServer.running then
    print(string.format('[REV] Cheat Engine MCP server already running on port %d', MCPServer.port))
    return
  end

  local port = revResolvePort()
  if MCPServer.start(port, true) then
    print(string.format('[REV] Cheat Engine MCP server listening on 127.0.0.1:%d', port))
  else
    print('[REV] could not bind the Cheat Engine MCP server socket')
  end
end

-- Cheat Engine initialises Lua before the main form is fully ready; defer slightly
-- so that the settings/registry access and the socket server are usable.
-- Do NOT call t.destroy() inside OnTimer: freeing a Lazarus TTimer inside its own
-- callback triggers an EAccessViolation when the LCL dispatcher returns.
local timer = createTimer(MainForm)
timer.Interval = 1500
timer.OnTimer = function(t)
  t.Enabled = false
  try(revStart)
end
timer.Enabled = true

-- Expose the timeout so long running auto-assembler / lua calls do not get cut short.
if MCPServer then
  MCPServer.requestTimeout = REV_MCP_TIMEOUT_SECONDS
end
