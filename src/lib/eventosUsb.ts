/**
 * Etiquetas en español para los códigos de evento que manda el
 * agente. Los códigos se guardan en inglés en la base de datos
 * (CONNECTED, BLOCKED…) y el panel los pintaba tal cual: la
 * traducción vive aquí, al presentar, sin tocar lo ya guardado.
 */
const ETIQUETAS_EVENTO: Record<string, string> = {
  CONNECTED: "Conectado",
  DISCONNECTED: "Desconectado",
  BLOCKED: "Bloqueado",
  UNLOCKED: "Desbloqueado",
  UNLOCK_ATTEMPT_FAILED: "Intento de desbloqueo fallido",
  BLOCK_REAPPLIED: "Bloqueo reaplicado",
  UNLOCK_RELEASE_FAILED: "Fallo al liberar",
  EMERGENCY_UNLOCK: "Desbloqueo de emergencia",
  SERVICE_START: "Servicio iniciado",
  SERVICE_STOP: "Servicio detenido",
  SHUTDOWN_ARMED: "Apagado programado",
  SHUTDOWN_CANCELLED: "Apagado cancelado",
  SHUTDOWN_RECOVERED: "Apagado recuperado",
  SHUTDOWN_ORPHANED: "Apagado sin el agente",
  ESCALATION_WARNING: "Escalera: aviso",
  ESCALATION_LOCK: "Escalera: sesión bloqueada",
  // No lo manda el agente: lo deja el propio panel cuando una
  // cuenta queda bloqueada por intentos fallidos de inicio de
  // sesión (la fila lleva el panel como equipo, la IP de quien
  // lo intentó y la cuenta como usuario).
  LOGIN_BLOCKED: "Cuenta bloqueada (inicio de sesión)",
};

/** La familia de eventos que abre o cierra una cuenta atrás de apagado. */
export const EVENTOS_APAGADO = [
  "SHUTDOWN_ARMED",
  "SHUTDOWN_RECOVERED",
  "SHUTDOWN_CANCELLED",
  "SHUTDOWN_ORPHANED",
] as const;

/**
 * ¿Sigue en curso la cuenta atrás de un equipo, según su
 * ÚLTIMO evento de la familia del apagado? La arma o la
 * recupera → en curso; la cancela o quedó huérfana → no. Sin
 * evento conocido, no.
 */
export function apagadoEnCursoDesdeEvento(
  ultimoEvento: string | null | undefined,
): boolean {
  const codigo = (ultimoEvento ?? "").trim().toUpperCase();
  return codigo === "SHUTDOWN_ARMED" || codigo === "SHUTDOWN_RECOVERED";
}

/** Las señales que la ruta de Equipos cruza para resolver una cuenta atrás. */
export interface DatosApagadoEquipo {
  /** Último evento de la familia del apagado y cuándo ocurrió. */
  ultimoEvento: string | null;
  ultimoEventoEn: Date | null;
  /** Últimos SERVICE_START / SERVICE_STOP del equipo, si los hay. */
  servicioIniciadoEn: Date | null;
  servicioDetenidoEn: Date | null;
  /** ¿El equipo está activo? (señal reciente o presencia viva). */
  activo: boolean;
  /** La cuenta atrás servida al agente, ya acotada a 10–600 s. */
  cuentaAtrasSegundos: number;
  /** El umbral de silencio de la ruta, en ms. */
  umbralSilencioMs: number;
  /** El instante de la lectura, en ms. */
  ahoraMs: number;
}

export interface EstadoApagadoEquipo {
  enCurso: boolean;
  /**
   * La cuenta se resolvió porque el equipo se apagó (parada del
   * servicio sin arranque posterior, o plazo vencido sin señal):
   * la fila puede pintarse como equipo apagado, no como cuenta
   * en curso.
   */
  apagadaTrasCuentaAtras: boolean;
}

