// Explorer thumbnail handler. Explorer loads this DLL, hands it a file path and asks for a bitmap.
// The DLL decodes nothing itself: it runs OmniView.exe in Node mode (no window) on src/thumbnail.js and
// turns the pixels it prints into a bitmap. A damaged file can only crash that process, never Explorer.
//
// Registered by build/installer.nsh, compiled by native/build.js.
#ifndef UNICODE
#define UNICODE
#endif
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <shlobj.h>
#include <thumbcache.h>
#include <new>

// {6F1B2C0E-3D5A-4B7E-9C41-8E2A7D90B5F3}, also in build/installer.nsh
static const CLSID CLSID_OmniViewThumbnail =
    {0x6f1b2c0e, 0x3d5a, 0x4b7e, {0x9c, 0x41, 0x8e, 0x2a, 0x7d, 0x90, 0xb5, 0xf3}};
// Declared here because not every MinGW version ships them in its import libraries
static const IID IID_ThumbnailProvider =
    {0xe357fccd, 0xa995, 0x4576, {0xb0, 0x1f, 0x23, 0x46, 0x30, 0x15, 0x4e, 0x96}};
static const IID IID_InitializeWithFile =
    {0xb7d14566, 0x0509, 0x4cce, {0xa7, 0x1f, 0x0a, 0x55, 0x42, 0x33, 0xbd, 0x9b}};

static const DWORD TIMEOUT_MS = 20000;
static const UINT MAX_SIDE = 2560; // same as MAX_SIZE in thumbnail.js
static const int PATH_CHARS = 32768;
static const LONG MAX_RUNNING = 3; // generators at the same time, so a big folder does not slow the PC down

static HINSTANCE g_module;
static HANDLE g_slots; // semaphore for MAX_RUNNING
static LONG g_references; // living objects and locks: Explorer may unload the DLL when it drops to 0

// ---------- small owners, so every early return cleans up ----------

struct Handle {
    HANDLE h = nullptr;
    ~Handle() { reset(); }
    void reset() {
        if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h);
        h = nullptr;
    }
};

struct Text {
    wchar_t *p;
    explicit Text(size_t chars) : p(new (std::nothrow) wchar_t[chars]) {}
    ~Text() { delete[] p; }
};

// ---------- running the generator ----------

// <install dir>\resources\shell\this.dll -> <install dir>
static bool installDir(wchar_t *out) {
    DWORD n = GetModuleFileNameW(g_module, out, PATH_CHARS);
    if (!n || n >= (DWORD)PATH_CHARS) return false;
    for (int level = 0; level < 3; level++) {
        wchar_t *slash = wcsrchr(out, L'\\');
        if (!slash) return false;
        *slash = 0;
    }
    return true;
}

// A copy of this process's environment plus the variable that makes OmniView.exe behave as plain Node.
// Changing Explorer's own environment would leak into every program started from it.
static wchar_t *childEnvironment() {
    static const wchar_t EXTRA[] = L"ELECTRON_RUN_AS_NODE=1";
    const size_t extra = ARRAYSIZE(EXTRA);
    wchar_t *own = GetEnvironmentStringsW();
    if (!own) return nullptr;
    size_t length = 0;
    while (own[length]) length += wcslen(own + length) + 1;
    wchar_t *block = new (std::nothrow) wchar_t[length + extra + 1];
    if (block) {
        memcpy(block, EXTRA, extra * sizeof(wchar_t));
        memcpy(block + extra, own, length * sizeof(wchar_t));
        block[extra + length] = 0;
    }
    FreeEnvironmentStringsW(own);
    return block;
}

