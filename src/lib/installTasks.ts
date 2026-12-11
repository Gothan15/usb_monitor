/**
 * Tareas de instalación (fase D): constantes y reglas puras.
 * La ejecución vive en installExecutor.ts; esto es solo el
 * vocabulario compartido entre el ejecutor, las rutas y la
 * vista, para poder probarlo sin procesos ni base de datos.
 */

export const ESTADO_TAREA = {
  EN_CURSO: "EN_CURSO",
  COMPLETADA: "COMPLETADA",
  CON_ERRORES: "CON_ERRORES",
  // Final también: la tarea se detuvo a petición del admin
  // desde la pestaña de Tareas, no porque acabara sola.
  CANCELADA: "CANCELADA",
} as const;

export type EstadoTarea = (typeof ESTADO_TAREA)[keyof typeof ESTADO_TAREA];

export const ESTADO_DESTINO = {
  EN_COLA: "EN_COLA",
  COMPROBANDO: "COMPROBANDO",
  COPIANDO: "COPIANDO",
  INSTALANDO: "INSTALANDO",
  ESPERANDO_SENAL: "ESPERANDO_SENAL",
  INSTALADO: "INSTALADO",
  OMITIDO: "OMITIDO",
  ERROR: "ERROR",
  INTERRUMPIDO: "INTERRUMPIDO",
  // Final también: este destino se detuvo porque la tarea
  // entera se canceló desde el panel.
  CANCELADO: "CANCELADO",
} as const;

export type EstadoDestino =
  (typeof ESTADO_DESTINO)[keyof typeof ESTADO_DESTINO];

export const METODO = {
  EMPUJE: "EMPUJE",
  AGENTE: "AGENTE",
} as const;

export type MetodoInstalacion = (typeof METODO)[keyof typeof METODO];

/** Estados de destino que ya no se mueven solos. */
export const ESTADOS_DESTINO_FINALES: EstadoDestino[] = [
  ESTADO_DESTINO.INSTALADO,
  ESTADO_DESTINO.OMITIDO,
  ESTADO_DESTINO.ERROR,
  ESTADO_DESTINO.INTERRUMPIDO,
  ESTADO_DESTINO.CANCELADO,
];

/**
 * Cuántas instalaciones corren a la vez en todo el panel: UNA.
 * Hasta el 2026-11-16 eran dos, pero las instalaciones en
 * paralelo coincidían con fallos de enrolamiento (de dos PCs
 * a la vez, una enrolaba y la otra nunca), así que Gothan
 * mandó hacerlas de una en una: cada equipo termina de
 * instalarse y enrolarse antes de que empiece el siguiente.
 */
export const CONCURRENCIA_INSTALACION = 1;

/** Datos mínimos de un equipo para decidir por dónde se instala. */
export interface DatosMetodo {
  /** Última señal del agente (null si nunca ha reportado). */
  lastSeen: Date | string | null;
  /** El equipo tiene credencial de agente registrada (su clave). */
  tieneCredencial: boolean;
  /** Ahora, inyectable para las pruebas. */
  ahora: number;
  /** Umbral de silencio del método 3 en ms (mínimo 2 minutos). */
  umbralMs: number;
}

/**
 * Método de un destino: AGENTE si el equipo ya reporta dentro
 * del umbral de silencio (el canal llega sin empujar ni pedir
 * credenciales al destino); EMPUJE en cualquier otro caso.
 */
export function resolverMetodo(datos: DatosMetodo): MetodoInstalacion {
  if (!datos.tieneCredencial || !datos.lastSeen) return METODO.EMPUJE;
  const ultima = new Date(datos.lastSeen).getTime();
  if (Number.isNaN(ultima)) return METODO.EMPUJE;
  return datos.ahora - ultima <= datos.umbralMs
    ? METODO.AGENTE
    : METODO.EMPUJE;
}

/** Credencial efectiva para empujar a un destino. */
export interface CredencialDestino {
  usuario: string;
  clave: string;
}

/**
 * Ajuste opcional de credencial para UN destino concreto:
 * lo que traiga manda sobre la credencial general de la
 * tarea solo para ese equipo.
 */
export interface AjusteCredencialDestino {
  usuario?: string;
  clave?: string;
}

/**
 * La credencial con la que se empuja a un destino: la
 * general de la tarea, salvo que ese destino traiga la suya.
 * Así una misma tarea puede instalar a la vez en equipos con
 * contraseñas de administrador distintas, sin fallar en los
 * que no coinciden con la general.
 */
export function resolverCredencialDestino(
  base: CredencialDestino,
  ajuste?: AjusteCredencialDestino | null,
): CredencialDestino {
  if (!ajuste) return base;
  return {
    usuario: ajuste.usuario?.trim() ? ajuste.usuario.trim() : base.usuario,
    clave: ajuste.clave ? ajuste.clave : base.clave,
  };
}

