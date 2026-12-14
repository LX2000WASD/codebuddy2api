import { StrictMode } from "react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import {
  AxiosError,
  AxiosHeaders,
  type AxiosAdapter,
  type InternalAxiosRequestConfig,
} from "axios";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  api,
  credentialResponse,
  establishSession,
  errorMessage,
  invalidateSnapshots,
  metric,
  modelResponse,
  object,
  rememberSnapshot,
  sharedSnapshot,
  useResource,
  useSession,
} from "./api";
const adapter = api.defaults.adapter;
afterEach(() => {
  vi.restoreAllMocks();
  api.defaults.adapter = adapter;
  useSession.setState({ status: "checking", csrf: null, error: null });
});
/**
 * Registers an abort listener on a request config signal.
 *
 * axios types `signal` as `AbortSignal | GenericAbortSignal`, where the generic
 * variant only guarantees `aborted` — so `addEventListener` is "possibly undefined"
 * and the optional-call form trips the type checker. Real adapters always pass an
 * AbortSignal; the guard keeps the tests honest without a cast at each call site.
 */
function onAbort(config: InternalAxiosRequestConfig, listener: () => void) {
  const signal = config.signal;
  if (signal && typeof signal.addEventListener === "function")
    signal.addEventListener("abort", listener);
}

function response(data: unknown, config: InternalAxiosRequestConfig) {
  return { data, status: 200, statusText: "OK", headers: new AxiosHeaders(), config };
}
/**
 * An adapter that behaves like the real one where it matters: it honours the abort
 * signal. `mockResolvedValue` does not, which is exactly why the StrictMode
 * double-fetch bug shipped green unit tests and a red e2e run.
 */
function abortableAdapter(reply: (config: InternalAxiosRequestConfig) => unknown, delayMs = 20) {
  const seen: string[] = [];
  const adapter = ((config) => {
    seen.push(String(config.url));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(response(reply(config), config)), delayMs);
      onAbort(config, () => {
        clearTimeout(timer);
        reject(new AxiosError("canceled", "ERR_CANCELED", config));
      });
    });
  }) satisfies AxiosAdapter;
  return { adapter, seen };
}

// Bypass axios's own abort check: a response already handed to the app can
// complete even after its transport was cancelled.
function deferredReads() {
  const reads: { signal?: { aborted: boolean }; reply: (ok: boolean) => void }[] = [];
  vi.spyOn(api, "get").mockImplementation(
    (_url, config) =>
      new Promise((resolve) => {
        reads.push({ signal: config?.signal, reply: (ok) => resolve({ data: { ok } }) });
      }),
  );
  return reads;
}

const asOk = (value: unknown) => value as { ok: boolean };

