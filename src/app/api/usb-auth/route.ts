import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  hashPassword,
  simulatePasswordCheckDelay,
  verifyPassword,
} from "@/lib/auth";
import { getCurrentDate } from "@/lib/time";
import { normalizeSerial } from "../whitelist/_helpers";
import { readAppSettings } from "@/lib/appSettings";
import { broadcastUnlockChange } from "@/lib/socket";
import {
  crearEventoIntentoFallido,
  debeCrearEventoIntento,
  debePausarPc,
  esActivacionPausa,
  RESULTADOS_QUE_CUENTAN_PC,
  RESULTADO_PC_EN_PAUSA,
  VENTANA_PAUSA_PC_MIN,
} from "@/lib/eventoIntentoFallido";

const MAX_FAILED_ATTEMPTS = Number(
  process.env.USB_MONITOR_MAX_FAILED_ATTEMPTS || 5
);
const LOCK_DURATION_MINUTES = Number(
  process.env.USB_MONITOR_LOCK_MINUTES || 15
);

const GENERIC_DENIED = {
  authorized: false,
  message: "No autorizado.",
} as const;

async function recordAttempt(data: {
  pendingId?: string | null;
  pcName: string;
  usernameTried: string;
  userId?: string | null;
  serialNumber?: string | null;
  result: string;
  origin?: string;
}) {
  try {
    await db.unlockAttempt.create({
      data: {
        pendingId: data.pendingId ?? null,
        pcName: data.pcName,
        usernameTried: data.usernameTried,
        userId: data.userId ?? null,
        serialNumber: data.serialNumber ?? null,
        result: data.result,
        origin: data.origin ?? "ONLINE",
      },
    });
    broadcastUnlockChange();
  } catch (error) {
    // La auditoría nunca debe tumbar la verificación.
    console.error("No se pudo registrar el intento de desbloqueo:", error);
  }
}

/**
 * Como recordAttempt, pero además deja el evento en el
 * registro y lo emite en vivo cuando el resultado es un fallo
 * que merece escaparate (contraseña, propiedad, bloqueos).
 */
async function recordFailedAttemptWithEvent(
  data: Parameters<typeof recordAttempt>[0] & {
    driveLetter?: string | null;
    whitelisted?: boolean;
  },
) {
  await recordAttempt(data);
  if (debeCrearEventoIntento(data.result)) {
    await crearEventoIntentoFallido({
      pcName: data.pcName,
      usernameTried: data.usernameTried,
      serialNumber: data.serialNumber ?? null,
      driveLetter: data.driveLetter ?? null,
      whitelisted: data.whitelisted ?? false,
    });
  }
}

async function findUser(normalizedUsername: string) {
  const comparableUsernames = Array.from(
    new Set([
      normalizedUsername,
      normalizedUsername.toLowerCase(),
      normalizedUsername.toUpperCase(),
    ])
  );
  const candidates = await db.user.findMany({
    where: { username: { in: comparableUsernames } },
    include: { computer: { select: { id: true, name: true } } },
  });
  return (
    candidates.find(
      (candidate) =>
        candidate.username.trim().toLowerCase() ===
        normalizedUsername.toLowerCase()
    ) ?? null
  );
}

/** Registra un fallo de contraseña y aplica el bloqueo si toca. */
async function registerFailedAttempt(
  user: { id: string; failedAttempts: number },
  now: Date
) {
  // Incremento atómico dentro de la propia UPDATE: antes el nuevo
  // valor se calculaba en memoria desde una lectura anterior, y dos
  // intentos simultáneos podían pisarse y perder incrementos (el
  // bloqueo de la cuenta tardaba más de lo debido en saltar).
  const updated = await db.user.update({
    where: { id: user.id },
    data: { failedAttempts: { increment: 1 } },
    select: { failedAttempts: true },
  });
  if (updated.failedAttempts >= MAX_FAILED_ATTEMPTS) {
    await db.user.update({
      where: { id: user.id },
      data: {
        failedAttempts: 0,
        lockedUntil: new Date(now.getTime() + LOCK_DURATION_MINUTES * 60000),
      },
    });
  }
}

async function registerSuccess(
  user: { id: string },
  password: string,
  needsRehash: boolean
) {
  const updateData: Record<string, unknown> = {
    failedAttempts: 0,
    lockedUntil: null,
  };
  if (needsRehash) {
    updateData.passwordHash = await hashPassword(password);
  }
  await db.user.update({ where: { id: user.id }, data: updateData });
}

/**
 * Flujo 2FA: hay pcName. Se comprueba, en orden: que exista un
 * dispositivo bloqueado en esa PC, la contraseña, y que el usuario sea
 * el dueño de esa PC o un admin. Toda denegación responde lo mismo.
 */
