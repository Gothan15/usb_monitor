import { beforeEach, describe, expect, it, vi } from "vitest";

// ── El barrido de desbloqueos, con la BD y el socket simulados ──
// La pieza pura (clasificar) fija el criterio: qué desbloqueos
// UNLOCKED mueren por extracción y cuáles por caducidad. El
// barrido fija el contrato con la BD: dos updateMany con su
// motivo y el aviso en vivo solo si cerró algo.
const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(),
  equiposFindMany: vi.fn(),
  broadcastUnlockChange: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    pendingUnlock: {
      findMany: mocks.findMany,
      updateMany: mocks.updateMany,
    },
    computer: {
      findMany: mocks.equiposFindMany,
    },
  },
}));
vi.mock("@/lib/socket", () => ({
  broadcastUnlockChange: mocks.broadcastUnlockChange,
}));

import {
  barrerDesbloqueosDeEquipo,
  barrerDesbloqueosSinSenal,
  clasificarCierresDesbloqueo,
  clasificarCierresSinSenal,
  GRACIA_DESBLOQUEO_MS,
  SUELO_SIN_SENAL_MS,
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

// ── Una BD en memoria para los barridos ─────────────────────
// findMany filtra por pcName (exacto o insensible a mayúsculas)
// y por status (suelto o lista); updateMany cierra las filas
// que sigan en el status esperado, como el de verdad.
interface FilaBD {
  id: string;
  pcName: string;
  status: "BLOCKED" | "UNLOCKED" | "CLOSED";
  serialNumber: string | null;
  unlockedAt: Date | null;
  expiresAt: Date;
  closeReason: string | null;
  closedAt: Date | null;
}

let tabla: FilaBD[] = [];

function filaBD(parcial: Partial<FilaBD>): FilaBD {
  return {
    id: "bloqueo-1",
    pcName: "PC-1",
    status: "UNLOCKED",
    serialNumber: "SN-123",
    unlockedAt: new Date(AHORA.getTime() - 10 * 60 * 1000),
    expiresAt: new Date(AHORA.getTime() + 60 * 60 * 1000),
    closeReason: null,
    closedAt: null,
    ...parcial,
  };
}

function instalarFake() {
  mocks.findMany.mockImplementation(async (args: any) => {
    const w = args?.where ?? {};
    return tabla
      .filter((f) => {
        if (typeof w.pcName === "string" && f.pcName !== w.pcName) {
          return false;
        }
        if (w.pcName && typeof w.pcName === "object") {
          const buscado = String(w.pcName.equals).toLowerCase();
          if (f.pcName.toLowerCase() !== buscado) return false;
        }
        if (typeof w.status === "string" && f.status !== w.status) {
          return false;
        }
        if (
          w.status &&
          typeof w.status === "object" &&
          !w.status.in.includes(f.status)
        ) {
          return false;
        }
        return true;
      })
      .map((f) => ({ ...f }));
  });
  mocks.updateMany.mockImplementation(async (args: any) => {
    let count = 0;
    for (const f of tabla) {
      if (args.where.id.in.includes(f.id) && f.status === args.where.status) {
        f.status = "CLOSED";
        f.closeReason = args.data.closeReason;
        f.closedAt = args.data.closedAt;
        count++;
      }
    }
    return { count };
  });
}

describe("barrerDesbloqueosDeEquipo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tabla = [];
    instalarFake();
  });

  it("cierra en la BD con su motivo y avisa por socket", async () => {
    tabla = [
      filaBD({ id: "fuera" }),
      filaBD({ id: "viejo", expiresAt: new Date(AHORA.getTime() - 5000) }),
      filaBD({ id: "dentro", serialNumber: "SN-VIVO" }),
    ];
    const res = await barrerDesbloqueosDeEquipo(
      "PC-1",
      new Set(["SN-VIVO"]),
      AHORA,
    );
    expect(res).toEqual({ retirados: 1, expirados: 1, bloqueosCaducados: 0 });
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
    tabla = [filaBD({ serialNumber: "SN-VIVO" })];
    const res = await barrerDesbloqueosDeEquipo(
      "PC-1",
      new Set(["SN-VIVO"]),
      AHORA,
    );
    expect(res).toEqual({ retirados: 0, expirados: 0, bloqueosCaducados: 0 });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.broadcastUnlockChange).not.toHaveBeenCalled();
  });

  it("busca los UNLOCKED y los BLOCKED de ese equipo", async () => {
    await barrerDesbloqueosDeEquipo("PC-9", new Set(), AHORA);
    const wheres = mocks.findMany.mock.calls.map((c) => c[0].where);
    expect(wheres).toContainEqual({ pcName: "PC-9", status: "UNLOCKED" });
    expect(wheres).toContainEqual({ pcName: "PC-9", status: "BLOCKED" });
  });

  it("cierra por caducidad los BLOCKED del equipo que reporta", async () => {
    tabla = [
      filaBD({
        id: "bloqueo-viejo",
        status: "BLOCKED",
        unlockedAt: null,
        expiresAt: new Date(AHORA.getTime() - 1000),
      }),
      filaBD({
        id: "bloqueo-vivo",
        status: "BLOCKED",
        unlockedAt: null,
      }),
    ];
    const res = await barrerDesbloqueosDeEquipo("PC-1", new Set(), AHORA);
    expect(res.bloqueosCaducados).toBe(1);
    const llamadas = mocks.updateMany.mock.calls.map((c) => c[0]);
    const porCaducidad = llamadas.find(
      (l) => l.data.closeReason === "EXPIRED" && l.where.status === "BLOCKED",
    );
    expect(porCaducidad.where.id.in).toEqual(["bloqueo-viejo"]);
    expect(tabla.find((f) => f.id === "bloqueo-viejo")?.status).toBe("CLOSED");
    expect(tabla.find((f) => f.id === "bloqueo-vivo")?.status).toBe("BLOCKED");
  });
});

