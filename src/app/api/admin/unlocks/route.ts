import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { readAppSettings } from "@/lib/appSettings";
import { barrerDesbloqueosSinSenal } from "@/lib/cierreDesbloqueos";
import { logError } from "@/lib/logger";

/**
 * GET /api/admin/unlocks?result=SUCCESS&pcName=PC-...
 * Fase 5: datos de la vista «Desbloqueos» — bloqueos en curso,
 * historial de intentos (auditoría del flujo 2FA y de la emergencia
 * sin red) y estado de silencio de los equipos (método 3). Solo
 * lectura: el admin mira; el flujo no se interviene desde aquí.
 */
export async function GET(req: NextRequest) {
  try {
    await requireAuth(req, { role: "admin" });

    const { searchParams } = new URL(req.url);
    const resultFilter = searchParams.get("result")?.trim() || null;
    const pcFilter = searchParams.get("pcName")?.trim() || null;

    const settings = await readAppSettings();

    // Barrido por ausencia de señal, antes de leer las filas:
    // un equipo apagado no reporta su connected-status, así que
    // sus desbloqueos abiertos no los cierra nadie por la vía
    // normal y la pestaña enseñaría bloqueos eternos de PCs
    // mudas. Aquí se cierran los de los equipos que superan el
    // umbral de silencio (con suelo de 10 minutos). Un fallo del
    // barrido no debe tumbar la lectura de la pestaña.
    try {
      await barrerDesbloqueosSinSenal(
        new Date(),
        Math.max(settings.silenceThresholdMinutes, 10) * 60 * 1000,
      );
    } catch (error) {
      logError("Error en el barrido por ausencia de señal", error);
    }

    const [blockedNow, activeUnlocked, history, attempts, computers] =
      await Promise.all([
        db.pendingUnlock.findMany({
          where: { status: "BLOCKED" },
          orderBy: { createdAt: "desc" },
          take: 100,
          include: { unlockedBy: { select: { username: true, role: true } } },
        }),
        db.pendingUnlock.findMany({
          where: { status: "UNLOCKED" },
          orderBy: { unlockedAt: "desc" },
          take: 50,
          include: { unlockedBy: { select: { username: true, role: true } } },
        }),
        // Historial de bloqueos: los ya cerrados (el dispositivo
        // se extrajo o el bloqueo expiró). Sin esto, un bloqueo
        // sin intentos de contraseña desaparecía de la vista al
        // desconectar, y su evidencia quedaba inalcanzable
        // aunque sigue guardada. Respeta el filtro por equipo,
        // como el historial de intentos.
        db.pendingUnlock.findMany({
          where: {
            status: "CLOSED",
            ...(pcFilter ? { pcName: { contains: pcFilter } } : {}),
          },
          orderBy: { closedAt: "desc" },
          take: 100,
          include: { unlockedBy: { select: { username: true, role: true } } },
        }),
        db.unlockAttempt.findMany({
          where: {
            ...(resultFilter ? { result: resultFilter } : {}),
            ...(pcFilter ? { pcName: { contains: pcFilter } } : {}),
          },
          orderBy: { createdAt: "desc" },
          take: 150,
          include: { user: { select: { username: true, role: true } } },
        }),
        db.computer.findMany({
          select: { id: true, name: true, ipAddress: true, lastSeen: true, isActive: true },
          orderBy: { name: "asc" },
        }),
      ]);

    // Captura de evidencia: qué bloqueos tienen foto del momento,
    // para que la vista enseñe el botón «Evidencia» solo en ellos.
    const idsBloqueos = [...blockedNow, ...activeUnlocked, ...history].map(
      (p) => p.id,
    );
    const conEvidencia = idsBloqueos.length
      ? await db.blockEvidence.findMany({
          where: { pendingUnlockId: { in: idsBloqueos } },
          select: { pendingUnlockId: true },
          distinct: ["pendingUnlockId"],
        })
      : [];
    const idsConEvidencia = new Set(conEvidencia.map((e) => e.pendingUnlockId));
    const marcarEvidencia = <T extends { id: string }>(filas: T[]) =>
      filas.map((f) => ({ ...f, hasEvidence: idsConEvidencia.has(f.id) }));

    // Método 3: silencio = sin señales desde hace más del umbral.
    // Si TODOS los equipos están en silencio, lo probable es que el
    // servidor estuviera caído, no que todos los agentes cayeran a la
    // vez: se marca como tal y no se acusa a ningún equipo.
    const thresholdMs = settings.silenceThresholdMinutes * 60 * 1000;
    const now = Date.now();
    const silenceComputers = computers.map((c) => {
      const lastSeenMs = c.lastSeen ? new Date(c.lastSeen).getTime() : null;
      const silent = lastSeenMs === null || now - lastSeenMs > thresholdMs;
      return {
        id: c.id,
        name: c.name,
        ipAddress: c.ipAddress,
        lastSeen: c.lastSeen,
        silent,
        silentSince: silent ? c.lastSeen : null,
      };
    });
    const freshest = silenceComputers.reduce<number | null>((acc, c) => {
      const t = c.lastSeen ? new Date(c.lastSeen).getTime() : null;
      return t !== null && (acc === null || t > acc) ? t : acc;
    }, null);
    const serverLikelyDown =
      silenceComputers.length > 0 &&
      silenceComputers.every((c) => c.silent) &&
      (freshest === null || now - freshest > thresholdMs);

    return NextResponse.json({
      ok: true,
      blockedNow: marcarEvidencia(blockedNow),
      activeUnlocked: marcarEvidencia(activeUnlocked),
      history: marcarEvidencia(history),
      attempts: attempts.map((a) => ({
        ...a,
        // Destacar en la vista los desbloqueos hechos con cuenta admin.
        adminUnlock:
          (a.result === "SUCCESS" || a.result === "OFFLINE_OK") &&
          a.user?.role?.toLowerCase() === "admin",
      })),
      silence: {
        thresholdMinutes: settings.silenceThresholdMinutes,
        serverLikelyDown,
        computers: silenceComputers,
      },
    });
  } catch (error: any) {
    if (error?.message === "UNAUTHORIZED" || error?.message === "FORBIDDEN") {
      return NextResponse.json({ error: "No autorizado" }, { status: 401 });
    }
    logError("Error en /api/admin/unlocks", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
