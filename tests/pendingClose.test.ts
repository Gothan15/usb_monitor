import { beforeEach, describe, expect, it, vi } from "vitest";

// ── POST /api/usb-event/pending-close, con los bordes simulados ──
// Fija el contrato del cierre por extracción: la identidad es el
// SERIAL (la letra es el plan B), y la respuesta devuelve cuántas
// filas se cerraron. Antes, con letra y serial presentes se
// exigían AMBOS y un cambio de letra dejaba el bloqueo abierto.
const mocks = vi.hoisted(() => ({
  requireAgentAuth: vi.fn(),
  updateMany: vi.fn(),
  hit: vi.fn(),
}));

vi.mock("@/lib/agentAuth", () => ({
  requireAgentAuth: mocks.requireAgentAuth,
}));
vi.mock("@/lib/db", () => ({
  db: { pendingUnlock: { updateMany: mocks.updateMany } },
}));
vi.mock("@/lib/rateLimit", () => ({ hit: mocks.hit }));
vi.mock("@/lib/socket", () => ({ broadcastUnlockChange: vi.fn() }));
vi.mock("@/lib/agentDebug", () => ({ registrarContactoAgente: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));

function peticion(cuerpo: unknown) {
  return new Request("http://panel/api/usb-event/pending-close", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cuerpo),
  });
}

async function cargarRuta() {
  return import("@/app/api/usb-event/pending-close/route");
}

describe("POST /api/usb-event/pending-close", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hit.mockResolvedValue({ allowed: true, remaining: 5, resetIn: 0 });
    mocks.requireAgentAuth.mockResolvedValue({
      type: "service",
      serviceId: "agente-1",
      token: "t",
      computerId: "pc-1",
    });
    mocks.updateMany.mockResolvedValue({ count: 2 });
  });

  it("con serial y letra, casa por serial aunque la letra difiera", async () => {
    const { POST } = await cargarRuta();
    const res = await POST(
      peticion({ pcName: "PC-1", driveLetter: "F:", serialNumber: "SN-9" }),
    );
    expect(res.status).toBe(200);
    const cuerpo = await res.json();
    expect(cuerpo.ok).toBe(true);
    expect(cuerpo.closed).toBe(2);
    const where = mocks.updateMany.mock.calls[0][0].where;
    expect(where.serialNumber).toBe("SN-9");
    expect(where.driveLetter).toBeUndefined();
    expect(where.status).toEqual({ in: ["BLOCKED", "UNLOCKED"] });
  });

  it("sin serial, casa por la letra (plan B)", async () => {
    const { POST } = await cargarRuta();
    const res = await POST(peticion({ pcName: "PC-1", driveLetter: "E:" }));
    expect(res.status).toBe(200);
    const where = mocks.updateMany.mock.calls[0][0].where;
    expect(where.driveLetter).toBe("E:");
    expect(where.serialNumber).toBeUndefined();
  });

  it("devuelve closed=0 sin error cuando no había nada abierto", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const { POST } = await cargarRuta();
    const res = await POST(
      peticion({ pcName: "PC-1", serialNumber: "SN-INEXISTENTE" }),
    );
    expect(res.status).toBe(200);
    const cuerpo = await res.json();
    expect(cuerpo).toEqual({ ok: true, closed: 0 });
  });

  it("sin letra ni serial responde 400 y no toca la BD", async () => {
    const { POST } = await cargarRuta();
    const res = await POST(peticion({ pcName: "PC-1" }));
    expect(res.status).toBe(400);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
