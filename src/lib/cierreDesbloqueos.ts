import { db } from "@/lib/db";
import { broadcastUnlockChange } from "@/lib/socket";

// ─── Cierre de desbloqueos que quedaron «En uso» ─────────────
// Un PendingUnlock en UNLOCKED solo se cerraba si el agente pedía
// el pending-close tras su ventana anti-parpadeo; si ese aviso se
// perdía (extracción durante el parpadeo, reinicio del servicio,
// caída de red), la fila quedaba UNLOCKED para siempre: la pestaña
// de Desbloqueos la enseñaba «En uso» eternamente y, lo peor, el
// permiso seguía vivo en los papeles del panel. Este barrido es la
// red del lado del panel: aprovecha el conjunto vivo de USB que el
// agente reporta en cada connected-status para cerrar lo que ya
// no está enchufado, y de paso lo que caducó.

/**
 * Holgura tras conceder un desbloqueo antes de que el barrido
 * pueda cerrarlo por extracción: el agente puede estar aún
 * aplicándolo cuando llega un latido con el conjunto anterior.
 */
export const GRACIA_DESBLOQUEO_MS = 2 * 60 * 1000;

export interface FilaDesbloqueoAbierta {
  id: string;
  serialNumber: string | null;
  unlockedAt: Date | null;
  expiresAt: Date;
}

export interface CierresDesbloqueo {
  /** Ids a cerrar como REMOVED: el dispositivo ya no está conectado. */
  retirados: string[];
  /** Ids a cerrar como EXPIRED: la validez del bloqueo venció. */
  expirados: string[];
}

/**
 * La pieza pura del barrido: decide qué desbloqueos UNLOCKED de un
 * equipo deben cerrarse. `serialesVivos` es el conjunto de seriales
 * que el agente reporta conectados AHORA; si es null, el reporte
 * no trae seriales utilizables (hay dispositivos pero ninguno se
 * dejó identificar) y por la vía de la extracción no se cierra
 * nada — la caducidad sí se aplica, porque solo depende del reloj.
 */
export function clasificarCierresDesbloqueo(
  filas: FilaDesbloqueoAbierta[],
  serialesVivos: ReadonlySet<string> | null,
  ahora: Date,
): CierresDesbloqueo {
  const corteGracia = ahora.getTime() - GRACIA_DESBLOQUEO_MS;
  const retirados: string[] = [];
  const expirados: string[] = [];
  for (const fila of filas) {
    // La caducidad manda: vencida la validez, el permiso murió
    // aunque el dispositivo siga enchufado.
    if (fila.expiresAt.getTime() <= ahora.getTime()) {
      expirados.push(fila.id);
      continue;
    }
    if (serialesVivos === null) continue;
    // Sin serial no hay forma de probar que ESE dispositivo se
    // fue; ante la duda, no se cierra por extracción.
    const serial = fila.serialNumber?.trim();
    if (!serial || serialesVivos.has(serial)) continue;
    // Gracia: un desbloqueo recién concedido (o sin marca de
    // tiempo, que sería anómalo) no se cierra por un latido que
    // pudo salir antes de que el agente aplicara el permiso.
    if (!fila.unlockedAt || fila.unlockedAt.getTime() > corteGracia) {
      continue;
    }
    retirados.push(fila.id);
  }
  return { retirados, expirados };
}

/**
 * Cierra filas concretas con un motivo. El updateMany repite el
 * status esperado en el where: si entre la lectura y el cierre
 * la fila cambió (p. ej. el agente la cerró por pending-close),
 * no se pisa. Devuelve cuántas cerró de verdad.
 */
async function cerrarFilas(
  ids: string[],
  statusEsperado: "BLOCKED" | "UNLOCKED",
  closeReason: string,
  ahora: Date,
): Promise<number> {
  if (!ids.length) return 0;
  const { count } = await db.pendingUnlock.updateMany({
    where: { id: { in: ids }, status: statusEsperado },
    data: { status: "CLOSED", closedAt: ahora, closeReason },
  });
  return count;
}

export interface ResultadoBarridoDesbloqueos {
  retirados: number;
  expirados: number;
  /** Bloqueos BLOCKED del equipo cerrados por caducidad. */
  bloqueosCaducados: number;
}

/**
 * Barrido de un equipo: lee sus desbloqueos UNLOCKED, clasifica
 * los que deben morir y los pasa a CLOSED. Avisa por socket si
 * cerró algo, para que la pestaña de Desbloqueos se refresque en
 * vivo. De paso cierra los BLOCKED caducados del equipo: nadie
 * los desbloqueó y su cierre normal es el pending-close del
 * agente al extraer, pero la caducidad no depende de ese aviso —
 * vencida la validez, la fila es un bloqueo fantasma en la
 * pestaña aunque el agente nunca vuelva a decir nada.
 */
