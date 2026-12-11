import type { Health } from "@socrates/protocol";
import { render, renderHook, waitFor } from "@testing-library/preact";
import type { ComponentChildren } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api, TutorSocket } from "./api.js";
import { ServicesProvider } from "./services.js";
import { useHealth } from "./useHealth.js";

const socket = {} as TutorSocket;

function mount(api: Api) {
  const wrapper = ({ children }: { children?: ComponentChildren }) => (
    <ServicesProvider value={{ api, socket }}>{children}</ServicesProvider>
  );
  return renderHook(() => useHealth(), { wrapper });
}

afterEach(() => vi.useRealTimers());

describe("useHealth", () => {
  it("checks health once across route changes within 30s, then again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ok: Health = { ok: true, harness: "claude", version: "2.0.0" };
    const api = { health: vi.fn().mockResolvedValue(ok) } as unknown as Api;
    for (let i = 0; i < 10; i++) {
      const view = mount(api);
      await waitFor(() => expect(view.result.current).toEqual(ok));
      view.unmount();
    }
    expect(api.health).toHaveBeenCalledTimes(1);

    // A later mount renders the known result at once, with no loading flash.
    function Probe() {
      return <span>{JSON.stringify(useHealth())}</span>;
    }
    const { container } = render(
      <ServicesProvider value={{ api, socket }}>
        <Probe />
      </ServicesProvider>,
    );
    expect(JSON.parse(container.textContent ?? "")).toEqual(ok);

    vi.setSystemTime(Date.now() + 31_000);
    const later = mount(api);
    await waitFor(() => expect(api.health).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(later.result.current).toEqual(ok));
  });

  it("does not keep a failed request, so the next mount asks again", async () => {
    const api = {
      health: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ok: true }),
    } as unknown as Api;
    const first = mount(api);
    await waitFor(() => expect(first.result.current?.message).toMatch(/Server unreachable/));
    first.unmount();
    const second = mount(api);
    await waitFor(() => expect(second.result.current).toEqual({ ok: true }));
    expect(api.health).toHaveBeenCalledTimes(2);
  });
});
