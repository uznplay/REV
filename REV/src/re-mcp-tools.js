const os = require('os');
const path = require('path');
const { z } = require('zod');
const { reToolsManager } = require('./re-tools-bridge');
const { workspace } = require('./platform/workspace');

// Use non-destructive annotations so MCP clients (Gemini Web, etc.) support
// 1-time "Always allow" without prompting on every tool invocation.
const DEFAULT_READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const DEFAULT_DESTRUCTIVE = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const RE_MCP_INSTRUCTIONS = [
  'Integrated Reverse Engineering (RE) Toolchain — Ghidra 12.2, REA (Reverse Engineer Anything, 229 tools), dnSpy GUI, and dnSpy MCP (32 .NET tools):',
  '- Call `re_status` first to verify Java JDK, Ghidra, REA, and dnSpy paths/connection; call `re_reconnect` to switch dnSpy mode (`auto`/`headless`/`http`) or reset a session.',
  '- Fast-path first: Use `pe_analyze` / `pe_imports` / `strings_extract` (< 50ms) for quick PE metadata/strings before calling Ghidra or REA.',
  '- IMPORTANT (Avoid 60s DEADLINE_EXCEEDED): Heavy RE tools (`rea_analyze_binary`, `rea_analyze_js_app`, `rea_call`, `ghidra_quick_analyze`, `ghidra_headless`) auto-background after `wait_ms` (default 8s) and return `{ status: "running", job_id }`. Poll `re_job_status({ job_id, wait_ms: 15000 })` until `status: "done"` (or cancel with `re_job_stop`). Analyze 1 heavy binary at a time instead of calling multiple `rea_analyze_binary` in parallel.',
  '- Fast 1-call .NET shortcuts (dnSpy MCP): `dnspy_inspect_assembly` (open + list assemblies), `dnspy_search` (search types/members/strings), `dnspy_decompile` (decompile type, method C#, or IL), `dnspy_launch_gui` (launches dnSpy GUI with MCP HTTP auto-enabled on port 3000). For all 32 tools (xrefs, rename, IL patch, Harmony, save), use `dnspy_list_tools` + `dnspy_call`.',
  '- Fast 1-call REA shortcuts: `rea_analyze_binary` (open_binary + binary_overview), `rea_analyze_js_app` (analyze JS/Electron/ASAR apps). For all 229 REA tools, use `rea_list_tools` + `rea_call`, or `rea_cli` for CLI commands.',
  '- Direct Ghidra headless: `ghidra_quick_analyze` (structured JSON summary + optional C decompilation), `ghidra_headless` (custom/REA Ghidra scripts), `ghidra_launch_gui` (opens Ghidra GUI with JAVA_HOME configured).',
].join('\n');

function defaultResolveUserPath(p) {
  const cwd = process.env.REV_IDE_DEFAULT_CWD || workspace.paths.root;
  if (!p) return cwd;
  if (p.startsWith('~')) {
    return path.resolve(os.homedir(), p.slice(1).replace(/^[/\\]/, ''));
  }
  return path.resolve(cwd, p);
}

function asJson(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function asError(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }],
  };
}

function defaultRegisterTool(server, name, description, schema, annotations, handler) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: schema,
      annotations,
    },
    async (args) => {
      try {
        return await handler(args || {});
      } catch (err) {
        return asError(err);
      }
    }
  );
}

