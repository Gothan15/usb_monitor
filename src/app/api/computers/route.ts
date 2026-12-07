import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { logError } from "@/lib/logger";
import { readAppSettings } from "@/lib/appSettings";
import { leerPresencias } from "@/lib/agentPresence";
import { getCurrentDate } from "@/lib/time";
import { manifiestoPaquete } from "@/lib/paqueteAgente";
import { necesitaActualizacion } from "@/lib/versionesAgente";
import { normalizeComputerName } from "@/lib/utils";
import {
  EVENTOS_APAGADO,
  resolverApagadoEnCurso,
} from "@/lib/eventosUsb";
import {
  ESTADOS_ORDEN_ACTIVA,
  TIPO_ORDEN_REINICIAR,
  reinicioEnCurso,
} from "@/lib/agentCommands";

export async function GET(req: Request) {
  try {
    await requireAuth(req, { role: "admin", enforceCsrf: false });
    // Todos los equipos salen en la lista: la desinstalación
    // remota está retirada, así que ya no hay equipos «borrados
    // a la espera» de que su agente confirme nada.
    const computers = await db.computer.findMany({
      orderBy: { lastSeen: "desc" },
    });

    // UNA sola verdad para «¿está activo el servicio en esta PC?»:
    // el agente ES el servicio, así que el servicio está activo si
    // el agente ha dado señal hace poco (latido cada 30 s; umbral =
    // el del método 3, silenceThresholdMinutes, mín. 2 min).
    // Antes convivían dos datos: isActive (lo alimenta el latido,
    // funcionaba) y serviceRunning (solo lo escribían el escáner,
    // la instalación remota y una sonda a http://<ip>:5001/health
    // que nunca puede responder: el agente escucha solo en
    // 127.0.0.1 y su ruta es /estado, no /health). Resultado: la
    // pestaña Equipos enseñaba «Servicio: Sin respuesta» en PCs
    // con el servicio en marcha, y el botón de ver USB salía
    // deshabilitado. Aquí ambos campos se derivan de la señal.
    const settings = await readAppSettings();
    const umbralMs =
      Math.max(2, settings.silenceThresholdMinutes || 5) * 60_000;
    const ahora = getCurrentDate().getTime();

    // Versión del paquete que sirve el panel: contra ella se
    // sabe si el agente de cada equipo (agentVersion, la que el
    // ping guarda desde la fase B) va por detrás y necesita
    // actualizarse por el canal.
    const manifiesto = await manifiestoPaquete();
    const versionPaquete = manifiesto?.version ?? null;

    // Cuántos USB tiene conectados cada equipo AHORA, con la
    // misma regla de frescura que la hoja de «Ver USB»
    // (isConnected y lastSeen dentro del umbral): el distintivo
    // de Equipos enseña el número sin abrir la hoja y nunca
    // cuenta filas viejas que la hoja ya no enseñaría. Las
    // conexiones se guardan con el nombre normalizado.
    const senalReciente = new Date(ahora - umbralMs);
    const conteosUsb = await db.uSBConnection.groupBy({
      by: ["pcName"],
      where: { isConnected: true, lastSeen: { gte: senalReciente } },
      _count: { _all: true },
    });
    const usbPorPc = new Map(
      conteosUsb.map((c) => [c.pcName, c._count._all]),
    );

    // Presencia en Redis (la refresca el latido del agente y expira
    // con este mismo umbral): una señal viva más, leída de una vez
    // para todos los equipos. Si Redis no responde, leerPresencias
    // devuelve null y manda solo el lastSeen de la BD, como siempre.
    // Se combina con OR y nunca resta: un Redis vacío o recién
    // reiniciado no puede marcar como apagado un equipo que está
    // dando señales por la BD; sus claves vuelven en el siguiente
    // latido (≤30 s).
    const presencias = await leerPresencias(computers.map((c) => c.id));

    // ¿Hay un reinicio del servicio en curso en el equipo? Se
    // deriva de sus órdenes «reiniciar» vivas, leídas de una
    // vez para todos: Equipos enseña el botón con la ruleta
    // mientras dure.
    const ordenesReinicio = await db.agentCommand.findMany({
      where: {
        computerId: { in: computers.map((c) => c.id) },
        type: TIPO_ORDEN_REINICIAR,
        status: { in: ESTADOS_ORDEN_ACTIVA },
      },
      select: { computerId: true, type: true, status: true },
    });
    const reinicioPorEquipo = new Map<string, { type: string; status: string }[]>();
    for (const o of ordenesReinicio) {
      const lista = reinicioPorEquipo.get(o.computerId) ?? [];
      lista.push(o);
      reinicioPorEquipo.set(o.computerId, lista);
    }

    // La cuenta atrás de apagado que se sirve al agente, con la
    // misma cota que aplica la ruta de configuración (10–600 s):
    // es el plazo tras el cual una cuenta armada ya tuvo que
    // vencer, y la resolución de abajo lo usa como reloj.
    const cuentaAtrasSegundos = Math.min(
      600,
      Math.max(10, Number(settings.shutdownCountdownSeconds) || 60),
    );

    // ¿Hay una cuenta atrás de apagado corriendo en el equipo?
    // Mirar solo el último evento de la familia dejaba el
    // distintivo eterno: cuando la cuenta vence, la PC se apaga
    // y ningún evento la cierra. Se trae, por equipo, el último
    // evento de la familia CON su hora y los últimos
    // SERVICE_START / SERVICE_STOP: la señal del servicio es la
    // que resuelve el desenlace (ver resolverApagadoEnCurso).
    // Los eventos se guardan con el nombre normalizado, igual
    // que las conexiones USB de arriba.
    const eventosSenal = await db.uSBEvent.findMany({
      where: {
        pcName: { in: computers.map((c) => normalizeComputerName(c.name)) },
        event: { in: [...EVENTOS_APAGADO, "SERVICE_START", "SERVICE_STOP"] },
      },
      orderBy: { timestamp: "desc" },
      take: 2000,
      select: { pcName: true, event: true, timestamp: true },
    });
    const ultimoApagadoPorPc = new Map<
      string,
      { evento: string; timestamp: Date }
    >();
    const ultimoInicioPorPc = new Map<string, Date>();
    const ultimaParadaPorPc = new Map<string, Date>();
    for (const e of eventosSenal) {
      if ((EVENTOS_APAGADO as readonly string[]).includes(e.event)) {
        if (!ultimoApagadoPorPc.has(e.pcName)) {
          ultimoApagadoPorPc.set(e.pcName, {
            evento: e.event,
            timestamp: e.timestamp,
          });
        }
      } else if (e.event === "SERVICE_START") {
        if (!ultimoInicioPorPc.has(e.pcName)) {
          ultimoInicioPorPc.set(e.pcName, e.timestamp);
        }
      } else if (e.event === "SERVICE_STOP") {
        if (!ultimaParadaPorPc.has(e.pcName)) {
          ultimaParadaPorPc.set(e.pcName, e.timestamp);
        }
      }
    }

    const conEstadoReal = computers.map((computer) => {
      const activo =
        (computer.lastSeen != null &&
          ahora - new Date(computer.lastSeen).getTime() <= umbralMs) ||
        presencias?.get(computer.id) === true;
      const nombreNormalizado = normalizeComputerName(computer.name);
      const ultimoApagado = ultimoApagadoPorPc.get(nombreNormalizado);
      const estadoApagado = resolverApagadoEnCurso({
        ultimoEvento: ultimoApagado?.evento ?? null,
        ultimoEventoEn: ultimoApagado?.timestamp ?? null,
        servicioIniciadoEn: ultimoInicioPorPc.get(nombreNormalizado) ?? null,
        servicioDetenidoEn: ultimaParadaPorPc.get(nombreNormalizado) ?? null,
        activo,
        cuentaAtrasSegundos,
        umbralSilencioMs: umbralMs,
        ahoraMs: ahora,
      });
      return {
        ...computer,
        isActive: activo,
        serviceRunning: activo,
        usbConectados:
          usbPorPc.get(normalizeComputerName(computer.name)) ?? 0,
        apagadoEnCurso: estadoApagado.enCurso,
        apagadaTrasCuentaAtras: estadoApagado.apagadaTrasCuentaAtras,
        reinicioEnCurso: reinicioEnCurso(
          reinicioPorEquipo.get(computer.id) ?? [],
        ),
        versionPaquete,
        actualizacionDisponible: necesitaActualizacion(
          computer.agentVersion,
          versionPaquete,
        ),
      };
    });

    return NextResponse.json(conEstadoReal);
  } catch (error) {
    if ((error as any)?.message === "UNAUTHORIZED")
      return NextResponse.json({ error: "No autorizado" }, { status: 401 });
    if ((error as any)?.message === "FORBIDDEN")
      return NextResponse.json({ error: "Acceso denegado" }, { status: 403 });
    logError("Error al obtener computadoras", error);
    return NextResponse.json(
      { error: "Error interno del servidor" },
      { status: 500 }
    );
  }
}

function sanitizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) seen.add(item.trim());
    if (seen.size >= 500) break;
  }
  return [...seen];
}

export async function DELETE(req: Request) {
  try {
    await requireAuth(req, { role: "admin" });
    const body = await req.json().catch(() => null);
    const ids = sanitizeIds((body as any)?.ids);
    if (!ids.length) {
      return NextResponse.json(
        { ok: false, error: "Selecciona al menos un equipo" },
        { status: 400 }
      );
    }
    const existing = await db.computer.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const found = existing.map((c) => c.id);
    if (found.length) {
      // Mismo criterio que el borrado individual: los usuarios del
      // equipo quedan desvinculados, no borrados.
      await db.$transaction([
        db.user.updateMany({
          where: { computerId: { in: found } },
          data: { computerId: null },
        }),
        db.computer.deleteMany({ where: { id: { in: found } } }),
      ]);
    }
    return NextResponse.json({
      ok: true,
      deleted: found.length,
      notFound: ids.filter((id) => !found.includes(id)),
    });
  } catch (error) {
    if ((error as any)?.message === "UNAUTHORIZED") {
      return NextResponse.json({ error: "No autorizado" }, { status: 401 });
    }
    if ((error as any)?.message === "FORBIDDEN") {
      return NextResponse.json({ error: "Acceso denegado" }, { status: 403 });
    }
    logError("Error al eliminar computadoras por lotes", error);
    return NextResponse.json(
      { ok: false, error: "Error interno del servidor" },
      { status: 500 }
    );
  }
}
