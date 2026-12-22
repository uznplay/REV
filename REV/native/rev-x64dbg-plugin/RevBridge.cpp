#define _WINSOCK_DEPRECATED_NO_WARNINGS
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <atomic>

#include "_plugins.h"
#include "bridgemain.h"
#include "_scriptapi_module.h"
#include "jansson/jansson.h"

#pragma comment(lib, "ws2_32.lib")

#ifdef _WIN64
#define REV_ARCH "x64"
#else
#define REV_ARCH "x32"
#endif

static int g_pluginHandle = 0;
static std::atomic<bool> g_running{false};
static SOCKET g_listenSock = INVALID_SOCKET;
static HANDLE g_serverThread = nullptr;
static int g_port = 20001;

static std::string hexFmt(duint val) {
    char buf[32];
#ifdef _WIN64
    std::snprintf(buf, sizeof(buf), "0x%llX", static_cast<unsigned long long>(val));
#else
    std::snprintf(buf, sizeof(buf), "0x%08X", static_cast<unsigned int>(val));
#endif
    return buf;
}

static bool parseAddr(json_t* val, duint* out) {
    if (!val || !out) return false;
    if (json_is_integer(val)) {
        *out = static_cast<duint>(json_integer_value(val));
        return true;
    }
    if (json_is_string(val)) {
        const char* s = json_string_value(val);
        if (!s || !*s) return false;
        if (DbgIsDebugging() && DbgIsValidExpression(s)) {
            *out = DbgValFromString(s);
            return true;
        }
        char* end = nullptr;
        unsigned long long v = std::strtoull(s, &end, 0);
        if (end && end != s) {
            *out = static_cast<duint>(v);
            return true;
        }
    }
    return false;
}

static std::vector<unsigned char> parseHexBytes(const char* hexStr) {
    std::vector<unsigned char> out;
    if (!hexStr) return out;
    std::string clean;
    for (const char* p = hexStr; *p; ++p) {
        if (std::isxdigit(static_cast<unsigned char>(*p))) clean.push_back(*p);
    }
    for (size_t i = 0; i + 1 < clean.size(); i += 2) {
        char pair[3] = {clean[i], clean[i + 1], 0};
        out.push_back(static_cast<unsigned char>(std::strtoul(pair, nullptr, 16)));
    }
    return out;
}

static json_t* makeError(const char* msg, int code = -32000) {
    json_t* err = json_object();
    json_object_set_new(err, "code", json_integer(code));
    json_object_set_new(err, "message", json_string(msg ? msg : "unknown error"));
    return err;
}