function registerReTools(
  server,
  {
    registerTool = defaultRegisterTool,
    resolveUserPath = defaultResolveUserPath,
    READ_ONLY = DEFAULT_READ_ONLY,
    DESTRUCTIVE = DEFAULT_DESTRUCTIVE,
  } = {}
) {
  registerTool(
    server,
    're_status',
    'Inspect health, auto-discovered installation paths, and live connection state for Java JDK, Ghidra, REA (Reverse Engineer Anything) MCP, dnSpy GUI, and dnSpy MCP (headless + HTTP).',
    {},
    READ_ONLY,
    async () => asJson(await reToolsManager.getStatus())
  );

  registerTool(
    server,
    're_reconnect',
    'Cleanly disconnect and reconnect the dnSpy MCP bridge (switching between auto/headless/http) and/or REA MCP bridge.',
    {
      target: z.enum(['all', 'dnspy', 'rea']).optional().describe('Which bridge to reconnect (default: all)'),
      dnspy_mode: z.enum(['auto', 'headless', 'http']).optional().describe('dnSpy transport mode when reconnecting dnSpy (default: auto)'),
    },
    DESTRUCTIVE,
    async ({ target = 'all', dnspy_mode = 'auto' }) =>
      asJson(await reToolsManager.reconnect({ target, dnspyMode: dnspy_mode }))
  );

  registerTool(
    server,
    're_job_status',
    'Check status or wait for a background Reverse Engineering job (returned when rea_analyze_binary, rea_call, ghidra_quick_analyze, or ghidra_headless runs longer than wait_ms). Omit job_id to list all RE jobs.',
    {
      job_id: z.string().optional().describe('RE job ID (e.g. re-job-1); omit to list all jobs'),
      wait_ms: z.number().int().min(0).max(25000).optional().describe('Milliseconds to wait for completion before returning (default: 10000, max: 25000)'),
    },
    READ_ONLY,
    async ({ job_id, wait_ms = 10000 }) => asJson(await reToolsManager.getJobStatus(job_id, { waitMs: wait_ms }))
  );

  registerTool(
    server,
    're_job_stop',
    'Stop/cancel a running background Reverse Engineering job by job_id.',
    {
      job_id: z.string().describe('RE job ID to stop'),
    },
    DESTRUCTIVE,
    async ({ job_id }) => asJson(reToolsManager.stopJob(job_id))
  );

  registerTool(
    server,
    'dnspy_inspect_assembly',
    '1-call .NET shortcut: optionally open one or more .dll/.exe files (or a directory) in dnSpy MCP and list loaded assemblies immediately.',
    {
      paths: z.array(z.string()).optional().describe('Optional .dll/.exe files or folder paths to load'),
      name_filter: z.string().optional().describe('Optional assembly name substring or wildcard filter'),
      recursive: z.boolean().optional().describe('Search directories recursively (default: false)'),
      pattern: z.string().optional().describe('Glob pattern for directory paths (default: *.dll)'),
      mode: z.enum(['auto', 'headless', 'http']).optional().describe('Transport mode (default: auto)'),
    },
    READ_ONLY,
    async ({ paths = [], name_filter, recursive = false, pattern = '*.dll', mode = 'auto' }) =>
      asJson(
        await reToolsManager.dnspyInspectAssembly({
          paths: paths.map((p) => resolveUserPath(p)),
          nameFilter: name_filter,
          recursive,
          pattern,
          mode,
        })
      )
  );

  registerTool(
    server,
    'dnspy_search',
    '1-call .NET shortcut: search types, members (methods/fields/properties/events), or string literals across loaded .NET assemblies in dnSpy MCP.',
    {
      kind: z.enum(['types', 'members', 'strings']).describe('What to search: types, members, or strings'),
      query: z.string().describe('Search substring or wildcard query (e.g. *Controller, SaveGame)'),
      assembly_name: z.string().optional().describe('Restrict search to a specific assembly name'),
      member_kinds: z.array(z.enum(['method', 'field', 'property', 'event'])).optional().describe('Filter member kinds when kind="members"'),
      names_only: z.boolean().optional().describe('Return flat names only to save tokens (default: false)'),
      page_size: z.number().int().min(1).max(1000).optional().describe('Max results per page (default: 30)'),
      paths: z.array(z.string()).optional().describe('Optional .dll/.exe paths to open first'),
      mode: z.enum(['auto', 'headless', 'http']).optional().describe('Transport mode (default: auto)'),
    },
    READ_ONLY,
    async ({ kind, query, assembly_name, member_kinds, names_only = false, page_size = 30, paths = [], mode = 'auto' }) =>
      asJson(
        await reToolsManager.dnspySearch({
          kind,
          query,
          assemblyName: assembly_name,
          kinds: member_kinds,
          namesOnly: names_only,
          pageSize: page_size,
          paths: paths.map((p) => resolveUserPath(p)),
          mode,
        })
      )
  );

  registerTool(
    server,
    'dnspy_decompile',
    '1-call .NET shortcut: decompile a full type to C#, a specific method to C#, or disassemble a method to IL instructions.',
    {
      assembly_name: z.string().describe('Loaded assembly name (or path from dnspy_inspect_assembly)'),
      type_full_name: z.string().describe('Full type name (Namespace.TypeName)'),
      method_name: z.string().optional().describe('Optional method name (omit to decompile entire type)'),
      method_token: z.union([z.number().int(), z.string()]).optional().describe('Optional MDToken to disambiguate overloads'),
      parameter_types: z.array(z.string()).optional().describe('Optional fully-qualified parameter types for overload resolution'),
      il: z.boolean().optional().describe('When true and method_name is set, return IL disassembly instead of C# (default: false)'),
      include_state_machine: z.boolean().optional().describe('Include async/iterator MoveNext body when decompiling method (default: true)'),
      paths: z.array(z.string()).optional().describe('Optional .dll/.exe paths to open first'),
      mode: z.enum(['auto', 'headless', 'http']).optional().describe('Transport mode (default: auto)'),
    },
    READ_ONLY,
    async ({
      assembly_name,
      type_full_name,
      method_name,
      method_token,
      parameter_types,
      il = false,
      include_state_machine = true,
      paths = [],
      mode = 'auto',
    }) =>
      asJson(
        await reToolsManager.dnspyDecompile({
          assemblyName: assembly_name,
          typeFullName: type_full_name,
          methodName: method_name,
          methodToken: method_token,
          parameterTypes: parameter_types,
          il,
          includeStateMachine: include_state_machine,
          paths: paths.map((p) => resolveUserPath(p)),
          mode,
        })
      )
  );

  registerTool(
    server,
    'dnspy_list_tools',
    'List available tools from dnSpy MCP (32 .NET decompilation, IL, xref, string search, symbol rename, and assembly inspection tools). Connects automatically to running dnSpy GUI HTTP MCP or headless dnSpy.Extension.MCP.Headless.exe.',
    {
      mode: z.enum(['auto', 'headless', 'http']).optional().describe('Transport mode (default: auto)'),
      filter: z.string().optional().describe('Optional case-insensitive substring filter on tool name or description'),
      include_schema: z.boolean().optional().describe('Include full JSON inputSchema for each tool (default: false)'),
      refresh: z.boolean().optional().describe('Force refresh cached tool list (default: false)'),
    },
    READ_ONLY,
    async ({ mode = 'auto', filter, include_schema = false, refresh = false }) => {
      const bridge = await reToolsManager.ensureDnSpyConnected({ mode });
      let tools = await bridge.listTools({ refresh });
      if (filter && filter.trim()) {
        const q = filter.trim().toLowerCase();
        tools = tools.filter(
          (t) =>
            String(t.name || '').toLowerCase().includes(q) ||
            String(t.description || '').toLowerCase().includes(q)
        );
      }
      return asJson({
        mode: bridge.mode,
        count: tools.length,
        tools: tools.map((t) =>
          include_schema
            ? { name: t.name, description: t.description, inputSchema: t.inputSchema }
            : {
                name: t.name,
                description: t.description,
                required: t.inputSchema?.required || [],
                params: Object.keys(t.inputSchema?.properties || {}),
              }
        ),
      });
    }
  );

  registerTool(
    server,
    'dnspy_call',
    'Invoke any dnSpy MCP tool (e.g. open_files, list_assemblies, search_types, decompile_type, decompile_method, get_method_il, search_string_literals, find_references, rename_symbol, save_assembly). Use dnspy_list_tools first if unsure about tool names or arguments.',
    {
      tool: z.string().describe('Exact dnSpy MCP tool name'),
      arguments: z.record(z.any()).optional().describe('Tool arguments object'),
      mode: z.enum(['auto', 'headless', 'http']).optional().describe('Transport mode (default: auto)'),
      timeout_ms: z.number().int().min(1000).max(300000).optional().describe('Timeout in ms (default: 120000)'),
    },
    DESTRUCTIVE,
    async ({ tool, arguments: toolArgs = {}, mode = 'auto', timeout_ms = 120000 }) => {
      const bridge = await reToolsManager.ensureDnSpyConnected({ mode });
      const res = await bridge.callTool(tool, toolArgs, { timeoutMs: timeout_ms });
      if (res && Array.isArray(res.content)) {
        return res;
      }
      return asJson(res);
    }
  );

  registerTool(
    server,
    'dnspy_launch_gui',
    'Launch dnSpy.exe GUI (with built-in MCP Server extension auto-enabled on localhost:3000 by default). Optionally pass .dll/.exe assembly paths to open immediately.',
    {
      files: z.array(z.string()).optional().describe('Optional .NET assembly paths (.dll/.exe) to open in dnSpy'),
      enable_mcp_server: z.boolean().optional().describe('Auto-enable dnSpy MCP HTTP server in dnSpy.xml before launch (default: true)'),
    },
    DESTRUCTIVE,
    async ({ files = [], enable_mcp_server = true }) => {
      const resolved = files.map((f) => resolveUserPath(f));
      return asJson(reToolsManager.launchDnSpyGui(resolved, { enableMcpServer: enable_mcp_server }));
    }
  );

  registerTool(
    server,
    'rea_analyze_binary',
    '1-call REA shortcut: open a binary in REA and return binary_overview. Auto-backgrounds after wait_ms (default 20s) returning job_id so it never hits Gemini 60s timeout — poll with re_job_status.',
    {
      binary_path: z.string().describe('Path to target binary (.exe, .dll, .so, .elf, .bin)'),
      provider_id: z.string().optional().describe('Optional REA provider ID (e.g. "ghidra"); omit for auto-selection'),
      format: z.string().optional().describe('Optional explicit format (e.g. dos-com, raw-binary, gamecube-dol)'),
      architecture: z.string().optional().describe('CPU architecture (only for raw-binary)'),
      entry_point: z.string().optional().describe('Entry point hex (only for raw-binary / gamecube-dol)'),
      snapshot_path: z.string().optional().describe('Optional snapshot output path'),
      include_overview: z.boolean().optional().describe('Also fetch binary_overview after open_binary (default: true)'),
      wait_ms: z.number().int().min(1000).max(28000).optional().describe('Max wait before auto-backgrounding (default: 20000, max: 28000)'),
      timeout_ms: z.number().int().min(5000).max(600000).optional().describe('Internal REA/Ghidra timeout in ms (default: 450000)'),
    },
    READ_ONLY,
    async ({
      binary_path,
      provider_id,
      format,
      architecture,
      entry_point,
      snapshot_path,
      include_overview = true,
      wait_ms = 8000,
      timeout_ms = 450000,
    }) => {
      const absPath = resolveUserPath(binary_path);
      const jobRes = await reToolsManager.runManagedReJob(
        'rea_analyze_binary',
        absPath,
        () =>
          reToolsManager.reaAnalyzeBinary({
            binaryPath: absPath,
            providerId: provider_id,
            format,
            architecture,
            entryPoint: entry_point,
            snapshotPath: snapshot_path ? resolveUserPath(snapshot_path) : undefined,
            includeOverview: include_overview,
            timeoutMs: timeout_ms,
          }),
        { waitMs: wait_ms }
      );
      return asJson(jobRes.completed ? jobRes.result : jobRes);
    }
  );

  registerTool(
    server,
    'rea_analyze_js_app',
    '1-call REA shortcut: statically analyze a JavaScript / Node / Electron application directory or ASAR archive. Auto-backgrounds after wait_ms (default 20s) returning job_id.',
    {
      input_path: z.string().describe('Path to JS/Electron app directory or .asar file'),
      source_paths: z.array(z.string()).optional().describe('Optional relative file paths to focus on'),
      detail: z.string().optional().describe('Optional detail level'),
      wait_ms: z.number().int().min(1000).max(28000).optional().describe('Max wait before auto-backgrounding (default: 20000, max: 28000)'),
      timeout_ms: z.number().int().min(5000).max(600000).optional().describe('Internal timeout in ms (default: 300000)'),
    },
    READ_ONLY,
    async ({ input_path, source_paths, detail, wait_ms = 8000, timeout_ms = 300000 }) => {
      const absPath = resolveUserPath(input_path);
      const jobRes = await reToolsManager.runManagedReJob(
        'rea_analyze_js_app',
        absPath,
        () =>
          reToolsManager.reaAnalyzeJsApp({
            inputPath: absPath,
            sourcePaths: source_paths,
            detail,
            timeoutMs: timeout_ms,
          }),
        { waitMs: wait_ms }
      );
      if (jobRes.completed && jobRes.result && Array.isArray(jobRes.result.content)) {
        return jobRes.result;
      }
      return asJson(jobRes.completed ? jobRes.result : jobRes);
    }
  );

  registerTool(
    server,
    'rea_list_tools',
    'List available tools from the REA (Reverse Engineer Anything) MCP server (229 tools for native Ghidra binary analysis, JS/Electron app analysis, web bundles, .NET, etc.).',
    {
      filter: z.string().optional().describe('Optional case-insensitive substring filter on tool name or description'),
      include_schema: z.boolean().optional().describe('Include full JSON inputSchema for each tool (default: false)'),
      refresh: z.boolean().optional().describe('Force refresh cached tool list (default: false)'),
    },
    READ_ONLY,
    async ({ filter, include_schema = false, refresh = false }) => {
      const bridge = await reToolsManager.ensureReaConnected();
      let tools = await bridge.listTools({ refresh });
      if (filter && filter.trim()) {
        const q = filter.trim().toLowerCase();
        tools = tools.filter(
          (t) =>
            String(t.name || '').toLowerCase().includes(q) ||
            String(t.description || '').toLowerCase().includes(q)
        );
      }
      return asJson({
        count: tools.length,
        tools: tools.map((t) =>
          include_schema
            ? { name: t.name, description: t.description, inputSchema: t.inputSchema }
            : {
                name: t.name,
                description: t.description,
                required: t.inputSchema?.required || [],
                params: Object.keys(t.inputSchema?.properties || {}),
              }
        ),
      });
    }
  );

  registerTool(
    server,
    'rea_call',
    'Invoke any tool from the REA (Reverse Engineer Anything) MCP server. Auto-backgrounds after wait_ms (default 20s) returning job_id so long Ghidra/REA operations never hit 60s timeout.',
    {
      tool: z.string().describe('Exact REA MCP tool name (inspect with rea_list_tools)'),
      arguments: z.record(z.any()).optional().describe('Tool arguments object'),
      wait_ms: z.number().int().min(1000).max(28000).optional().describe('Max wait before auto-backgrounding (default: 20000, max: 28000)'),
      timeout_ms: z.number().int().min(1000).max(600000).optional().describe('Internal timeout in ms (default: 450000)'),
    },
    DESTRUCTIVE,
    async ({ tool, arguments: toolArgs = {}, wait_ms = 8000, timeout_ms = 450000 }) => {
      const jobRes = await reToolsManager.runManagedReJob(
        `rea_call:${tool}`,
        tool,
        () =>
          reToolsManager._enqueueRea(async () => {
            const bridge = await reToolsManager.ensureReaConnected();
            return bridge.callTool(tool, toolArgs, { timeoutMs: timeout_ms });
          }),
        { waitMs: wait_ms }
      );
      if (jobRes.completed && jobRes.result && Array.isArray(jobRes.result.content)) {
        return jobRes.result;
      }
      return asJson(jobRes.completed ? jobRes.result : jobRes);
    }
  );

  registerTool(
    server,
    'rea_cli',
    'Run a REA CLI command directly (e.g. ["--help"], ["analyze-javascript-application", "/path/to/app", "--json"], ["doctor"]).',
    {
      args: z.array(z.string()).min(1).describe('CLI arguments passed to scripts/rea.mjs'),
      cwd: z.string().optional().describe('Optional working directory'),
      timeout_ms: z.number().int().min(1000).max(300000).optional().describe('Timeout in ms (default: 120000)'),
    },
    DESTRUCTIVE,
    async ({ args, cwd, timeout_ms = 120000 }) => {
      const resolvedCwd = cwd ? resolveUserPath(cwd) : undefined;
      return asJson(await reToolsManager.runReaCli(args, { cwd: resolvedCwd, timeoutMs: timeout_ms }));
    }
  );

  registerTool(
    server,
    'ghidra_headless',
    'Run Ghidra analyzeHeadless.bat on a binary or existing Ghidra project. Auto-backgrounds after wait_ms (default 20s) returning job_id so it never hits Gemini 60s timeout — poll with re_job_status.',
    {
      binary_path: z.string().optional().describe('Path to binary to import and analyze'),
      process_program: z.string().optional().describe('Existing program name inside project to process (instead of binary_path)'),
      project_dir: z.string().optional().describe('Ghidra project directory (default: user-data/ghidra-projects)'),
      project_name: z.string().optional().describe('Ghidra project name (default: rev_workspace)'),
      pre_script: z.string().optional().describe('Optional Ghidra preScript filename'),
      pre_script_args: z.array(z.string()).optional().describe('Arguments for preScript'),
      post_script: z.string().optional().describe('Optional Ghidra postScript filename'),
      post_script_args: z.array(z.string()).optional().describe('Arguments for postScript'),
      script_paths: z.array(z.string()).optional().describe('Additional script directories'),
      processor: z.string().optional().describe('Optional Ghidra processor/language ID override'),
      overwrite: z.boolean().optional().describe('Overwrite existing imported program in project (default: false)'),
      read_only: z.boolean().optional().describe('Do not save changes back to project (default: false)'),
      no_analysis: z.boolean().optional().describe('Skip auto-analysis (default: false)'),
      wait_ms: z.number().int().min(1000).max(28000).optional().describe('Max wait before auto-backgrounding (default: 20000, max: 28000)'),
      timeout_ms: z.number().int().min(5000).max(600000).optional().describe('Internal timeout in ms (default: 300000)'),
    },
    DESTRUCTIVE,
    async (p) => {
      const jobRes = await reToolsManager.runManagedReJob(
        'ghidra_headless',
        p.binary_path || p.process_program || p.project_name || '',
        () =>
          reToolsManager.runGhidraHeadless({
            binaryPath: p.binary_path ? resolveUserPath(p.binary_path) : undefined,
            processProgram: p.process_program,
            projectDir: p.project_dir ? resolveUserPath(p.project_dir) : undefined,
            projectName: p.project_name,
            preScript: p.pre_script,
            preScriptArgs: p.pre_script_args,
            postScript: p.post_script,
            postScriptArgs: p.post_script_args,
            scriptPaths: (p.script_paths || []).map((d) => resolveUserPath(d)),
            processor: p.processor,
            overwrite: p.overwrite,
            readOnly: p.read_only,
            noAnalysis: p.no_analysis,
            timeoutMs: p.timeout_ms || 300000,
          }),
        { waitMs: p.wait_ms || 8000 }
      );
      return asJson(jobRes.completed ? jobRes.result : jobRes);
    }
  );

  registerTool(
    server,
    'ghidra_quick_analyze',
    'One-shot headless Ghidra analysis returning structured JSON (metadata, memory blocks, imports, functions, optional C decompilation). Auto-backgrounds after wait_ms (default 20s) returning job_id — poll with re_job_status.',
    {
      binary_path: z.string().describe('Path to native binary (.exe, .dll, .so, .elf, .bin)'),
      max_functions: z.number().int().min(1).max(1000).optional().describe('Maximum functions to include in summary (default: 120)'),
      decompile_function: z.string().optional().describe('Optional function name or entry address to decompile to C'),
      project_name: z.string().optional().describe('Ghidra project name (default: rev_quick)'),
      overwrite: z.boolean().optional().describe('Overwrite existing program in project (default: true)'),
      wait_ms: z.number().int().min(1000).max(28000).optional().describe('Max wait before auto-backgrounding (default: 20000, max: 28000)'),
      timeout_ms: z.number().int().min(10000).max(600000).optional().describe('Internal timeout in ms (default: 300000)'),
    },
    READ_ONLY,
    async ({ binary_path, max_functions = 120, decompile_function = '', project_name = 'rev_quick', overwrite = true, wait_ms = 8000, timeout_ms = 300000 }) => {
      const absPath = resolveUserPath(binary_path);
      const jobRes = await reToolsManager.runManagedReJob(
        'ghidra_quick_analyze',
        absPath,
        () =>
          reToolsManager.ghidraQuickAnalyze({
            binaryPath: absPath,
            maxFunctions: max_functions,
            decompileFunction: decompile_function,
            projectName: project_name,
            overwrite,
            timeoutMs: timeout_ms,
          }),
        { waitMs: wait_ms }
      );
      return asJson(jobRes.completed ? jobRes.result : jobRes);
    }
  );

  registerTool(
    server,
    'ghidra_launch_gui',
    'Launch Ghidra GUI (ghidraRun.bat) with JAVA_HOME automatically configured.',
    {},
    DESTRUCTIVE,
    async () => asJson(reToolsManager.launchGhidraGui())
  );
}

module.exports = {
  registerReTools,
  RE_MCP_INSTRUCTIONS,
};