describe("shared snapshot requests", () => {
  function Probe({ path }: { path: string }) {
    const resource = useResource(path, asOk, { cache: true });
    return <span>{resource.error ?? String(resource.data?.ok ?? "none")}</span>;
  }

  it("rejects late reads started before and during a write, even if they ignore abort", async () => {
    const reads = deferredReads();
    let finishWrite!: () => void;
    api.defaults.adapter = (config) =>
      new Promise((resolve) => {
        finishWrite = () => resolve(response({}, config));
      });
    const before = renderHook(() => useResource("/models", asOk));
    const write = api.patch("/models/example", { enabled: true });
    await waitFor(() => expect(finishWrite).toBeTypeOf("function"));
    const during = renderHook(() => useResource("/models?site=cn", asOk));
    await act(async () => {
      finishWrite();
      await write;
      before.result.current.reload();
      during.result.current.reload();
    });
    expect(reads).toHaveLength(4);
    await act(async () => {
      reads[2].reply(true);
      reads[3].reply(true);
    });
    await act(async () => {
      reads[1].reply(false);
      reads[0].reply(false);
    });
    expect(before.result.current.data).toEqual({ ok: true });
    expect(during.result.current.data).toEqual({ ok: true });
    expect(sharedSnapshot("/models")?.data).toEqual({ ok: true });
    expect(sharedSnapshot("/models?site=cn")?.data).toEqual({ ok: true });
  });

  it("recovers a shared first load interrupted by an unrelated write exactly once", async () => {
    let reads = 0;
    api.defaults.adapter = (config) => {
      if (config.method === "patch") return Promise.resolve(response({}, config));
      reads += 1;
      if (reads > 1) return Promise.resolve(response({ ok: true }, config));
      return new Promise((_resolve, reject) => {
        onAbort(config, () => reject(new AxiosError("canceled", "ERR_CANCELED", config)));
      });
    };
    const first = renderHook(() => useResource("/credentials", asOk));
    const second = renderHook(() => useResource("/credentials", asOk));
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {
      await api.patch("/settings", { revision: 1 });
    });
    await waitFor(() => expect(first.result.current.data).toEqual({ ok: true }));
    expect(second.result.current).toMatchObject({
      data: { ok: true },
      loading: false,
      error: null,
    });
    expect(reads).toBe(2);
  });

  it("skips recovery for unmounted readers and readers still showing data", async () => {
    api.defaults.adapter = (config) => Promise.resolve(response({}, config));
    const reads = deferredReads();
    rememberSnapshot("/credentials", { ok: true });
    const cached = renderHook(() => useResource("/credentials", asOk));
    act(() => cached.result.current.reload());
    const abandoned = renderHook(() => useResource("/keys", asOk));
    await api.patch("/settings", { revision: 1 });
    abandoned.unmount();
    await act(async () => {
      reads[0].reply(false);
      reads[1].reply(false);
    });
    expect(cached.result.current).toMatchObject({
      data: { ok: true },
      refreshing: false,
      error: null,
    });
    expect(reads).toHaveLength(2);
    expect(sharedSnapshot("/credentials")).toBeNull();
  });

  it("reuses another reader's replacement and never revives a cancelled session", async () => {
    api.defaults.adapter = (config) => Promise.resolve(response({}, config));
    useSession.setState({ status: "authenticated", csrf: "first" });
    const reads = deferredReads();
    const old = renderHook(() => useResource("/credentials", asOk));
    const pending = renderHook(() => useResource("/keys", asOk));
    await api.patch("/settings", { revision: 1 });
    renderHook(() => useResource("/credentials", asOk));
    await act(async () => reads[2].reply(true));
    await act(async () => reads[0].reply(false));
    expect(old.result.current.data).toEqual({ ok: true });
    useSession.setState({ status: "anonymous", csrf: null });
    useSession.setState({ status: "authenticated", csrf: "second" });
    await act(async () => reads[1].reply(false));
    expect(pending.result.current.data).toBeNull();
    expect(sharedSnapshot("/keys")).toBeNull();
    expect(reads).toHaveLength(3);
  });

  it("cannot release another reader's replacement request when an old view unmounts", async () => {
    const reads = deferredReads();
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const old = renderHook(() => useResource("/models", asOk));
    await act(async () => reads[0].reply(false));
    const next = renderHook(() => useResource("/models", asOk, { ttlMs: 0 }));
    old.unmount();
    // Cross the last-release grace period before delivering the replacement.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads[1].signal?.aborted).toBe(false);
    await act(async () => reads[1].reply(true));
    expect(next.result.current.data).toEqual({ ok: true });
  });

  it("retires only the invalidated prefix and drops late data across a session change", async () => {
    useSession.setState({ status: "authenticated", csrf: "first" });
    const reads = deferredReads();
    const models = renderHook(() => useResource("/models?site=cn", asOk));
    const other = renderHook(() => useResource("/credentials", asOk));
    invalidateSnapshots("/models");
    expect(reads[0].signal?.aborted).toBe(true);
    expect(reads[1].signal?.aborted).toBe(false);
    await act(async () => {
      reads[0].reply(true);
      reads[1].reply(true);
    });
    expect(models.result.current).toMatchObject({ data: null, refreshing: false, error: null });
    expect(sharedSnapshot("/models?site=cn")).toBeNull();
    expect(other.result.current.data).toEqual({ ok: true });
    act(() => models.result.current.reload());
    useSession.setState({ status: "anonymous", csrf: null });
    useSession.setState({ status: "authenticated", csrf: "second" });
    await act(async () => reads[2].reply(true));
    expect(models.result.current.data).toBeNull();
    expect(sharedSnapshot("/models?site=cn")).toBeNull();
    expect(sharedSnapshot("/credentials")).toBeNull();
  });

  it("normalizes each fresh seed once and only forces the requested reload", async () => {
    const reads = deferredReads();
    const normalize = vi.fn(asOk);
    rememberSnapshot("/first", { ok: true });
    rememberSnapshot("/second", { ok: false });
    const { result, rerender } = renderHook(
      (path) => useResource(path, normalize, { cache: true }),
      { initialProps: "/first" },
    );
    rerender("/first");
    expect(result.current).toMatchObject({ data: { ok: true }, refreshing: false });
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(reads).toHaveLength(0);
    act(() => result.current.reload());
    expect(result.current).toMatchObject({ data: { ok: true }, refreshing: true, loading: false });
    expect(normalize).toHaveBeenCalledTimes(1);
    await act(async () => reads[0].reply(true));
    rerender("/second");
    expect(result.current).toMatchObject({ data: { ok: false }, refreshing: false });
    expect(normalize).toHaveBeenCalledTimes(3);
    expect(reads).toHaveLength(1);
  });

  it("shares one live read but keeps inline projections independent of the fetch", async () => {
    const reads = deferredReads();
    const first = renderHook(() => useResource("/shared", asOk));
    const second = renderHook(
      (invert) => useResource("/shared", (raw) => asOk(raw).ok !== invert),
      { initialProps: false },
    );
    first.unmount();
    await act(async () => reads[0].reply(true));
    expect(second.result.current.data).toBe(true);
    second.rerender(true);
    expect(second.result.current.data).toBe(false);
    expect(reads).toHaveLength(1);
  });

  it("reports invalid cached payloads through the resource error and allows retry", async () => {
    const reads = deferredReads();
    rememberSnapshot("/malformed", []);
    const { result } = renderHook(() => useResource("/malformed", object, { cache: true }));
    expect(result.current.error).toContain("格式");
    act(() => result.current.reload());
    await act(async () => reads[0].reply(true));
    expect(result.current).toMatchObject({ data: { ok: true }, error: null });
  });

  it("survives the StrictMode mount/cleanup/mount pass with one request", async () => {
    // StrictMode mounts the effect, immediately cleans it up, then mounts it again.
    // The cleanup used to abort the request the second pass had just joined, so the
    // page rendered "cannot reach the admin API" even though the data was in flight.
    const { adapter: mock, seen } = abortableAdapter(() => ({ ok: true }), 25);
    api.defaults.adapter = mock;
    render(
      <StrictMode>
        <Probe path="/strict-probe" />
      </StrictMode>,
    );
    expect(await screen.findByText("true")).toBeTruthy();
    // De-duplication: the second pass re-joined the first request instead of firing
    // its own, and nothing was left in an error state.
    expect(seen).toEqual(["/strict-probe"]);
  });

  it("does not merge requests that differ only in params", async () => {
    const { adapter: mock, seen } = abortableAdapter((config) => ({ ok: config.url === "/p?a=1" }));
    api.defaults.adapter = mock;
    render(
      <>
        <Probe path="/p?a=1" />
        <Probe path="/p?a=2" />
      </>,
    );
    await waitFor(() => expect(seen.length).toBe(2));
    expect(seen.sort()).toEqual(["/p?a=1", "/p?a=2"]);
  });

  it("aborts an abandoned request once its last caller unmounts", async () => {
    // The other half of the contract: "not cancelled by one caller" must not become
    // "never cancelled". The last release aborts, so a page the user navigated away
    // from does not hold a connection open.
    let aborted = false;
    const seen: string[] = [];
    api.defaults.adapter = ((config) => {
      seen.push(String(config.url));
      return new Promise((_resolve, reject) => {
        onAbort(config, () => {
          aborted = true;
          reject(new AxiosError("canceled", "ERR_CANCELED", config));
        });
      });
    }) satisfies AxiosAdapter;
    const view = render(<Probe path="/abandoned" />);
    await waitFor(() => expect(seen).toEqual(["/abandoned"]));
    expect(aborted).toBe(false);
    view.unmount();
    // The grace period is a macrotask, so the abort lands on the next tick.
    await waitFor(() => expect(aborted).toBe(true));
  });

  it("keeps the request alive across a StrictMode remount instead of aborting it", async () => {
    // Regression guard for the bug this layer shipped with: the cleanup of the first
    // StrictMode pass aborted the request the second pass had just joined.
    let aborted = false;
    const { adapter: mock, seen } = abortableAdapter(() => ({ ok: true }), 30);
    api.defaults.adapter = ((config) => {
      onAbort(config, () => {
        aborted = true;
      });
      return mock(config);
    }) satisfies AxiosAdapter;
    render(
      <StrictMode>
        <Probe path="/strict-alive" />
      </StrictMode>,
    );
    expect(await screen.findByText("true")).toBeTruthy();
    expect(seen).toEqual(["/strict-alive"]);
    expect(aborted).toBe(false);
  });
});