export async function barrerDesbloqueosDeEquipo(
  pcName: string,
  serialesVivos: ReadonlySet<string> | null,
  ahora: Date,
): Promise<ResultadoBarridoDesbloqueos> {
  const filas = await db.pendingUnlock.findMany({
    where: { pcName, status: "UNLOCKED" },
    select: {
      id: true,
      serialNumber: true,
      unlockedAt: true,
      expiresAt: true,
    },
  });
  const { retirados, expirados } = clasificarCierresDesbloqueo(
    filas,
    serialesVivos,
    ahora,
  );
  const bloqueos = await db.pendingUnlock.findMany({
    where: { pcName, status: "BLOCKED" },
    select: { id: true, expiresAt: true },
  });
  const bloqueosCaducados = bloqueos
    .filter((f) => f.expiresAt.getTime() <= ahora.getTime())
    .map((f) => f.id);
  const [r, e, b] = await Promise.all([
    cerrarFilas(retirados, "UNLOCKED", "REMOVED", ahora),
    cerrarFilas(expirados, "UNLOCKED", "EXPIRED", ahora),
    cerrarFilas(bloqueosCaducados, "BLOCKED", "EXPIRED", ahora),
  ]);
  if (r + e + b > 0) broadcastUnlockChange();
  return { retirados: r, expirados: e, bloqueosCaducados: b };
}

// ─── Barrido por ausencia de señal ───────────────────────────
// El barrido anterior corre cuando el agente de ESE equipo
// reporta su connected-status. Un equipo apagado no reporta:
// sus filas abiertas (BLOCKED y UNLOCKED) se quedaban abiertas
// para siempre, enseñando bloqueos y «En uso» de PCs que llevan
// horas o días apagadas. Este barrido es la red del panel para
// ese caso: si el equipo lleva sin dar señales más del umbral,
// sus filas abiertas se cierran — por caducidad (EXPIRED) si la
// validez ya venció, y si no, con el motivo OFFLINE.
//
// Cerrar es seguro aunque el equipo vuelva: la fila del panel
// no hace cumplir nada en la PC (el agente bloquea por su
// cuenta) y, al arrancar, el agente re-registra en el panel los
// bloqueos que sigan vivos (RegistrarEnPanelAsync), recreando
// la fila que haga falta.

/**
 * Suelo del umbral para dar a un equipo por mudo: por debajo de
 * 10 minutos, un parpadeo de red o un reinicio del panel podría
 * cerrar filas de equipos que están encendidos.
 */
export const SUELO_SIN_SENAL_MS = 10 * 60 * 1000;

export interface CierresSinSenal {
  /** Ids a cerrar como EXPIRED: la validez ya había vencido. */
  expirados: string[];
  /** Ids a cerrar como OFFLINE: el equipo lleva mudo el umbral. */
  sinSenal: string[];
}

/**
 * La pieza pura del barrido por ausencia: para las filas
 * abiertas de un equipo mudo, el motivo es la caducidad si la
 * validez ya pasó, y la ausencia de señal en caso contrario.
 */
export function clasificarCierresSinSenal(
  filas: { id: string; expiresAt: Date }[],
  ahora: Date,
): CierresSinSenal {
  const expirados: string[] = [];
  const sinSenal: string[] = [];
  for (const fila of filas) {
    if (fila.expiresAt.getTime() <= ahora.getTime()) {
      expirados.push(fila.id);
    } else {
      sinSenal.push(fila.id);
    }
  }
  return { expirados, sinSenal };
}

export interface ResultadoBarridoSinSenal {
  /** Equipos que superaban el umbral sin dar señales. */
  equipos: number;
  expirados: number;
  sinSenal: number;
}

/**
 * Cierra las filas abiertas (BLOCKED y UNLOCKED) de los equipos
 * cuyo lastSeen supere el umbral de silencio (con el suelo de
 * SUELO_SIN_SENAL_MS). Un equipo que nunca dio señales cuenta
 * como mudo, igual que en el cálculo de silencio de la pestaña.
 * Avisa por socket si cerró algo.
 */
export async function barrerDesbloqueosSinSenal(
  ahora: Date,
  umbralMs: number,
): Promise<ResultadoBarridoSinSenal> {
  const corte = ahora.getTime() - Math.max(umbralMs, SUELO_SIN_SENAL_MS);
  const equipos = await db.computer.findMany({
    select: { name: true, lastSeen: true },
  });
  const mudos = equipos.filter(
    (c) => c.lastSeen == null || new Date(c.lastSeen).getTime() <= corte,
  );
  let expirados = 0;
  let sinSenal = 0;
  for (const equipo of mudos) {
    const filas = await db.pendingUnlock.findMany({
      where: {
        // Las filas guardan el nombre tal como lo reporta el
        // agente y el equipo puede constar con otra capitalización:
        // la comparación no distingue mayúsculas.
        pcName: { equals: equipo.name, mode: "insensitive" },
        status: { in: ["BLOCKED", "UNLOCKED"] },
      },
      select: { id: true, status: true, expiresAt: true },
    });
    if (!filas.length) continue;
    const clasif = clasificarCierresSinSenal(filas, ahora);
    const porMotivo = (ids: string[], status: "BLOCKED" | "UNLOCKED") =>
      filas
        .filter((f) => f.status === status && ids.includes(f.id))
        .map((f) => f.id);
    for (const status of ["BLOCKED", "UNLOCKED"] as const) {
      expirados += await cerrarFilas(
        porMotivo(clasif.expirados, status),
        status,
        "EXPIRED",
        ahora,
      );
      sinSenal += await cerrarFilas(
        porMotivo(clasif.sinSenal, status),
        status,
        "OFFLINE",
        ahora,
      );
    }
  }
  if (expirados + sinSenal > 0) broadcastUnlockChange();
  return { equipos: mudos.length, expirados, sinSenal };
}
