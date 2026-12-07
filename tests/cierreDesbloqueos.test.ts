import { beforeEach, describe, expect, it, vi } from "vitest";

// ── El barrido de desbloqueos, con la BD y el socket simulados ──
// La pieza pura (clasificar) fija el criterio: qué desbloqueos
// UNLOCKED mueren por extracción y cuáles por caducidad. El
// barrido fija el contrato con la BD: dos updateMany con su
// motivo y el aviso en vivo solo si cerró algo.
const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(),
  broadcastUnlockChange: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    pendingUnlock: {
      findMany: mocks.findMany,
      updateMany: mocks.updateMany,
    },
  },
}));
vi.mock("@/lib/socket", () => ({
  broadcastUnlockChange: mocks.broadcastUnlockChange,
}));

import {
  barrerDesbloqueosDeEquipo,
  clasificarCierresDesbloqueo,
  GRACIA_DESBLOQUEO_MS,
  type FilaDesbloqueoAbierta,
} from "@/lib/cierreDesbloqueos";

const AHORA = new Date("2026-12-07T12:00:00Z");

function fila(parcial: Partial<FilaDesbloqueoAbierta>): FilaDesbloqueoAbierta {
  return {
    id: "bloqueo-1",
    serialNumber: "SN-123",
    unlockedAt: new Date(AHORA.getTime() - 10 * 60 * 1000),
    expiresAt: new Date(AHORA.getTime() + 60 * 60 * 1000),
    ...parcial,
  };
}

describe("clasificarCierresDesbloqueo", () => {
  it("cierra por extracción el desbloqueo cuyo serial ya no está conectado", () => {
    const { retirados, expirados } = clasificarCierresDesbloqueo(
      [fila({})],
      new Set(["SN-OTRO"]),
      AHORA,
    );
    expect(retirados).toEqual(["bloqueo-1"]);
    expect(expirados).toEqual([]);
  });

  it("respeta la gracia de 2 minutos tras el desbloqueo", () => {
    const reciente = fila({
      unlockedAt: new Date(AHORA.getTime() - GRACIA_DESBLOQUEO_MS + 1000),
    });
    const { retirados } = clasificarCierresDesbloqueo(
      [reciente],
      new Set<string>(),
      AHORA,
    );
    expect(retirados).toEqual([]);
    // Justo en el borde de la gracia ya sí se cierra.
    const enElBorde = fila({
      unlockedAt: new Date(AHORA.getTime() - GRACIA_DESBLOQUEO_MS),
    });
    expect(
      clasificarCierresDesbloqueo([enElBorde], new Set<string>(), AHORA)
        .retirados,
    ).toEqual(["bloqueo-1"]);
  });

  it("no cierra el que sigue conectado ni el que no tiene serial", () => {
    const { retirados } = clasificarCierresDesbloqueo(
      [fila({ id: "a" }), fila({ id: "b", serialNumber: null })],
      new Set(["SN-123"]),
      AHORA,
    );
    expect(retirados).toEqual([]);
  });

  it("sin seriales utilizables (null) no cierra nada por extracción", () => {
    const { retirados, expirados } = clasificarCierresDesbloqueo(
      [fila({})],
      null,
      AHORA,
    );
    expect(retirados).toEqual([]);
    expect(expirados).toEqual([]);
  });

  it("la caducidad cierra aunque el dispositivo siga conectado", () => {
    const vencida = fila({
      expiresAt: new Date(AHORA.getTime() - 1000),
    });
    const { retirados, expirados } = clasificarCierresDesbloqueo(
      [vencida],
      new Set(["SN-123"]),
      AHORA,
    );
    expect(expirados).toEqual(["bloqueo-1"]);
    expect(retirados).toEqual([]);
  });

  it("la caducidad se aplica también sin seriales utilizables", () => {
    const vencida = fila({ expiresAt: new Date(AHORA.getTime() - 1000) });
    const { expirados } = clasificarCierresDesbloqueo([vencida], null, AHORA);
    expect(expirados).toEqual(["bloqueo-1"]);
  });
});

describe("barrerDesbloqueosDeEquipo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 1 });
  });

  it("cierra en la BD con su motivo y avisa por socket", async () => {
    mocks.findMany.mockResolvedValue([
      fila({ id: "fuera" }),
      fila({ id: "viejo", expiresAt: new Date(AHORA.getTime() - 5000) }),
      fila({ id: "dentro", serialNumber: "SN-VIVO" }),
    ]);
    const res = await barrerDesbloqueosDeEquipo(
      "PC-1",
      new Set(["SN-VIVO"]),
      AHORA,
    );
    expect(res).toEqual({ retirados: 1, expirados: 1 });
    const llamadas = mocks.updateMany.mock.calls.map((c) => c[0]);
    const porRetiro = llamadas.find((l) => l.data.closeReason === "REMOVED");
    const porCaducidad = llamadas.find((l) => l.data.closeReason === "EXPIRED");
    expect(porRetiro.where.id.in).toEqual(["fuera"]);
    expect(porRetiro.where.status).toBe("UNLOCKED");
    expect(porRetiro.data.status).toBe("CLOSED");
    expect(porRetiro.data.closedAt).toEqual(AHORA);
    expect(porCaducidad.where.id.in).toEqual(["viejo"]);
    expect(mocks.broadcastUnlockChange).toHaveBeenCalledTimes(1);
  });

  it("sin nada que cerrar no escribe ni avisa", async () => {
    mocks.findMany.mockResolvedValue([fila({ serialNumber: "SN-VIVO" })]);
    const res = await barrerDesbloqueosDeEquipo(
      "PC-1",
      new Set(["SN-VIVO"]),
      AHORA,
    );
    expect(res).toEqual({ retirados: 0, expirados: 0 });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.broadcastUnlockChange).not.toHaveBeenCalled();
  });

  it("busca solo los UNLOCKED de ese equipo", async () => {
    mocks.findMany.mockResolvedValue([]);
    await barrerDesbloqueosDeEquipo("PC-9", new Set(), AHORA);
    expect(mocks.findMany.mock.calls[0][0].where).toEqual({
      pcName: "PC-9",
      status: "UNLOCKED",
    });
  });
});
