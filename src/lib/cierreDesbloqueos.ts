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

export interface ResultadoBarridoDesbloqueos {
  retirados: number;
  expirados: number;
}

/**
 * Barrido de un equipo: lee sus desbloqueos UNLOCKED, clasifica
 * los que deben morir y los pasa a CLOSED. El updateMany repite
 * el status en el where: si entre la lectura y el cierre la fila
 * cambió (p. ej. el agente la cerró por pending-close), no se
 * pisa. Avisa por socket si cerró algo, para que la pestaña de
 * Desbloqueos se refresque en vivo.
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
  const cerrar = (ids: string[], closeReason: string) =>
    ids.length
      ? db.pendingUnlock.updateMany({
          where: { id: { in: ids }, status: "UNLOCKED" },
          data: { status: "CLOSED", closedAt: ahora, closeReason },
        })
      : Promise.resolve({ count: 0 });
  const [r, e] = await Promise.all([
    cerrar(retirados, "REMOVED"),
    cerrar(expirados, "EXPIRED"),
  ]);
  if (r.count + e.count > 0) broadcastUnlockChange();
  return { retirados: r.count, expirados: e.count };
}