/**
 * ¿Puede crearse la tarea con estas credenciales? Cada
 * destino necesita una credencial efectiva completa
 * (usuario y clave) tras resolver la suya contra la
 * general; si a alguno le falta una pieza, su empujón
 * nacería condenado y la tarea no debe ni crearse.
 *
 * Ojo a la asimetría, que es la del servidor: un ajuste
 * propio solo existe si trae su clave (el usuario propio
 * es el acompañante opcional). Un usuario escrito sin
 * clave NO forma ajuste: ese destino va con la general
 * entera, tal cual lo guarda la ruta de creación.
 */
/**
 * ¿Es válido el campo Dominio de la cuenta común? Vacío vale
 * (cuenta local con el mismo usuario en todas); con texto, no
 * puede llevar espacios ni los separadores de las otras dos
 * formas de escribir la cuenta (la barra de DOMINIO\\usuario
 * ni la arroba de usuario@dominio): el dominio va en su campo
 * y el usuario en el suyo, sin mezclar.
 */
export function dominioValido(dominio: string): boolean {
  const d = dominio.trim();
  return d === "" || !/[\s\\@]/.test(d);
}

/**
 * La cuenta común tal como viaja al servidor: DOMINIO\\usuario
 * si hay dominio, y el usuario a secas si no (cuenta local
 * repetida en cada equipo). Es la forma que la sesión SMB del
 * empujador entiende; sin el dominio delante, Windows
 * interpretaría la cuenta como local del destino.
 */
export function componerUsuarioDominio(
  dominio: string,
  usuario: string,
): string {
  const d = dominio.trim();
  const u = usuario.trim();
  return d ? `${d}\\${u}` : u;
}

export function credencialesCompletas(
  general: CredencialDestino,
  ajustes: (AjusteCredencialDestino | null | undefined)[],
): boolean {
  if (ajustes.length === 0) return false;
  return ajustes.every((ajuste) => {
    const efectiva = resolverCredencialDestino(
      general,
      ajuste?.clave ? ajuste : undefined,
    );
    return efectiva.usuario.trim().length > 0 && efectiva.clave.length > 0;
  });
}

/**
 * Estado final de la tarea según cómo acabaron sus destinos.
 * Un destino en ERROR o INTERRUMPIDO manda: la tarea es
 * CON_ERRORES aunque otro destino se cancelara después. Sin
 * errores, si algún destino quedó CANCELADO la tarea es
 * CANCELADA (se detuvo a petición, no terminó su trabajo),
 * aunque otro destino sí llegara a instalarse antes de la
 * cancelación. Sin errores ni cancelados, COMPLETADA.
 */
export function estadoFinalTarea(estados: string[]): EstadoTarea {
  const algunoMal = estados.some(
    (e) => e === ESTADO_DESTINO.ERROR || e === ESTADO_DESTINO.INTERRUMPIDO,
  );
  if (algunoMal) return ESTADO_TAREA.CON_ERRORES;
  const algunoCancelado = estados.some(
    (e) => e === ESTADO_DESTINO.CANCELADO,
  );
  if (algunoCancelado) return ESTADO_TAREA.CANCELADA;
  return ESTADO_TAREA.COMPLETADA;
}

/** Etapa de progreso del empujador → estado del destino. */
export function estadoDesdeEtapaEmpujador(etapa: string): EstadoDestino {
  switch (etapa) {
    case "copia":
      return ESTADO_DESTINO.COPIANDO;
    case "servicio":
      return ESTADO_DESTINO.INSTALANDO;
    case "conexion":
    default:
      return ESTADO_DESTINO.COMPROBANDO;
  }
}

/** Etiqueta legible de cada estado de destino, para la vista. */
export const ETIQUETA_ESTADO_DESTINO: Record<string, string> = {
  EN_COLA: "En cola",
  COMPROBANDO: "Comprobando",
  COPIANDO: "Copiando",
  INSTALANDO: "Instalando",
  ESPERANDO_SENAL: "Esperando señal",
  INSTALADO: "Instalado",
  OMITIDO: "Omitido",
  ERROR: "Error",
  INTERRUMPIDO: "Interrumpido",
  CANCELADO: "Cancelado",
};

/** Etiqueta legible de cada estado de tarea, para la vista. */
export const ETIQUETA_ESTADO_TAREA: Record<string, string> = {
  EN_CURSO: "En curso",
  COMPLETADA: "Completada",
  CON_ERRORES: "Con errores",
  CANCELADA: "Cancelada",
};

/**
 * ¿Se puede borrar una tarea? Solo si ya terminó de verdad:
 * la tarea no está EN_CURSO, el ejecutor no la tiene entre
 * manos en este proceso y NINGÚN destino sigue en un estado
 * en curso. Borrar una tarea viva dejaría procesos empujando
 * contra filas que ya no existen; para esas, primero hay que
 * dejar que acaben (o que el panel las marque interrumpidas
 * al reiniciar).
 */
export function tareaPuedeBorrarse(datos: {
  status: string;
  estadosDestinos: string[];
  enEjecucion: boolean;
}): boolean {
  if (datos.enEjecucion) return false;
  if (datos.status === ESTADO_TAREA.EN_CURSO) return false;
  return datos.estadosDestinos.every((e) =>
    (ESTADOS_DESTINO_FINALES as string[]).includes(e),
  );
}
