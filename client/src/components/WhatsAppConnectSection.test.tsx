// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { React?: typeof React }).React = React;

import { WhatsAppConnectSection } from "./WhatsAppConnectSection";

const ENABLED = { enabled: true, appId: "1799751427773030", configId: "2924686227908815", graphApiVersion: "v23.0" };
type Handler = (init: RequestInit | undefined) => { status?: number; body: unknown };
let routes: Record<string, Handler>;
let calls: Array<{ key: string; init?: RequestInit }>;
let login: ReturnType<typeof vi.fn>;
let init: ReturnType<typeof vi.fn>;

const getToken = async () => "token-1";

function renderSection() {
  return render(<WhatsAppConnectSection agentId={7} getToken={getToken} fallback={<div>FALLBACK-CARD</div>} />);
}

function metaMessage(payload: unknown, origin = "https://www.facebook.com") {
  act(() => { window.dispatchEvent(new MessageEvent("message", { origin, data: JSON.stringify(payload) })); });
}

beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/external/whatsapp/embedded-config": () => ({ body: ENABLED }),
    "GET /api/external/agents/7/whatsapp/status": () => ({ body: { linked: false } }),
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, requestInit?: RequestInit) => {
    const key = `${requestInit?.method ?? "GET"} ${url}`;
    calls.push({ key, init: requestInit });
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: `unexpected ${key}` }), { status: 500 });
    const { status = 200, body } = handler(requestInit);
    return new Response(JSON.stringify(body), { status });
  }));
  init = vi.fn();
  login = vi.fn();
  (window as unknown as { FB: unknown }).FB = { init, login };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { FB?: unknown }).FB;
});