describe("API and session state", () => {
  it("keeps unknown distinct from explicit zero", () => {
    expect(metric(undefined)).toBe("—");
    expect(metric(null)).toBe("—");
    expect(metric(0)).toBe("0");
  });
  it("rejects malformed DTO instead of fabricating empty success", () => {
    expect(() => modelResponse({ models: [] })).toThrow("revision");
    expect(() => credentialResponse({})).toThrow();
    expect(() => credentialResponse({ credentials: [{ name: "x.info" }] })).toThrow("account_key");
  });
  it("uses account_key and never uses an absolute filename for deletion", () => {
    const rows = credentialResponse({
      credentials: [{ account_key: "account-1", name: "/private/x.info" }],
    });
    expect(rows[0]).toMatchObject({ id: "account-1", name: null });
  });
  it("reads CSRF from session and includes credentials / CSRF in OAuth poll", async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    api.defaults.adapter = ((config) => {
      seen.push(config);
      return Promise.resolve(
        response(
          config.url === "/session"
            ? { authenticated: true, csrf_token: "mock-csrf" }
            : { done: false },
          config,
        ),
      );
    }) satisfies AxiosAdapter;
    await establishSession({ username: "admin", password: "isolated-test-key", remember: false });
    await api.get("/oauth/poll", { params: { login_id: "mock-login" } });
    expect(seen[0].withCredentials).toBe(true);
    expect(seen[1].headers.get("X-CSRF-Token")).toBe("mock-csrf");
    expect(useSession.getState().csrf).toBe("mock-csrf");
    expect(JSON.stringify(useSession.getState())).not.toContain("isolated-test-key");
    expect(localStorage.length).toBe(0);
  });
  it("reports session schema errors without authenticating", async () => {
    api.defaults.adapter = (config) => Promise.resolve(response({ authenticated: true }, config));
    await establishSession();
    expect(useSession.getState().status).toBe("error");
    expect(useSession.getState().csrf).toBeNull();
  });
  it("turns a 401 into anonymous and drops csrf", async () => {
    useSession.setState({ status: "authenticated", csrf: "old" });
    api.defaults.adapter = (config) =>
      Promise.reject(
        new AxiosError("unauthorized", "ERR_BAD_REQUEST", config, undefined, {
          ...response({}, config),
          status: 401,
        }),
      );
    await establishSession();
    expect(useSession.getState().status).toBe("anonymous");
    expect(useSession.getState().csrf).toBeNull();
  });
  it("exposes failed resource requests and allows retry", async () => {
    let failure = true;
    api.defaults.adapter = (config) =>
      failure
        ? Promise.reject(new Error("mock unavailable"))
        : Promise.resolve(response({ count: 0 }, config));
    const { result } = renderHook(() => useResource("/dashboard", object));
    await waitFor(() => expect(result.current.error).toBe("mock unavailable"));
    expect(result.current.data).toBeNull();
    failure = false;
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.data).toEqual({ count: 0 }));
    expect(result.current.error).toBeNull();
  });
  it("identifies revision conflicts", () => {
    const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
    expect(
      errorMessage(
        new AxiosError("conflict", "ERR_BAD_REQUEST", config, undefined, {
          ...response({}, config),
          status: 409,
        }),
      ),
    ).toContain("保存冲突");
  });
});