// Starts the generator inside a job, so that closing the job also stops the ffmpeg it may have started.
static bool startGenerator(const wchar_t *file, UINT size, HANDLE job, HANDLE output, Handle &process) {
    Text dir(PATH_CHARS), exe(PATH_CHARS + 32), command(PATH_CHARS * 3);
    if (!dir.p || !exe.p || !command.p || !installDir(dir.p)) return false;
    // A file name cannot contain quotes, so quoting the paths is enough
    lstrcpyW(exe.p, dir.p);
    lstrcatW(exe.p, L"\\OmniView.exe");
    lstrcpyW(command.p, L"\"");
    lstrcatW(command.p, exe.p);
    lstrcatW(command.p, L"\" \"");
    lstrcatW(command.p, dir.p);
    lstrcatW(command.p, L"\\resources\\app.asar\\src\\thumbnail.js\" \"");
    lstrcatW(command.p, file);
    lstrcatW(command.p, L"\" ");
    wsprintfW(command.p + wcslen(command.p), L"%u", size);

    SECURITY_ATTRIBUTES inherit = {sizeof(inherit), nullptr, TRUE};
    Handle nul;
    nul.h = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit,
                        OPEN_EXISTING, 0, nullptr);
    if (nul.h == INVALID_HANDLE_VALUE) return false;

    // Only these two handles are inherited, not everything Explorer happens to have open
    HANDLE inherited[] = {nul.h, output};
    alignas(16) BYTE attributes[256];
    SIZE_T attributesSize = sizeof(attributes);
    STARTUPINFOEXW si = {};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = nul.h;
    si.StartupInfo.hStdOutput = output;
    si.StartupInfo.hStdError = nul.h;
    si.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)attributes;
    if (!InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, &attributesSize)) return false;

    bool started = false;
    wchar_t *environment = childEnvironment();
    PROCESS_INFORMATION pi = {};
    if (environment &&
        UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
                                  sizeof(inherited), nullptr, nullptr) &&
        CreateProcessW(exe.p, command.p, nullptr, nullptr, TRUE,
                       CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT |
                           EXTENDED_STARTUPINFO_PRESENT | BELOW_NORMAL_PRIORITY_CLASS,
                       environment, dir.p, &si.StartupInfo, &pi)) {
        process.h = pi.hProcess;
        started = AssignProcessToJobObject(job, pi.hProcess) && ResumeThread(pi.hThread) != (DWORD)-1;
        if (!started) TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread);
    }
    delete[] environment;
    DeleteProcThreadAttributeList(si.lpAttributeList);
    return started;
}

// Reads exactly `bytes`, giving up when the generator exits or the time is over
static bool readAll(HANDLE pipe, void *target, DWORD bytes, ULONGLONG deadline) {
    BYTE *p = (BYTE *)target;
    while (bytes) {
        DWORD available = 0;
        if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) return false;
        if (!available) {
            if (GetTickCount64() > deadline) return false;
            Sleep(5);
            continue;
        }
        DWORD got = 0;
        if (!ReadFile(pipe, p, available < bytes ? available : bytes, &got, nullptr) || !got) return false;
        p += got;
        bytes -= got;
    }
    return true;
}

static HRESULT generate(const wchar_t *file, UINT size, HBITMAP *bitmap) {
    // Files that only exist in the cloud would be downloaded just by opening their folder
    DWORD attributes = GetFileAttributesW(file);
    if (attributes == INVALID_FILE_ATTRIBUTES) return HRESULT_FROM_WIN32(GetLastError());
    if (attributes & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)) return E_FAIL;

    // Closed last, on every path: that is what kills a generator that is still running
    Handle job;
    job.h = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job.h || !SetInformationJobObject(job.h, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        return E_FAIL;

    Handle readEnd, writeEnd, process;
    SECURITY_ATTRIBUTES inherit = {sizeof(inherit), nullptr, TRUE};
    if (!CreatePipe(&readEnd.h, &writeEnd.h, &inherit, 1 << 20)) return E_FAIL;
    SetHandleInformation(readEnd.h, HANDLE_FLAG_INHERIT, 0);
    if (!startGenerator(file, size, job.h, writeEnd.h, process)) return E_FAIL;
    writeEnd.reset(); // now the pipe breaks as soon as the generator exits

    const ULONGLONG deadline = GetTickCount64() + TIMEOUT_MS;
    struct { char magic[4]; UINT32 width, height; } header;
    if (!readAll(readEnd.h, &header, sizeof(header), deadline)) return E_FAIL;
    if (memcmp(header.magic, "OVT1", 4) || !header.width || !header.height ||
        header.width > MAX_SIDE || header.height > MAX_SIDE) return E_FAIL;

    BITMAPINFO info = {};
    info.bmiHeader.biSize = sizeof(info.bmiHeader);
    info.bmiHeader.biWidth = (LONG)header.width;
    info.bmiHeader.biHeight = -(LONG)header.height; // negative: the first row is the top one
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    void *pixels = nullptr;
    HBITMAP result = CreateDIBSection(nullptr, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (!result) return E_OUTOFMEMORY;
    if (!readAll(readEnd.h, pixels, header.width * header.height * 4, deadline)) {
        DeleteObject(result);
        return E_FAIL;
    }
    *bitmap = result;
    return S_OK;
}

static HRESULT makeThumbnail(const wchar_t *file, UINT size, HBITMAP *bitmap) {
    if (WaitForSingleObject(g_slots, TIMEOUT_MS) != WAIT_OBJECT_0) return E_FAIL;
    HRESULT hr = generate(file, size, bitmap);
    ReleaseSemaphore(g_slots, 1, nullptr);
    return hr;
}

// ---------- COM ----------

class ThumbnailProvider final : public IInitializeWithFile, public IThumbnailProvider {
public:
    ThumbnailProvider() { InterlockedIncrement(&g_references); }

    STDMETHODIMP QueryInterface(REFIID iid, void **out) override {
        if (!out) return E_POINTER;
        if (iid == IID_IUnknown || iid == IID_InitializeWithFile) *out = static_cast<IInitializeWithFile *>(this);
        else if (iid == IID_ThumbnailProvider) *out = static_cast<IThumbnailProvider *>(this);
        else {
            *out = nullptr;
            return E_NOINTERFACE;
        }
        AddRef();
        return S_OK;
    }
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&references); }
    STDMETHODIMP_(ULONG) Release() override {
        LONG left = InterlockedDecrement(&references);
        if (!left) delete this;
        return left;
    }

    STDMETHODIMP Initialize(LPCWSTR path, DWORD) override {
        if (file) return HRESULT_FROM_WIN32(ERROR_ALREADY_INITIALIZED);
        if (!path) return E_POINTER;
        size_t chars = wcslen(path) + 1;
        if (chars > (size_t)PATH_CHARS) return E_INVALIDARG;
        file = new (std::nothrow) wchar_t[chars];
        if (!file) return E_OUTOFMEMORY;
        memcpy(file, path, chars * sizeof(wchar_t));
        return S_OK;
    }

    STDMETHODIMP GetThumbnail(UINT size, HBITMAP *bitmap, WTS_ALPHATYPE *alpha) override {
        if (!bitmap || !alpha) return E_POINTER;
        *bitmap = nullptr;
        *alpha = WTSAT_ARGB;
        if (!file) return E_UNEXPECTED;
        return makeThumbnail(file, size, bitmap);
    }