async function handleDeviceUnlock(body: any, pcName: string) {
  const { username, password } = body;
  const driveLetter =
    typeof body.driveLetter === "string" && body.driveLetter.trim()
      ? body.driveLetter.trim()
      : null;
  const serialNumber =
    typeof body.serialNumber === "string" && body.serialNumber.trim()
      ? body.serialNumber.trim()
      : null;
  const usernameTried = String(username ?? "").trim();

  // Fase 5: interruptor general del panel. Si el desbloqueo por
  // contraseña está desactivado, ningún dispositivo se libera con
  // contraseña (queda bloqueado, como uno fuera de la whitelist).
  const settings = await readAppSettings();
  if (!settings.passwordUnlockEnabled) {
    await recordAttempt({
      pendingId: null,
      pcName,
      usernameTried,
      serialNumber,
      result: "DISABLED",
    });
    return NextResponse.json(
      {
        authorized: false,
        message: "El desbloqueo por contraseña está desactivado.",
      },
      { status: 403 }
    );
  }

  const now = getCurrentDate();

  // Freno a la fuerza bruta por EQUIPO: si esta PC acumula
  // demasiados fallos en la ventana, no se evalúa ni una
  // contraseña más hasta que se enfríe — ni la buena. El
  // bloqueo por cuenta que ya existía no frena la rotación de
  // usuarios ni el sondeo desde una misma máquina; esto sí.
  const desdeVentana = new Date(now.getTime() - VENTANA_PAUSA_PC_MIN * 60_000);
  const fallosPc = await db.unlockAttempt.count({
    where: {
      pcName,
      createdAt: { gte: desdeVentana },
      result: { in: [...RESULTADOS_QUE_CUENTAN_PC] },
    },
  });
  if (debePausarPc(fallosPc)) {
    const ultimo = await db.unlockAttempt.findFirst({
      where: { pcName },
      orderBy: { createdAt: "desc" },
      select: { result: true },
    });
    await recordAttempt({
      pcName,
      usernameTried,
      serialNumber,
      result: RESULTADO_PC_EN_PAUSA,
    });
    // El evento salta una sola vez por racha: al activarse.
    if (esActivacionPausa(ultimo?.result)) {
      await crearEventoIntentoFallido({
        pcName,
        usernameTried,
        serialNumber,
        driveLetter,
      });
    }
    return NextResponse.json(GENERIC_DENIED, { status: 401 });
  }

  const baseWhere = {
    pcName,
    status: "BLOCKED" as const,
    expiresAt: { gte: now },
  };
  // La autorización vale SOLO para el dispositivo que se está
  // desbloqueando: la identidad es el serial (la letra puede
  // cambiar o no existir). Antes, si el bloqueo exacto no
  // aparecía, se caía a «cualquier bloqueo activo de la PC» y la
  // contraseña podía autorizar contra el bloqueo de OTRO
  // dispositivo — incluido uno fuera de la whitelist apoyado en
  // el bloqueo de uno listado. Sin coincidencia exacta no hay
  // autorización posible.
  const pending = serialNumber
    ? await db.pendingUnlock.findFirst({
        where: { ...baseWhere, serialNumber },
        orderBy: { createdAt: "desc" },
      })
    : driveLetter
      ? await db.pendingUnlock.findFirst({
          where: { ...baseWhere, driveLetter },
          orderBy: { createdAt: "desc" },
        })
      : null;

  if (!pending) {
    await recordAttempt({
      pcName,
      usernameTried,
      serialNumber,
      result: "NO_PENDING",
    });
    return NextResponse.json(GENERIC_DENIED, { status: 401 });
  }

  const auditBase = {
    pendingId: pending.id,
    pcName,
    usernameTried,
    serialNumber: pending.serialNumber ?? serialNumber,
  };

  // Fuera de la whitelist no hay contraseña que valga (ni la del admin):
  // el dispositivo queda bloqueado, sin más. El compañero ni siquiera
  // muestra el formulario en este caso; esto es la defensa en el servidor.
  if (!pending.whitelisted) {
    await recordAttempt({ ...auditBase, result: "NOT_WHITELISTED" });
    return NextResponse.json(
      {
        authorized: false,
        message: "USB no listado en la lista blanca: será bloqueado.",
      },
      { status: 403 }
    );
  }

  // El snapshot no basta: `whitelisted` es la foto de la lista al
  // crearse el bloqueo, y si el dispositivo SALIÓ de la lista
  // después, el desbloqueo se deniega igual — manda la lista
  // blanca viva, no la foto. La lista se indexa por serial ya
  // normalizado (así se contrasta en el resto del panel); sin
  // serial en el bloqueo no hay contraste posible y se respeta
  // el snapshot, como hasta ahora.
  if (pending.serialNumber) {
    const enListaViva = await db.uSBWhitelist.findUnique({
      where: { serialNumber: normalizeSerial(pending.serialNumber) },
      select: { id: true },
    });
    if (!enListaViva) {
      await recordAttempt({ ...auditBase, result: "NOT_WHITELISTED" });
      return NextResponse.json(
        {
          authorized: false,
          message: "USB no listado en la lista blanca: será bloqueado.",
        },
        { status: 403 }
      );
    }
  }

  const user = usernameTried ? await findUser(usernameTried) : null;
  if (!user) {
    await simulatePasswordCheckDelay();
    await recordFailedAttemptWithEvent({
      ...auditBase,
      result: "BAD_PASSWORD",
      driveLetter,
      whitelisted: true,
    });
    return NextResponse.json(GENERIC_DENIED, { status: 401 });
  }

  if (user.lockedUntil && user.lockedUntil > now) {
    await recordFailedAttemptWithEvent({
      ...auditBase,
      userId: user.id,
      result: "LOCKED",
      driveLetter,
      whitelisted: true,
    });
    return NextResponse.json(GENERIC_DENIED, { status: 401 });
  }

  const { valid, needsRehash } = await verifyPassword(
    String(password),
    user.passwordHash
  );
  if (!valid) {
    await registerFailedAttempt(user, now);
    await recordFailedAttemptWithEvent({
      ...auditBase,
      userId: user.id,
      result: "BAD_PASSWORD",
      driveLetter,
      whitelisted: true,
    });
    return NextResponse.json(GENERIC_DENIED, { status: 401 });
  }

  // Propiedad: dueño de esta PC o admin (según el modo del equipo).
  const computer = await db.computer.findUnique({
    where: { name: pcName },
    select: { unlockMode: true },
  });
  const isAdmin = user.role === "ADMIN";
  const isOwner =
    user.computer?.name?.trim().toLowerCase() === pcName.trim().toLowerCase();
  const allowed =
    computer?.unlockMode === "ADMIN_ONLY" ? isAdmin : isAdmin || isOwner;

  if (!allowed) {
    await recordFailedAttemptWithEvent({
      ...auditBase,
      userId: user.id,
      result: "NOT_OWNER",
      driveLetter,
      whitelisted: true,
    });
    return NextResponse.json(GENERIC_DENIED, { status: 401 });
  }

  await registerSuccess(user, String(password), needsRehash);
  await db.pendingUnlock.update({
    where: { id: pending.id },
    data: {
      status: "UNLOCKED",
      unlockedById: user.id,
      unlockedAt: now,
    },
  });
  await recordAttempt({ ...auditBase, userId: user.id, result: "SUCCESS" });

  return NextResponse.json({
    authorized: true,
    message: "Dispositivo desbloqueado.",
    username: user.username,
    driveLetter: pending.driveLetter,
  });
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { username, password } = body ?? {};

    if (!username || !password) {
      return NextResponse.json(
        {
          authorized: false,
          message: "Debe proporcionar usuario y contraseña.",
        },
        { status: 400 }
      );
    }

    // Con pcName: verificación 2FA de desbloqueo de dispositivo.
    if (typeof body.pcName === "string" && body.pcName.trim()) {
      return handleDeviceUnlock(body, body.pcName.trim());
    }

    // Sin pcName: verificación de credenciales simple (comportamiento
    // original de esta ruta, sin cambios).
    const normalizedUsername = String(username).trim();
    if (!normalizedUsername) {
      return NextResponse.json(
        { authorized: false, message: "Usuario inválido." },
        { status: 400 }
      );
    }

    const user = await findUser(normalizedUsername);
    if (!user) {
      await simulatePasswordCheckDelay();
      return NextResponse.json(
        { authorized: false, message: "Credenciales incorrectas." },
        { status: 401 }
      );
    }

    const now = getCurrentDate();
    if (user.lockedUntil && user.lockedUntil > now) {
      const minutesLeft = Math.ceil(
        (user.lockedUntil.getTime() - now.getTime()) / 60000
      );
      return NextResponse.json(
        {
          authorized: false,
          message: `Cuenta bloqueada. Intente nuevamente en ${minutesLeft} minuto(s).`,
        },
        { status: 423 }
      );
    }

    const { valid, needsRehash } = await verifyPassword(
      password,
      user.passwordHash
    );
    if (!valid) {
      await registerFailedAttempt(user, now);
      return NextResponse.json(
        { authorized: false, message: "Credenciales incorrectas." },
        { status: 401 }
      );
    }

    await registerSuccess(user, password, needsRehash);
    return NextResponse.json({
      authorized: true,
      message: "Credenciales verificadas correctamente.",
      username: user.username,
    });
  } catch (error) {
    console.error("Error en /api/usb-auth:", error);
    return NextResponse.json(
      { authorized: false, message: "Error interno del servidor." },
      { status: 500 }
    );
  }
}