/**
 * ¿Sigue en curso la cuenta atrás de un equipo? Mirar solo el
 * último evento de la familia dejaba el distintivo «Apagado en
 * curso» eterno: cuando la cuenta llega a su fin, la PC se apaga
 * y nunca llega un evento que la cierre. La resolución cruza el
 * armado con la señal del servicio — el agente ES el servicio,
 * así que su parada sin arranque posterior ES el apagado — y,
 * de red, con el reloj y la actividad del equipo:
 *
 * a) SERVICE_STOP posterior al armado y ningún SERVICE_START
 *    posterior a esa parada → la PC se apagó.
 * b) SERVICE_START posterior al armado → la PC volvió a
 *    encender (la cuenta, si acaso, la resuelve el propio
 *    agente al reconciliar: RECOVERED u ORPHANED).
 * c) Plazo de la cuenta vencido y el equipo sin señal → se da
 *    por apagada (cubre la muerte sin despedida: corte de luz,
 *    red caída antes de que el STOP pudiera salir).
 * d) Plazo + umbral de silencio vencidos y el equipo sigue
 *    activo → la cuenta ya no puede existir en Windows (fue
 *    abortada fuera del agente, p. ej. un `shutdown /a` manual,
 *    que ningún evento registra): se resuelve sin marcarla
 *    como apagada.
 *
 * Si el último evento de la familia no arma ni recupera, no hay
 * cuenta (como siempre). Sin la hora del armado no se puede
 * probar ningún desenlace y se deja en curso, como hasta ahora.
 */
export function resolverApagadoEnCurso(
  datos: DatosApagadoEquipo,
): EstadoApagadoEquipo {
  const sinCuenta: EstadoApagadoEquipo = {
    enCurso: false,
    apagadaTrasCuentaAtras: false,
  };
  if (!apagadoEnCursoDesdeEvento(datos.ultimoEvento)) return sinCuenta;
  if (!datos.ultimoEventoEn) {
    return { enCurso: true, apagadaTrasCuentaAtras: false };
  }
  const armadoMs = datos.ultimoEventoEn.getTime();
  const inicioMs = datos.servicioIniciadoEn?.getTime() ?? null;
  const paradaMs = datos.servicioDetenidoEn?.getTime() ?? null;

  // a) Parada del servicio tras armar, sin arranque posterior.
  if (paradaMs !== null && paradaMs > armadoMs) {
    if (inicioMs === null || inicioMs <= paradaMs) {
      return { enCurso: false, apagadaTrasCuentaAtras: true };
    }
  }
  // b) Arranque posterior al armado: la PC volvió a encender.
  if (inicioMs !== null && inicioMs > armadoMs) return sinCuenta;

  const plazoMs = armadoMs + datos.cuentaAtrasSegundos * 1000;
  // c) Plazo vencido y el equipo no da señales: se apagó.
  if (datos.ahoraMs > plazoMs && !datos.activo) {
    return { enCurso: false, apagadaTrasCuentaAtras: true };
  }
  // d) Plazo y umbral vencidos con el equipo vivo: la cuenta ya
  // no puede existir, aunque nadie la cancelara por el agente.
  if (datos.ahoraMs > plazoMs + datos.umbralSilencioMs && datos.activo) {
    return sinCuenta;
  }
  return { enCurso: true, apagadaTrasCuentaAtras: false };
}

export function etiquetaEventoUsb(codigo: string | null | undefined): string {
  if (!codigo) return "Evento";
  return ETIQUETAS_EVENTO[codigo.trim().toUpperCase()] ?? codigo;
}

const ETIQUETAS_CAPA: Record<string, string> = {
  PNP: "PnP",
  VOLUMEN: "Volumen",
  SOLO_LECTURA: "Solo lectura",
};

/** Capa de bloqueo del agente (PNP / VOLUMEN / SOLO_LECTURA) en español. */
export function etiquetaCapaBloqueo(valor: string | null | undefined): string {
  if (!valor) return "";
  const limpio = valor.trim();
  const degradado = /\(degradado\)/i.test(limpio);
  const base = limpio.replace(/\(degradado\)/i, "").trim().toUpperCase();
  const etiqueta = ETIQUETAS_CAPA[base] ?? limpio;
  return degradado ? `${etiqueta} (degradado)` : etiqueta;
}
