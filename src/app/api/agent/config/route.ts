import { NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import { requireAgentAuth } from "@/lib/agentAuth";
import { booleanosParaAgente, readAppSettings } from "@/lib/appSettings";
import { registrarContactoAgente } from "@/lib/agentDebug";
import { logError } from "@/lib/logger";
import { db } from "@/lib/db";
import {
  asegurarOrdenActualizacion,
  canceladaServible,
  ESTADO_ORDEN,
  ESTADOS_ORDEN_ACTIVA,
  TIPO_ORDEN_DESINSTALAR,
} from "@/lib/agentCommands";
import { getCurrentDate } from "@/lib/time";

/**
 * GET /api/agent/config
 * El agente pide sus ajustes al arrancar y periódicamente, en vez de
 * depender solo del empuje (POST /api/settings → :5001/config), que
 * no llega si el equipo está apagado cuando se guarda el cambio.
 * Devuelve únicamente los ajustes que el agente aplica en local:
 * la espera de red al arranque, el bloqueo de sesión al conectar
 * y el apagado ante un dispositivo fuera de la lista blanca.
 */
export async function GET(req: Request) {
  try {
    const serviceAuth = await requireAgentAuth(req);

    const settings = await readAppSettings();
    let startupNetworkDelay = 15;
    try {
      const raw = await fs.readFile(
        path.join(process.cwd(), "config", "app_settings.json"),
        "utf-8"
      );
      const parsed = JSON.parse(raw);
      if (typeof parsed.startup_network_delay === "number") {
        startupNetworkDelay = parsed.startup_network_delay;
      }
    } catch {
      // Sin archivo: el valor por defecto manda.
    }

    registrarContactoAgente(null, "/api/agent/config", 200);
    // Sello de «ajustes pedidos»: Equipos enseña hace cuánto
    // vino este agente a por su configuración. Con freno de
    // 30 s: en plena cuenta atrás de apagado el agente pide
    // cada 5 s y no hace falta escribir en la base cada vez.
    if (serviceAuth.computerId) {
      const hace30s = new Date(Date.now() - 30_000);
      await db.computer
        .updateMany({
          where: {
            id: serviceAuth.computerId,
            OR: [{ lastConfigAt: null }, { lastConfigAt: { lt: hace30s } }],
          },
          data: { lastConfigAt: new Date() },
        })
        .catch(() => null);
    }
    // La cuenta atrás se sirve siempre acotada: ni un valor
    // editado a mano en el JSON puede armar un apagado inmediato
    // ni uno de horas.
    const shutdownCountdownSeconds = Math.min(
      600,
      Math.max(10, Number(settings.shutdownCountdownSeconds) || 60),
    );
    // Canal de órdenes: si la credencial es el token de un equipo,
    // la respuesta lleva sus órdenes activas y las que estaban en
    // ESPERA quedan marcadas ENTREGADA con su fecha. Las EN_CURSO
    // se siguen sirviendo: tras el reinicio que trae una
    // actualización, el agente las concilia (confirma HECHA si ya
    // corre la versión objetivo; si no, reintenta hasta el tope).
    let comandos: Array<{
      id: string;
      tipo: string;
      estado: string;
      versionObjetivo: string | null;
      intentos: number;
    }> = [];
    if (serviceAuth.computerId) {
      // Actualización automática: si el ajuste está encendido y
      // el paquete del panel es más nuevo que lo que corre este
      // equipo, la orden nace aquí mismo y sale en esta misma
      // respuesta, sin que nadie pulse nada en Equipos.
      if (settings.agentAutoUpdate === true) {
        const equipo = await db.computer.findUnique({
          where: { id: serviceAuth.computerId },
          select: { agentVersion: true },
        });
        if (equipo) {
          await asegurarOrdenActualizacion(
            serviceAuth.computerId,
            equipo.agentVersion,
            {
              automatica: true,
              tamanoOleada: Number(settings.agentUpdateWaveSize) || 3,
            },
          );
        }
      }
      // Las órdenes «desinstalar» no se sirven: la
      // desinstalación remota está retirada (2026-11-16) y una
      // orden viva de antes no debe llegar nunca al agente.
      const activas = await db.agentCommand.findMany({
        where: {
          computerId: serviceAuth.computerId,
          status: { in: ESTADOS_ORDEN_ACTIVA },
          type: { not: TIPO_ORDEN_DESINSTALAR },
        },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          type: true,
          status: true,
          targetVersion: true,
          targetSha256: true,
          attempts: true,
        },
      });
      const enEspera = activas
        .filter((c) => c.status === ESTADO_ORDEN.ESPERA)
        .map((c) => c.id);
      if (enEspera.length > 0) {
        await db.agentCommand.updateMany({
          where: { id: { in: enEspera } },
          data: {
            status: ESTADO_ORDEN.ENTREGADA,
            deliveredAt: getCurrentDate(),
          },
        });
      }
      // Las canceladas hace poco también viajan, marcadas: si el
      // agente está ejecutando esa orden, la abandona en su
      // siguiente punto de control; si nunca la empezó, ya no
      // está en las activas y ni la ve.
      const canceladas = await db.agentCommand.findMany({
        where: {
          computerId: serviceAuth.computerId,
          status: ESTADO_ORDEN.CANCELADA,
          type: { not: TIPO_ORDEN_DESINSTALAR },
        },
        orderBy: { finishedAt: "desc" },
        take: 5,
        select: {
          id: true,
          type: true,
          status: true,
          targetVersion: true,
          targetSha256: true,
          attempts: true,
          finishedAt: true,
        },
      });
      const ahoraConfig = getCurrentDate();
      for (const c of canceladas) {
        if (canceladaServible(c.finishedAt, ahoraConfig)) {
          activas.push(c);
        }
      }
      comandos = activas.map((c) => ({
        id: c.id,
        tipo: c.type,
        estado:
          c.status === ESTADO_ORDEN.ESPERA
            ? ESTADO_ORDEN.ENTREGADA
            : c.status,
        versionObjetivo: c.targetVersion,
        // El agente declara shaObjetivo en su DTO y la columna
        // se selecciona arriba: sin esta línea el hash de la
        // orden nunca salía del panel.
        shaObjetivo: c.targetSha256,
        intentos: c.attempts,
      }));
    }

    // El agente sigue recibiendo los dos booleanos de siempre,
    // derivados del selector único del panel: su formato no
    // cambia y no necesita actualización para este ajuste.
    const respuestaAgente = booleanosParaAgente(
      settings.nonWhitelistedAction,
    );
    const res = NextResponse.json({
      ok: true,
      startupNetworkDelay,
      lockSessionOnInsert: respuestaAgente.lockSessionOnInsert,
      shutdownOnNonWhitelisted: respuestaAgente.shutdownOnNonWhitelisted,
      shutdownEscalationEnabled: settings.shutdownEscalationEnabled,
      shutdownCountdownSeconds,
      captureEvidenceOnNonWhitelisted:
        settings.captureEvidenceOnNonWhitelisted,
      comandos,
    });
    res.headers.set("Cache-Control", "no-store");
    return res;
  } catch (error: any) {
    if (error?.message === "UNAUTHORIZED") {
      registrarContactoAgente(null, "/api/agent/config", 401);
      return NextResponse.json(
        { ok: false, error: "No autorizado" },
        { status: 401 }
      );
    }
    logError("Error en agent/config", error);
    return NextResponse.json(
      { ok: false, error: error.message },
      { status: 500 }
    );
  }
}