static json_t* handleMethod(const char* method, json_t* params, json_t** errOut) {
    if (!method) {
        *errOut = makeError("missing method", -32600);
        return nullptr;
    }

    if (std::strcmp(method, "ping") == 0) {
        json_t* res = json_object();
        json_object_set_new(res, "ok", json_true());
        json_object_set_new(res, "arch", json_string(REV_ARCH));
        json_object_set_new(res, "plugin", json_string("RevBridge"));
        json_object_set_new(res, "port", json_integer(g_port));
        json_object_set_new(res, "pid", json_integer(static_cast<json_int_t>(GetCurrentProcessId())));
        json_object_set_new(res, "isDebugging", json_boolean(DbgIsDebugging()));
        json_object_set_new(res, "isRunning", json_boolean(DbgIsRunning()));
        return res;
    }

    if (std::strcmp(method, "exec") == 0) {
        json_t* jCmd = params ? json_object_get(params, "command") : nullptr;
        const char* cmd = json_is_string(jCmd) ? json_string_value(jCmd) : nullptr;
        if (!cmd || !*cmd) {
            *errOut = makeError("command is required", -32602);
            return nullptr;
        }
        bool ok = DbgCmdExecDirect(cmd);
        json_t* res = json_object();
        json_object_set_new(res, "ok", json_boolean(ok));
        json_object_set_new(res, "command", json_string(cmd));
        json_object_set_new(res, "isDebugging", json_boolean(DbgIsDebugging()));
        json_object_set_new(res, "isRunning", json_boolean(DbgIsRunning()));
        return res;
    }

    if (std::strcmp(method, "eval") == 0) {
        json_t* jExpr = params ? json_object_get(params, "expression") : nullptr;
        const char* expr = json_is_string(jExpr) ? json_string_value(jExpr) : nullptr;
        if (!expr || !*expr) {
            *errOut = makeError("expression is required", -32602);
            return nullptr;
        }
        bool valid = DbgIsValidExpression(expr);
        duint val = valid ? DbgValFromString(expr) : 0;
        json_t* res = json_object();
        json_object_set_new(res, "ok", json_boolean(valid));
        json_object_set_new(res, "expression", json_string(expr));
        json_object_set_new(res, "hex", json_string(hexFmt(val).c_str()));
        json_object_set_new(res, "value", json_integer(static_cast<json_int_t>(val)));
        return res;
    }

    if (!DbgIsDebugging()) {
        *errOut = makeError("no active debuggee in x64dbg");
        return nullptr;
    }

    if (std::strcmp(method, "regs") == 0) {
        REGDUMP_AVX512 rd{};
        if (!DbgGetRegDumpEx(&rd, sizeof(rd))) {
            *errOut = makeError("DbgGetRegDumpEx failed");
            return nullptr;
        }
        auto& r = rd.regcontext;
        json_t* res = json_object();
#ifdef _WIN64
        json_object_set_new(res, "rax", json_string(hexFmt(r.cax).c_str()));
        json_object_set_new(res, "rbx", json_string(hexFmt(r.cbx).c_str()));
        json_object_set_new(res, "rcx", json_string(hexFmt(r.ccx).c_str()));
        json_object_set_new(res, "rdx", json_string(hexFmt(r.cdx).c_str()));
        json_object_set_new(res, "rsi", json_string(hexFmt(r.csi).c_str()));
        json_object_set_new(res, "rdi", json_string(hexFmt(r.cdi).c_str()));
        json_object_set_new(res, "rbp", json_string(hexFmt(r.cbp).c_str()));
        json_object_set_new(res, "rsp", json_string(hexFmt(r.csp).c_str()));
        json_object_set_new(res, "r8", json_string(hexFmt(r.r8).c_str()));
        json_object_set_new(res, "r9", json_string(hexFmt(r.r9).c_str()));
        json_object_set_new(res, "r10", json_string(hexFmt(r.r10).c_str()));
        json_object_set_new(res, "r11", json_string(hexFmt(r.r11).c_str()));
        json_object_set_new(res, "r12", json_string(hexFmt(r.r12).c_str()));
        json_object_set_new(res, "r13", json_string(hexFmt(r.r13).c_str()));
        json_object_set_new(res, "r14", json_string(hexFmt(r.r14).c_str()));
        json_object_set_new(res, "r15", json_string(hexFmt(r.r15).c_str()));
        json_object_set_new(res, "rip", json_string(hexFmt(r.cip).c_str()));
        json_object_set_new(res, "rflags", json_string(hexFmt(r.eflags).c_str()));
#else
        json_object_set_new(res, "eax", json_string(hexFmt(r.cax).c_str()));
        json_object_set_new(res, "ebx", json_string(hexFmt(r.cbx).c_str()));
        json_object_set_new(res, "ecx", json_string(hexFmt(r.ccx).c_str()));
        json_object_set_new(res, "edx", json_string(hexFmt(r.cdx).c_str()));
        json_object_set_new(res, "esi", json_string(hexFmt(r.csi).c_str()));
        json_object_set_new(res, "edi", json_string(hexFmt(r.cdi).c_str()));
        json_object_set_new(res, "ebp", json_string(hexFmt(r.cbp).c_str()));
        json_object_set_new(res, "esp", json_string(hexFmt(r.csp).c_str()));
        json_object_set_new(res, "eip", json_string(hexFmt(r.cip).c_str()));
        json_object_set_new(res, "eflags", json_string(hexFmt(r.eflags).c_str()));
#endif
        json_object_set_new(res, "cip", json_string(hexFmt(r.cip).c_str()));
        json_object_set_new(res, "csp", json_string(hexFmt(r.csp).c_str()));
        json_object_set_new(res, "dr0", json_string(hexFmt(r.dr0).c_str()));
        json_object_set_new(res, "dr1", json_string(hexFmt(r.dr1).c_str()));
        json_object_set_new(res, "dr2", json_string(hexFmt(r.dr2).c_str()));
        json_object_set_new(res, "dr3", json_string(hexFmt(r.dr3).c_str()));
        json_object_set_new(res, "dr6", json_string(hexFmt(r.dr6).c_str()));
        json_object_set_new(res, "dr7", json_string(hexFmt(r.dr7).c_str()));
        return res;
    }

    if (std::strcmp(method, "read_mem") == 0) {
        duint addr = 0;
        if (!parseAddr(params ? json_object_get(params, "address") : nullptr, &addr)) {
            *errOut = makeError("valid address is required", -32602);
            return nullptr;
        }
        json_t* jSize = params ? json_object_get(params, "size") : nullptr;
        size_t size = json_is_integer(jSize) ? static_cast<size_t>(json_integer_value(jSize)) : 64;
        if (size == 0 || size > 65536) size = 64;
        std::vector<unsigned char> buf(size, 0);
        if (!DbgMemRead(addr, buf.data(), static_cast<duint>(size))) {
            *errOut = makeError("DbgMemRead failed");
            return nullptr;
        }
        std::string hex;
        std::string ascii;
        hex.reserve(size * 3);
        ascii.reserve(size);
        for (size_t i = 0; i < size; ++i) {
            char b[4];
            std::snprintf(b, sizeof(b), i ? " %02X" : "%02X", buf[i]);
            hex += b;
            ascii.push_back((buf[i] >= 0x20 && buf[i] <= 0x7E) ? static_cast<char>(buf[i]) : '.');
        }
        json_t* res = json_object();
        json_object_set_new(res, "address", json_string(hexFmt(addr).c_str()));
        json_object_set_new(res, "size", json_integer(static_cast<json_int_t>(size)));
        json_object_set_new(res, "hex", json_string(hex.c_str()));
        json_object_set_new(res, "ascii", json_string(ascii.c_str()));
        return res;
    }

    if (std::strcmp(method, "write_mem") == 0) {
        duint addr = 0;
        if (!parseAddr(params ? json_object_get(params, "address") : nullptr, &addr)) {
            *errOut = makeError("valid address is required", -32602);
            return nullptr;
        }
        json_t* jHex = params ? json_object_get(params, "hex") : nullptr;
        const char* hexStr = json_is_string(jHex) ? json_string_value(jHex) : nullptr;
        auto bytes = parseHexBytes(hexStr);
        if (bytes.empty()) {
            *errOut = makeError("non-empty hex string is required", -32602);
            return nullptr;
        }
        bool ok = DbgMemWrite(addr, bytes.data(), static_cast<duint>(bytes.size()));
        json_t* res = json_object();
        json_object_set_new(res, "ok", json_boolean(ok));
        json_object_set_new(res, "address", json_string(hexFmt(addr).c_str()));
        json_object_set_new(res, "size", json_integer(static_cast<json_int_t>(bytes.size())));
        return res;
    }

    if (std::strcmp(method, "disasm") == 0) {
        duint addr = 0;
        json_t* jAddr = params ? json_object_get(params, "address") : nullptr;
        if (!jAddr || !parseAddr(jAddr, &addr)) {
            addr = DbgValFromString("cip");
        }
        json_t* jCount = params ? json_object_get(params, "count") : nullptr;
        int count = json_is_integer(jCount) ? static_cast<int>(json_integer_value(jCount)) : 16;
        if (count <= 0 || count > 200) count = 16;
        json_t* arr = json_array();
        duint cur = addr;
        for (int i = 0; i < count; ++i) {
            BASIC_INSTRUCTION_INFO bi{};
            DbgDisasmFastAt(cur, &bi);
            if (bi.size <= 0) break;
            json_t* item = json_object();
            json_object_set_new(item, "address", json_string(hexFmt(cur).c_str()));
            json_object_set_new(item, "size", json_integer(bi.size));
            json_object_set_new(item, "instruction", json_string(bi.instruction));
            json_object_set_new(item, "branch", json_boolean(bi.branch));
            json_object_set_new(item, "call", json_boolean(bi.call));
            json_array_append_new(arr, item);
            cur += static_cast<duint>(bi.size);
        }
        json_t* res = json_object();
        json_object_set_new(res, "address", json_string(hexFmt(addr).c_str()));
        json_object_set_new(res, "instructions", arr);
        return res;
    }

    if (std::strcmp(method, "bp_list") == 0) {
        BPMAP bpmap{};
        DbgGetBpList(bp_none, &bpmap);
        json_t* arr = json_array();
        for (int i = 0; i < bpmap.count; ++i) {
            const auto& bp = bpmap.bp[i];
            const char* kind = bp.type == bp_normal ? "software"
                             : bp.type == bp_hardware ? "hardware"
                             : bp.type == bp_memory ? "memory"
                             : bp.type == bp_dll ? "dll"
                             : bp.type == bp_exception ? "exception" : "other";
            json_t* item = json_object();
            json_object_set_new(item, "type", json_string(kind));
            json_object_set_new(item, "address", json_string(hexFmt(bp.addr).c_str()));
            json_object_set_new(item, "enabled", json_boolean(bp.enabled));
            json_object_set_new(item, "active", json_boolean(bp.active));
            json_object_set_new(item, "singleshoot", json_boolean(bp.singleshoot));
            json_object_set_new(item, "hitCount", json_integer(bp.hitCount));
            json_object_set_new(item, "name", json_string(bp.name));
            json_object_set_new(item, "module", json_string(bp.mod));
            json_array_append_new(arr, item);
        }
        if (bpmap.bp) BridgeFree(bpmap.bp);
        json_t* res = json_object();
        json_object_set_new(res, "count", json_integer(bpmap.count));
        json_object_set_new(res, "breakpoints", arr);
        return res;
    }

    if (std::strcmp(method, "threads") == 0) {
        THREADLIST tl{};
        DbgGetThreadList(&tl);
        json_t* arr = json_array();
        for (int i = 0; i < tl.count; ++i) {
            const auto& t = tl.list[i];
            json_t* item = json_object();
            json_object_set_new(item, "number", json_integer(t.BasicInfo.ThreadNumber));
            json_object_set_new(item, "tid", json_integer(t.BasicInfo.ThreadId));
            json_object_set_new(item, "cip", json_string(hexFmt(t.ThreadCip).c_str()));
            json_object_set_new(item, "startAddress", json_string(hexFmt(t.BasicInfo.ThreadStartAddress).c_str()));
            json_object_set_new(item, "name", json_string(t.BasicInfo.threadName));
            json_array_append_new(arr, item);
        }
        if (tl.list) BridgeFree(tl.list);
        json_t* res = json_object();
        json_object_set_new(res, "currentThread", json_integer(tl.CurrentThread));
        json_object_set_new(res, "threads", arr);
        return res;
    }

    if (std::strcmp(method, "modules") == 0) {
        BridgeList<Script::Module::ModuleInfo> mods;
        json_t* arr = json_array();
        if (Script::Module::GetList(&mods)) {
            for (int i = 0; i < mods.Count(); ++i) {
                const auto& m = mods[i];
                json_t* item = json_object();
                json_object_set_new(item, "name", json_string(m.name));
                json_object_set_new(item, "base", json_string(hexFmt(m.base).c_str()));
                json_object_set_new(item, "size", json_string(hexFmt(m.size).c_str()));
                json_object_set_new(item, "entry", json_string(hexFmt(m.entry).c_str()));
                json_object_set_new(item, "path", json_string(m.path));
                json_array_append_new(arr, item);
            }
        }
        json_t* res = json_object();
        json_object_set_new(res, "count", json_integer(static_cast<json_int_t>(json_array_size(arr))));
        json_object_set_new(res, "modules", arr);
        return res;
    }

    *errOut = makeError("method not found", -32601);
    return nullptr;
}

