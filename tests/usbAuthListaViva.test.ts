import { NextRequest } from "next/server";

import { beforeEach, describe, expect, it, vi } from "vitest";

// ── POST /api/usb-auth: la lista blanca VIVA manda ─────────────
// El bloqueo guarda `whitelisted` como foto del momento de la
// inserción. Estos tests fijan que la autorización contrasta
// además contra la tabla USBWhitelist actual: si el dispositivo
// salió de la lista después de bloquearse, ni la contraseña del
// admin lo desbloquea; si sigue dentro, el flujo continúa igual.
const mocks = vi.hoisted(() => ({
  pendingFindFirst: vi.fn(),
  pendingUpdate: vi.fn(),
  whitelistFindUnique: vi.fn(),
  userFindMany: vi.fn(),
  userUpdate: vi.fn(),
  attemptCreate: vi.fn(),
  attemptCount: vi.fn(),
  attemptFindFirst: vi.fn(),
  computerFindUnique: vi.fn(),
  verifyPassword: vi.fn(),
  readAppSettings: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    pendingUnlock: {
      findFirst: mocks.pendingFindFirst,
      update: mocks.pendingUpdate,
    },
    uSBWhitelist: { findUnique: mocks.whitelistFindUnique },
    user: { findMany: mocks.userFindMany, update: mocks.userUpdate },
    unlockAttempt: {
      create: mocks.attemptCreate,
      count: mocks.attemptCount,
      findFirst: mocks.attemptFindFirst,
    },
    computer: { findUnique: mocks.computerFindUnique },
  },
}));
vi.mock("@/lib/auth", () => ({
  verifyPassword: mocks.verifyPassword,
  hashPassword: vi.fn(async () => "hash"),
  simulatePasswordCheckDelay: vi.fn(async () => undefined),
}));
vi.mock("@/lib/appSettings", () => ({
  readAppSettings: mocks.readAppSettings,
}));
vi.mock("@/lib/socket", () => ({ broadcastUnlockChange: vi.fn() }));
vi.mock("@/lib/eventoIntentoFallido", () => ({
  crearEventoIntentoFallido: vi.fn(async () => undefined),
  debeCrearEventoIntento: () => false,
  debePausarPc: () => false,
  esActivacionPausa: () => false,
  RESULTADOS_QUE_CUENTAN_PC: [],
  RESULTADO_PC_EN_PAUSA: "PC_EN_PAUSA",
  VENTANA_PAUSA_PC_MIN: 10,
}));

const ADMIN = {
  id: "u-admin",
  username: "admin",
  passwordHash: "hash-guardado",
  failedAttempts: 0,
  lockedUntil: null,
  role: "ADMIN",
  computer: null,
};

function bloqueo(parcial: Record<string, unknown> = {}) {
  return {
    id: "p-1",
    pcName: "PC-1",
    driveLetter: "E:",
    serialNumber: "SN-1",
    whitelisted: true,
    status: "BLOCKED",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...parcial,
  };
}

function peticion() {
  return new NextRequest("http://panel/api/usb-auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "admin",
      password: "secreta",
      pcName: "PC-1",
      serialNumber: "SN-1",
      driveLetter: "E:",
    }),
  });
}

async function cargarRuta() {
  return import("@/app/api/usb-auth/route");
}

describe("POST /api/usb-auth — contraste con la lista blanca viva", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readAppSettings.mockResolvedValue({ passwordUnlockEnabled: true });
    mocks.attemptCount.mockResolvedValue(0);
    mocks.attemptCreate.mockResolvedValue({});
    mocks.attemptFindFirst.mockResolvedValue(null);
    mocks.pendingFindFirst.mockResolvedValue(bloqueo());
    mocks.pendingUpdate.mockResolvedValue({});
    mocks.userFindMany.mockResolvedValue([ADMIN]);
    mocks.userUpdate.mockResolvedValue({ failedAttempts: 0 });
    mocks.verifyPassword.mockResolvedValue({ valid: true, needsRehash: false });
    mocks.computerFindUnique.mockResolvedValue({
      unlockMode: "OWNER_OR_ADMIN",
    });
  });

  it("deniega si el dispositivo salió de la lista viva aunque el snapshot diga true", async () => {
    mocks.whitelistFindUnique.mockResolvedValue(null);
    const { POST } = await cargarRuta();
    const res = await POST(peticion());
    expect(res.status).toBe(403);
    const cuerpo = await res.json();
    expect(cuerpo.authorized).toBe(false);
    // La denegación queda auditada como NOT_WHITELISTED y el
    // bloqueo NO pasa a UNLOCKED; ni siquiera se evalúa la
    // contraseña.
    const intento = mocks.attemptCreate.mock.calls
      .map((c) => c[0].data)
      .find((d) => d.result === "NOT_WHITELISTED");
    expect(intento?.pendingId).toBe("p-1");
    expect(mocks.pendingUpdate).not.toHaveBeenCalled();
    expect(mocks.userFindMany).not.toHaveBeenCalled();
  });

  it("autoriza si el dispositivo sigue en la lista viva", async () => {
    mocks.whitelistFindUnique.mockResolvedValue({ id: "w-1" });
    const { POST } = await cargarRuta();
    const res = await POST(peticion());
    expect(res.status).toBe(200);
    const cuerpo = await res.json();
    expect(cuerpo.authorized).toBe(true);
    expect(mocks.pendingUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.pendingUpdate.mock.calls[0][0].data.status).toBe("UNLOCKED");
  });

  it("contrasta con el serial normalizado, como el resto del panel", async () => {
    mocks.pendingFindFirst.mockResolvedValue(
      bloqueo({ serialNumber: "sn-1 con espacios" }),
    );
    mocks.whitelistFindUnique.mockResolvedValue({ id: "w-1" });
    const { POST } = await cargarRuta();
    await POST(peticion());
    expect(mocks.whitelistFindUnique).toHaveBeenCalledTimes(1);
    expect(mocks.whitelistFindUnique.mock.calls[0][0].where).toEqual({
      serialNumber: "SN-1CONESPACIOS",
    });
  });

  it("con el snapshot en false se deniega sin consultar la lista viva", async () => {
    mocks.pendingFindFirst.mockResolvedValue(bloqueo({ whitelisted: false }));
    const { POST } = await cargarRuta();
    const res = await POST(peticion());
    expect(res.status).toBe(403);
    expect(mocks.whitelistFindUnique).not.toHaveBeenCalled();
    expect(mocks.pendingUpdate).not.toHaveBeenCalled();
  });
});
