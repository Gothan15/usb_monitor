import { beforeEach, describe, expect, it, vi } from "vitest";

// ── POST /api/usb-event/connected-status: el cableado del barrido ──
// La lógica del barrido vive (y se prueba) en cierreDesbloqueos;
// aquí se fija qué conjunto vivo le pasa la ruta: los seriales
// reales del reporte, null si hay dispositivos pero ninguno trae
// serial utilizable, y el conjunto vacío si no hay nada conectado.
const mocks = vi.hoisted(() => ({
  requireAgentAuth: vi.fn(),
  hit: vi.fn(),
  connFindMany: vi.fn(),
  connUpdateMany: vi.fn(),
  connCreate: vi.fn(),
  transaction: vi.fn(),
  barrer: vi.fn(),
}));

vi.mock("@/lib/agentAuth", () => ({
  requireAgentAuth: mocks.requireAgentAuth,
}));
vi.mock("@/lib/db", () => ({
  db: {
    uSBConnection: {
      findMany: mocks.connFindMany,
      updateMany: mocks.connUpdateMany,
      create: mocks.connCreate,
      update: vi.fn(async () => ({})),
    },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/rateLimit", () => ({ hit: mocks.hit }));
vi.mock("@/lib/socket", () => ({ broadcastUsbDevices: vi.fn() }));
vi.mock("@/lib/agentDebug", () => ({ registrarContactoAgente: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/cierreDesbloqueos", () => ({
  barrerDesbloqueosDeEquipo: mocks.barrer,
}));

import { NextRequest } from "next/server";

function peticion(connectedDrives: unknown[]) {
  return new NextRequest("http://panel/api/usb-event/connected-status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pcName: "pc-pruebas", connectedDrives }),
  });
}

async function cargarRuta() {
  return import("@/app/api/usb-event/connected-status/route");
}

describe("POST /api/usb-event/connected-status — barrido de desbloqueos", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hit.mockResolvedValue({ allowed: true, remaining: 5, resetIn: 0 });
    mocks.requireAgentAuth.mockResolvedValue({
      type: "service",
      serviceId: "agente-1",
      token: "t",
      computerId: "pc-1",
    });
    mocks.connFindMany.mockResolvedValue([]);
    mocks.connUpdateMany.mockResolvedValue({ count: 0 });
    mocks.connCreate.mockResolvedValue({});
    mocks.transaction.mockResolvedValue([]);
    mocks.barrer.mockResolvedValue({ retirados: 0, expirados: 0 });
  });

  it("pasa al barrido los seriales reales del reporte", async () => {
    const { POST } = await cargarRuta();
    const res = await POST(
      peticion([
        { driveLetter: "E:", serialNumber: "SN-1", volumeName: "DATOS" },
        { driveLetter: "F:", serialNumber: "SN-2" },
      ]),
    );
    expect(res.status).toBe(200);
    expect(mocks.barrer).toHaveBeenCalledTimes(1);
    const [pcName, serialesVivos] = mocks.barrer.mock.calls[0];
    expect(pcName).toBe("PC-PRUEBAS");
    expect(serialesVivos).toEqual(new Set(["SN-1", "SN-2"]));
  });

  it("sin seriales utilizables pasa null (el barrido no cierra por extracción)", async () => {
    const { POST } = await cargarRuta();
    const res = await POST(peticion([{ driveLetter: "E:" }]));
    expect(res.status).toBe(200);
    expect(mocks.barrer).toHaveBeenCalledTimes(1);
    expect(mocks.barrer.mock.calls[0][1]).toBeNull();
  });

  it("con el conjunto vacío pasa un conjunto vacío válido", async () => {
    const { POST } = await cargarRuta();
    const res = await POST(peticion([]));
    expect(res.status).toBe(200);
    expect(mocks.barrer).toHaveBeenCalledTimes(1);
    expect(mocks.barrer.mock.calls[0][1]).toEqual(new Set());
  });

  it("un fallo del barrido no tumba el reporte de estado", async () => {
    mocks.barrer.mockRejectedValue(new Error("BD caída"));
    const { POST } = await cargarRuta();
    const res = await POST(
      peticion([{ driveLetter: "E:", serialNumber: "SN-1" }]),
    );
    expect(res.status).toBe(200);
    const cuerpo = await res.json();
    expect(cuerpo.ok).toBe(true);
  });
});