static void handleClient(SOCKET client) {
    std::string buf;
    char chunk[4096];
    while (g_running.load()) {
        int n = recv(client, chunk, sizeof(chunk), 0);
        if (n <= 0) break;
        buf.append(chunk, n);
        size_t pos;
        while ((pos = buf.find('\n')) != std::string::npos) {
            std::string line = buf.substr(0, pos);
            buf.erase(0, pos + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (line.empty()) continue;

            json_error_t jerr{};
            json_t* req = json_loads(line.c_str(), 0, &jerr);
            if (!req || !json_is_object(req)) {
                if (req) json_decref(req);
                const char* parseErr = "{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error\"}}\n";
                send(client, parseErr, static_cast<int>(std::strlen(parseErr)), 0);
                continue;
            }

            json_t* id = json_object_get(req, "id");
            json_t* jMethod = json_object_get(req, "method");
            json_t* params = json_object_get(req, "params");
            const char* method = json_is_string(jMethod) ? json_string_value(jMethod) : nullptr;

            json_t* errObj = nullptr;
            json_t* resultObj = handleMethod(method, params, &errObj);

            json_t* resp = json_object();
            json_object_set_new(resp, "jsonrpc", json_string("2.0"));
            json_object_set(resp, "id", id ? id : json_null());
            if (errObj) json_object_set_new(resp, "error", errObj);
            else json_object_set_new(resp, "result", resultObj ? resultObj : json_null());

            char* outStr = json_dumps(resp, JSON_COMPACT);
            if (outStr) {
                std::string msg(outStr);
                msg.push_back('\n');
                send(client, msg.c_str(), static_cast<int>(msg.size()), 0);
                std::free(outStr);
            }
            json_decref(resp);
            json_decref(req);
        }
    }
    closesocket(client);
}

static DWORD WINAPI serverThreadProc(LPVOID) {
    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return 1;

    g_listenSock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (g_listenSock == INVALID_SOCKET) {
        WSACleanup();
        return 1;
    }

    int reuse = 1;
    setsockopt(g_listenSock, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&reuse), sizeof(reuse));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = inet_addr("127.0.0.1");
    addr.sin_port = htons(static_cast<u_short>(g_port));

    if (bind(g_listenSock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == SOCKET_ERROR ||
        listen(g_listenSock, SOMAXCONN) == SOCKET_ERROR) {
        _plugin_logprintf("[RevBridge] failed to listen on 127.0.0.1:%d (err=%d)\n", g_port, WSAGetLastError());
        closesocket(g_listenSock);
        g_listenSock = INVALID_SOCKET;
        WSACleanup();
        return 1;
    }

    _plugin_logprintf("[RevBridge] JSON-RPC MCP bridge listening on 127.0.0.1:%d (%s)\n", g_port, REV_ARCH);

    while (g_running.load()) {
        SOCKET client = accept(g_listenSock, nullptr, nullptr);
        if (client == INVALID_SOCKET) break;
        handleClient(client);
    }

    if (g_listenSock != INVALID_SOCKET) {
        closesocket(g_listenSock);
        g_listenSock = INVALID_SOCKET;
    }
    WSACleanup();
    return 0;
}

extern "C" __declspec(dllexport) bool pluginit(PLUG_INITSTRUCT* initStruct) {
    initStruct->pluginVersion = 1;
    initStruct->sdkVersion = PLUG_SDKVERSION;
    std::snprintf(initStruct->pluginName, sizeof(initStruct->pluginName), "RevBridge");
    g_pluginHandle = initStruct->pluginHandle;

    char envBuf[32] = {};
    if (GetEnvironmentVariableA("REV_X64DBG_PORT", envBuf, sizeof(envBuf)) > 0) {
        int p = std::atoi(envBuf);
        if (p > 0 && p < 65536) g_port = p;
    }
    return true;
}

extern "C" __declspec(dllexport) bool plugstop() {
    g_running.store(false);
    if (g_listenSock != INVALID_SOCKET) {
        closesocket(g_listenSock);
        g_listenSock = INVALID_SOCKET;
    }
    if (g_serverThread) {
        WaitForSingleObject(g_serverThread, 2000);
        CloseHandle(g_serverThread);
        g_serverThread = nullptr;
    }
    return true;
}

extern "C" __declspec(dllexport) void plugsetup(PLUG_SETUPSTRUCT* setupStruct) {
    (void)setupStruct;
    if (!g_running.exchange(true)) {
        g_serverThread = CreateThread(nullptr, 0, serverThreadProc, nullptr, 0, nullptr);
    }
}