describe("clasificarCierresSinSenal", () => {
  it("lo caducado va a EXPIRED y lo vigente a OFFLINE", () => {
    const { expirados, sinSenal } = clasificarCierresSinSenal(
      [
        { id: "a", expiresAt: new Date(AHORA.getTime() - 1) },
        { id: "b", expiresAt: new Date(AHORA.getTime() + 60_000) },
      ],
      AHORA,
    );
    expect(expirados).toEqual(["a"]);
    expect(sinSenal).toEqual(["b"]);
  });
});

describe("barrerDesbloqueosSinSenal", () => {
  const UMBRAL_MS = 15 * 60 * 1000;

  beforeEach(() => {
    vi.clearAllMocks();
    tabla = [];
    instalarFake();
  });

  it("cierra BLOCKED y UNLOCKED del equipo mudo, cada uno con su motivo", async () => {
    mocks.equiposFindMany.mockResolvedValue([
      { name: "PC-1", lastSeen: new Date(AHORA.getTime() - 30 * 60 * 1000) },
    ]);
    tabla = [
      filaBD({ id: "bloqueado", status: "BLOCKED", unlockedAt: null }),
      filaBD({ id: "en-uso", status: "UNLOCKED" }),
      filaBD({
        id: "caducado",
        status: "UNLOCKED",
        expiresAt: new Date(AHORA.getTime() - 1000),
      }),
    ];
    const res = await barrerDesbloqueosSinSenal(AHORA, UMBRAL_MS);
    expect(res).toEqual({ equipos: 1, expirados: 1, sinSenal: 2 });
    expect(tabla.find((f) => f.id === "bloqueado")?.closeReason).toBe(
      "OFFLINE",
    );
    expect(tabla.find((f) => f.id === "en-uso")?.closeReason).toBe("OFFLINE");
    expect(tabla.find((f) => f.id === "caducado")?.closeReason).toBe(
      "EXPIRED",
    );
    expect(tabla.every((f) => f.status === "CLOSED")).toBe(true);
    expect(mocks.broadcastUnlockChange).toHaveBeenCalledTimes(1);
  });

  it("no toca las filas de un equipo con señal reciente", async () => {
    mocks.equiposFindMany.mockResolvedValue([
      { name: "PC-1", lastSeen: new Date(AHORA.getTime() - 60 * 1000) },
    ]);
    tabla = [filaBD({ id: "en-uso" })];
    const res = await barrerDesbloqueosSinSenal(AHORA, UMBRAL_MS);
    expect(res).toEqual({ equipos: 0, expirados: 0, sinSenal: 0 });
    expect(tabla[0].status).toBe("UNLOCKED");
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.broadcastUnlockChange).not.toHaveBeenCalled();
  });

  it("respeta el suelo de 10 minutos aunque el umbral pedido sea menor", async () => {
    // Equipo mudo desde hace 7 minutos: con un umbral de 5 se
    // cerraría, pero el suelo de 10 lo protege; a los 11 ya no.
    mocks.equiposFindMany.mockResolvedValue([
      { name: "PC-1", lastSeen: new Date(AHORA.getTime() - 7 * 60 * 1000) },
    ]);
    tabla = [filaBD({ id: "en-uso" })];
    const res = await barrerDesbloqueosSinSenal(AHORA, 5 * 60 * 1000);
    expect(res.equipos).toBe(0);
    expect(tabla[0].status).toBe("UNLOCKED");

    mocks.equiposFindMany.mockResolvedValue([
      {
        name: "PC-1",
        lastSeen: new Date(AHORA.getTime() - SUELO_SIN_SENAL_MS - 60 * 1000),
      },
    ]);
    const res2 = await barrerDesbloqueosSinSenal(AHORA, 5 * 60 * 1000);
    expect(res2.equipos).toBe(1);
    expect(tabla[0].status).toBe("CLOSED");
  });

  it("un equipo que nunca dio señales cuenta como mudo", async () => {
    mocks.equiposFindMany.mockResolvedValue([
      { name: "PC-1", lastSeen: null },
    ]);
    tabla = [filaBD({ id: "en-uso" })];
    const res = await barrerDesbloqueosSinSenal(AHORA, UMBRAL_MS);
    expect(res.equipos).toBe(1);
    expect(tabla[0].closeReason).toBe("OFFLINE");
  });

  it("casa las filas aunque el nombre difiera en mayúsculas", async () => {
    mocks.equiposFindMany.mockResolvedValue([
      { name: "pc-1", lastSeen: new Date(AHORA.getTime() - 30 * 60 * 1000) },
    ]);
    tabla = [filaBD({ id: "en-uso", pcName: "PC-1" })];
    const res = await barrerDesbloqueosSinSenal(AHORA, UMBRAL_MS);
    expect(res.sinSenal).toBe(1);
    expect(tabla[0].status).toBe("CLOSED");
  });
});