private:
    ~ThumbnailProvider() {
        delete[] file;
        InterlockedDecrement(&g_references);
    }
    LONG references = 1;
    wchar_t *file = nullptr;
};

class Factory : public IClassFactory {
public:
    STDMETHODIMP QueryInterface(REFIID iid, void **out) override {
        if (!out) return E_POINTER;
        if (iid != IID_IUnknown && iid != IID_IClassFactory) {
            *out = nullptr;
            return E_NOINTERFACE;
        }
        *out = static_cast<IClassFactory *>(this);
        AddRef();
        return S_OK;
    }
    // The only instance is static; it counts towards the DLL instead of itself
    STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&g_references); }
    STDMETHODIMP_(ULONG) Release() override { return InterlockedDecrement(&g_references); }

    STDMETHODIMP CreateInstance(IUnknown *outer, REFIID iid, void **out) override {
        if (!out) return E_POINTER;
        *out = nullptr;
        if (outer) return CLASS_E_NOAGGREGATION;
        ThumbnailProvider *provider = new (std::nothrow) ThumbnailProvider();
        if (!provider) return E_OUTOFMEMORY;
        HRESULT hr = provider->QueryInterface(iid, out);
        provider->Release();
        return hr;
    }
    STDMETHODIMP LockServer(BOOL lock) override {
        if (lock) InterlockedIncrement(&g_references);
        else InterlockedDecrement(&g_references);
        return S_OK;
    }
};

static Factory g_factory;

STDAPI DllGetClassObject(REFCLSID clsid, REFIID iid, void **out) {
    if (!out) return E_POINTER;
    *out = nullptr;
    return clsid == CLSID_OmniViewThumbnail ? g_factory.QueryInterface(iid, out) : CLASS_E_CLASSNOTAVAILABLE;
}

STDAPI DllCanUnloadNow() { return g_references ? S_FALSE : S_OK; }

BOOL APIENTRY DllMain(HINSTANCE module, DWORD reason, void *) {
    if (reason == DLL_PROCESS_ATTACH) {
        g_module = module;
        DisableThreadLibraryCalls(module);
        g_slots = CreateSemaphoreW(nullptr, MAX_RUNNING, MAX_RUNNING, nullptr);
        return g_slots != nullptr;
    }
    if (reason == DLL_PROCESS_DETACH && g_slots) CloseHandle(g_slots);
    return TRUE;
}
