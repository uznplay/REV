/*
 * REV build shim: minimal replacement for the MFC-only header "afxres.h".
 *
 * Some upstream reverse-engineering projects (ScyllaHide's x64dbg plugin .rc,
 * for example) include "afxres.h" only because the Visual Studio resource
 * wizard emitted that line.  The projects themselves use no MFC at all, so a
 * full MFC/ATL component is not required -- the handful of resource idioms
 * they actually reference is enough.
 *
 * This header is deliberately NOT a copy of MFC's afxres.h (that would be a
 * derivative work of the MFC headers).  It only pulls the public Windows
 * resource definitions from the Windows SDK and adds the three identifiers the
 * resource compiler complains about:
 *   - IDC_STATIC            static-control sentinel used in DIALOGEX blocks
 *   - _APS_NEXT_*           App Studio "next value" defaults
 *   - AFX_TARG_* / language guards left undefined on purpose, so the
 *     "#if !defined(AFX_RESOURCE_DLL) || defined(AFX_TARG_ENU)" test in the
 *     .rc takes the "not an MFC resource DLL" branch, which is what we want.
 *
 * Injected into the build with INCLUDE / /I -- no upstream source is patched.
 */
#ifndef REV_SHIM_AFXRES_H
#define REV_SHIM_AFXRES_H

#include <winres.h>

#ifndef IDC_STATIC
#define IDC_STATIC (-1)
#endif

#ifndef IDC_STATICRESET
#define IDC_STATICRESET (-3)
#endif

#ifndef ID_WILD
#define ID_WILD 0xFFFF
#endif

#ifndef _APS_NEXT_RESOURCE_VALUE
#define _APS_NEXT_RESOURCE_VALUE 128
#endif

#ifndef _APS_NEXT_COMMAND_VALUE
#define _APS_NEXT_COMMAND_VALUE 40001
#endif

#ifndef _APS_NEXT_CONTROL_VALUE
#define _APS_NEXT_CONTROL_VALUE 1000
#endif

#ifndef _APS_NEXT_SYMED_VALUE
#define _APS_NEXT_SYMED_VALUE 110
#endif

#ifndef _APS_BLOCKING_MODE
#define _APS_BLOCKING_MODE 0
#endif

#ifndef APSTUDIO_HIDDEN_SYMBOLS
#define APSTUDIO_HIDDEN_SYMBOLS
#define APSTUDIO_REV_HIDDEN
#endif

#ifdef APSTUDIO_INVOKED
#define AFS_0C 0x01
#define AFS_0D 0x02
#define AFS_0E 0x04
#define AFS_0F 0x08
#endif

#ifdef APSTUDIO_REV_HIDDEN
#undef APSTUDIO_HIDDEN_SYMBOLS
#undef APSTUDIO_REV_HIDDEN
#endif

#endif /* REV_SHIM_AFXRES_H */
