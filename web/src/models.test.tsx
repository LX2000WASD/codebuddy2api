import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { api, type ModelRule } from "./api";
import { ModelEditor, validateRule } from "./pages/Models";
import { choose } from "./test-utils";

const rule: ModelRule = {
  id: "source",
  public_id: "public",
  upstream_id: "source",
  enabled: true,
  keep_original: false,
  region: "",
  profile: "",
  credential_ids: [],
};
const credentials = [{ id: "one", name: "one.info", profile: "intl-work", enabled: true }];
afterEach(() => vi.restoreAllMocks());
function editor(model = rule, creating = false) {
  const saved = vi.fn(),
    close = vi.fn();
  const view = render(
    <ModelEditor
      model={model}
      models={[rule]}
      credentials={credentials}
      revision={4}
      creating={creating}
      onSaved={saved}
      onClose={close}
    />,
  );
  return { ...view, saved, close };
}
describe("independent model routes", () => {
  it("creates a model with separate public and upstream IDs", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({ data: { revision: 5 } });
    const { saved, close } = editor({ ...rule, id: "", public_id: "", upstream_id: "" }, true);
    fireEvent.change(screen.getByLabelText("对外 ID"), { target: { value: "my-client-model" } });
    fireEvent.change(screen.getByLabelText("上游 ID"), { target: { value: "provider-model" } });
    fireEvent.click(screen.getByRole("radio", { name: /指定区域/ }));
    choose(screen.getByLabelText("区域"), "intl");
    fireEvent.click(screen.getByRole("button", { name: "创建模型" }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        "/models",
        expect.objectContaining({
          revision: 4,
          public_id: "my-client-model",
          upstream_id: "provider-model",
          region: "intl",
          credential_ids: [],
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(saved).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
  it("clears opposite constraints and does not silently save an empty account scope", async () => {
    const put = vi.spyOn(api, "put").mockResolvedValue({ data: { revision: 5 } });
    editor({ ...rule, credential_ids: ["one"] });
    fireEvent.click(screen.getByRole("radio", { name: /指定区域/ }));
    expect(screen.queryByRole("checkbox", { name: /one.info/ })).toBeNull();
    choose(screen.getByLabelText("区域"), "intl");
    choose(screen.getByLabelText("产品"), "intl-work");
    fireEvent.click(screen.getByRole("radio", { name: /指定账号/ }));
    expect(screen.queryByLabelText("区域")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(await screen.findByText("请选择至少一个账号")).toBeTruthy();
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: /one.info/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "/models/source",
        expect.objectContaining({
          region: null,
          profile: null,
          credential_ids: ["one"],
        }),
        expect.anything(),
      ),
    );
  });
  it("retains legacy combined scopes until an explicit mode is selected", async () => {
    const put = vi.spyOn(api, "put").mockResolvedValue({ data: { revision: 5 } });
    editor({ ...rule, region: "intl", profile: "intl-work", credential_ids: ["one"] });
    expect(screen.getByText(/当前仍按原交集执行/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: /指定账号/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "/models/source",
        expect.objectContaining({
          region: null,
          profile: null,
          credential_ids: ["one"],
        }),
        expect.anything(),
      ),
    );
  });
  it("keeps candidate input focus and persists a changed automatic group as a manual rule", async () => {
    const put = vi.spyOn(api, "put").mockResolvedValue({ data: { revision: 5 } });
    editor({
      ...rule,
      routes: [
        { upstream_id: "source", weight: null, enabled: true, source: "cloud" },
        { upstream_id: "alt", weight: null, enabled: true, source: "cloud" },
      ],
    });
    fireEvent.click(screen.getByText("多模型路由"));
    const upstream = screen.getByLabelText("路由 2 的上游模型 ID");
    upstream.focus();
    fireEvent.change(upstream, { target: { value: "alt-2" } });
    expect(document.activeElement).toBe(upstream);
    fireEvent.change(screen.getByLabelText("路由 2 权重"), { target: { value: "2.5" } });
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        "/models/source",
        expect.objectContaining({
          routes: [
            { upstream_id: "source", weight: null, enabled: true, source: "cloud" },
            { upstream_id: "alt-2", weight: 2.5, enabled: true, source: "manual" },
          ],
        }),
        expect.anything(),
      ),
    );
  });

  it("does not submit a weighted group whose only positive weight is disabled", () => {
    const put = vi.spyOn(api, "put");
    editor({
      ...rule,
      routes: [
        { upstream_id: "source", weight: 0, enabled: true, source: "manual" },
        { upstream_id: "alt", weight: 2, enabled: false, source: "manual" },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(screen.getByRole("alert").textContent).toContain("正权重");
    expect(put).not.toHaveBeenCalled();
  });

  it("aborts an unmounted preview and prevents edits or dismissal while submitting", async () => {
    let resolve!: (value: { data: unknown }) => void;
    const post = vi.spyOn(api, "post").mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { unmount, close, saved } = editor();
    fireEvent.click(screen.getByRole("button", { name: "预览候选路由" }));
    expect(screen.getByRole("button", { name: "关闭抽屉" })).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("上游 ID").closest("fieldset")).toHaveProperty("disabled", true);
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(close).not.toHaveBeenCalled();
    const signal = post.mock.calls[0][2]!.signal as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => resolve({ data: { candidates: [], excluded: [] } }));
    expect(saved).not.toHaveBeenCalled();
  });
  it("does not accept a save without a new server revision", async () => {
    vi.spyOn(api, "put").mockResolvedValue({ data: { ok: false } });
    const { close, saved } = editor();
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(await screen.findByText(/后端未确认模型保存/)).toBeTruthy();
    expect(saved).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
  it("validates both identifiers and mutual exclusion", () => {
    expect(validateRule({ ...rule, upstream_id: "" }, [])).not.toBeNull();
    expect(validateRule({ ...rule, public_id: "bad id" }, [])).not.toBeNull();
    expect(validateRule({ ...rule, region: "cn", credential_ids: ["one"] }, [])).not.toBeNull();
    expect(
      validateRule({ ...rule, profile: "cn-cli", credential_ids: ["one"] }, []),
    ).not.toBeNull();
  });
});