describe("WhatsAppConnectSection", () => {
  it("shows the existing card while self-serve connect is not configured on the server", async () => {
    routes["GET /api/external/whatsapp/embedded-config"] = () => ({ body: { enabled: false } });
    renderSection();
    expect(await screen.findByText("FALLBACK-CARD")).toBeTruthy();
    expect(screen.queryByTestId("whatsapp-connect")).toBeNull();
  });

  it("shows the existing card when the config request fails", async () => {
    routes["GET /api/external/whatsapp/embedded-config"] = () => ({ status: 401, body: { error: "unauthorized" } });
    renderSection();
    expect(await screen.findByText("FALLBACK-CARD")).toBeTruthy();
  });

  it("sends the signed-in token with every request", async () => {
    renderSection();
    await screen.findByTestId("whatsapp-connect");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) expect((call.init?.headers as Record<string, string>).Authorization).toBe("Bearer token-1");
  });

  it("connects a number: Meta login, finish event, PIN, then completes with the right body", async () => {
    login.mockImplementation((callback: (response: { authResponse?: { code?: string } }) => void) => callback({ authResponse: { code: "meta-code-1234567890" } }));
    routes["POST /api/external/agents/7/whatsapp/embedded"] = () => ({ body: { ok: true, displayPhoneNumber: "+962 7 9000 0000", verifiedName: "Neon", qualityRating: "GREEN", setupStatus: "awaiting_customer_billing" } });
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: /ربط WhatsApp مع Meta/ }));
    await waitFor(() => expect(login).toHaveBeenCalled());
    expect(init).toHaveBeenCalledWith(expect.objectContaining({ appId: "1799751427773030", version: "v23.0" }));
    expect(login.mock.calls[0][1]).toMatchObject({ config_id: "2924686227908815", response_type: "code" });

    // No PIN box until Meta reports which number and account the customer chose.
    expect(screen.queryByLabelText(/رمز أمان WhatsApp/)).toBeNull();
    metaMessage({ type: "WA_EMBEDDED_SIGNUP", event: "FINISH", data: { phone_number_id: "1112223334", waba_id: "5556667778", business_id: "9990001112" } });

    const pin = await screen.findByLabelText(/رمز أمان WhatsApp/);
    const complete = screen.getByRole("button", { name: "أكمل الربط" }) as HTMLButtonElement;
    expect(complete.disabled).toBe(true);
    fireEvent.change(pin, { target: { value: "12ab34" } });
    expect((pin as HTMLInputElement).value).toBe("1234");
    expect(complete.disabled).toBe(true);
    fireEvent.change(pin, { target: { value: "123456" } });
    expect(complete.disabled).toBe(false);

    routes["GET /api/external/agents/7/whatsapp/status"] = () => ({ body: { linked: true, source: "embedded", phoneNumberId: "1112223334", displayPhoneNumber: "+962 7 9000 0000", verifiedName: "Neon", qualityRating: "GREEN", setupStatus: "awaiting_customer_billing" } });
    fireEvent.click(complete);

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("+962 7 9000 0000"));
    const post = calls.find(call => call.key === "POST /api/external/agents/7/whatsapp/embedded");
    expect(JSON.parse(post!.init!.body as string)).toEqual({ code: "meta-code-1234567890", pin: "123456", phoneNumberId: "1112223334", whatsappBusinessAccountId: "5556667778", businessPortfolioId: "9990001112" });
    expect(await screen.findByText("فصل الرقم")).toBeTruthy();
    expect(screen.getByText("أضف وسيلة دفع في WhatsApp Manager")).toBeTruthy();
  });

  it("ignores messages that do not come from Meta", async () => {
    login.mockImplementation((callback: (response: { authResponse?: { code?: string } }) => void) => callback({ authResponse: { code: "meta-code-1234567890" } }));
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: /ربط WhatsApp مع Meta/ }));
    await waitFor(() => expect(login).toHaveBeenCalled());
    metaMessage({ type: "WA_EMBEDDED_SIGNUP", event: "FINISH", data: { phone_number_id: "1112223334", waba_id: "5556667778" } }, "https://evil.example.com");
    expect(screen.queryByLabelText(/رمز أمان WhatsApp/)).toBeNull();
  });

  it("returns to the start with a friendly message when the customer cancels in Meta", async () => {
    login.mockImplementation((callback: (response: { authResponse?: { code?: string } }) => void) => callback({ authResponse: { code: "meta-code-1234567890" } }));
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: /ربط WhatsApp مع Meta/ }));
    await waitFor(() => expect(login).toHaveBeenCalled());
    metaMessage({ type: "WA_EMBEDDED_SIGNUP", event: "CANCEL", data: {} });
    expect((await screen.findByRole("status")).textContent).toContain("تم إلغاء ربط WhatsApp");
    expect(screen.getByRole("button", { name: /ربط WhatsApp مع Meta/ })).toBeTruthy();
  });

  it("explains when Meta returns no code", async () => {
    login.mockImplementation((callback: (response: { authResponse?: { code?: string } }) => void) => callback({}));
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: /ربط WhatsApp مع Meta/ }));
    expect((await screen.findByRole("status")).textContent).toContain("لم تكتمل جلسة Meta");
  });

  it("shows server errors from completing the connection and lets the customer retry", async () => {
    login.mockImplementation((callback: (response: { authResponse?: { code?: string } }) => void) => callback({ authResponse: { code: "meta-code-1234567890" } }));
    routes["POST /api/external/agents/7/whatsapp/embedded"] = () => ({ status: 409, body: { error: "هذا الرقم مربوط بوكيل آخر." } });
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: /ربط WhatsApp مع Meta/ }));
    await waitFor(() => expect(login).toHaveBeenCalled());
    metaMessage({ type: "WA_EMBEDDED_SIGNUP", event: "FINISH", data: { phone_number_id: "1112223334", waba_id: "5556667778" } });
    fireEvent.change(await screen.findByLabelText(/رمز أمان WhatsApp/), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "أكمل الربط" }));
    expect((await screen.findByRole("status")).textContent).toContain("هذا الرقم مربوط بوكيل آخر.");
    expect((screen.getByRole("button", { name: "أكمل الربط" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("never offers to replace or disconnect a number linked manually", async () => {
    routes["GET /api/external/agents/7/whatsapp/status"] = () => ({ body: { linked: true, source: "manual", phoneNumberId: "1112223334", displayPhoneNumber: "+966 5 0000 0000", verifiedName: "Neon", setupStatus: "connected" } });
    renderSection();
    expect(await screen.findByText(/مربوط برقم أضافه فريق Neon يدوياً/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /ربط WhatsApp مع Meta/ })).toBeNull();
    expect(screen.queryByText("فصل الرقم")).toBeNull();
  });

  it("disconnects a self-serve number only after confirmation", async () => {
    routes["GET /api/external/agents/7/whatsapp/status"] = () => ({ body: { linked: true, source: "embedded", phoneNumberId: "1112223334", displayPhoneNumber: "+962 7 9000 0000", setupStatus: "connected" } });
    routes["DELETE /api/external/agents/7/whatsapp/embedded"] = () => ({ body: { ok: true } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderSection();
    const button = await screen.findByText("فصل الرقم");
    fireEvent.click(button);
    expect(calls.some(call => call.key.startsWith("DELETE"))).toBe(false);
    routes["GET /api/external/agents/7/whatsapp/status"] = () => ({ body: { linked: false } });
    fireEvent.click(button);
    await waitFor(() => expect(calls.some(call => call.key === "DELETE /api/external/agents/7/whatsapp/embedded")).toBe(true));
    expect(await screen.findByRole("button", { name: /ربط WhatsApp مع Meta/ })).toBeTruthy();
    confirm.mockRestore();
  });
});
