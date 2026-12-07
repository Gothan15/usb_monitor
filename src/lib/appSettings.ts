import { promises as fs } from "fs";
import path from "path";
import { obtenerRedis } from "@/lib/redis";

/**
 * Lectura server-side de config/app_settings.json (el mismo archivo que
 * expone /api/settings). Centraliza los ajustes que afectan al flujo de
 * desbloqueo por contraseña y al método 3, con valores por defecto que
 * mantienen el comportamiento si el archivo no existe.
 *
 * Caché en Redis (opcional): el contenido del archivo se guarda en
 * Redis para no leer el disco en cada petición. La fuente de verdad
 * sigue siendo el archivo: POST /api/settings invalida la caché al
 * guardar (invalidarCacheAjustes) y la entrada caduca sola al minuto
 * como red de seguridad, por si el archivo cambia por otra vía. Sin
 * Redis disponible, se lee el disco exactamente como antes.
 */
/**
 * Respuesta única ante un dispositivo que NO está en la lista
 * blanca, como selector de tres estados:
 *  - "none": solo se bloquea el dispositivo, sin más.
 *  - "lockSession": además se cierra la sesión de Windows.
 *  - "shutdown": el equipo inicia la cuenta atrás de apagado.
 * Sustituye a los dos interruptores separados de antes
 * (lockSessionOnInsert y shutdownOnNonWhitelisted); el agente
 * sigue recibiendo esos dos booleanos, derivados de este modo
 * en /api/agent/config (ver booleanosParaAgente).
 */
export type AccionNoListado = "none" | "lockSession" | "shutdown";

export interface AppSettings {
  /** Fase 3: exigir token por equipo en la ingesta de eventos. */
  /** Fase 5: interruptor general del desbloqueo por contraseña. */
  passwordUnlockEnabled: boolean;
  /** Fase 4/5: permitir la emergencia sin red con hash local. */
  offlineEmergencyEnabled: boolean;
  /** Los agentes se actualizan solos cuando el panel sirve una versión mayor. */
  agentAutoUpdate: boolean;
  /** Equipos por oleada en la actualización automática: cuántos
   *  pueden estar actualizándose a la vez; la siguiente oleada
   *  sale cuando la anterior termina. Si una orden de la versión
   *  en curso acaba en error, el despliegue automático se para. */
  agentUpdateWaveSize: number;
  /** Respuesta ante un dispositivo fuera de la lista blanca. */
  nonWhitelistedAction: AccionNoListado;
  /**
   * Escalera de respuesta: en vez de apagar a la primera, la
   * respuesta ante un dispositivo fuera de la lista sube por
   * peldaños según sus ofensas (aviso, bloqueo de sesión,
   * apagado). Solo tiene efecto con la respuesta en "shutdown".
   */
  shutdownEscalationEnabled: boolean;
  /** Segundos de cuenta atrás antes del apagado (10–600). */
  shutdownCountdownSeconds: number;
  /**
   * Captura de evidencia al bloquear un dispositivo que NO está en
   * la lista blanca: foto del momento (captura de pantalla, ventana
   * en primer plano, procesos y pestañas del navegador) que queda
   * guardada en el panel junto al bloqueo. Apagado por defecto.
   */
  captureEvidenceOnNonWhitelisted: boolean;
  /** Fase 5 (método 3): minutos sin señales para marcar un equipo. */
  silenceThresholdMinutes: number;
  /** Escala de la letra del panel, en % sobre la raíz (90–130). */
  escalaLetra: number;
  /** Desenfoque de fondo al abrir diálogos (apagarlo alivia la GPU). */
  desenfoqueDialogos: boolean;
  [key: string]: unknown;
}

export const DEFAULT_SETTINGS: AppSettings = {
  passwordUnlockEnabled: true,
  offlineEmergencyEnabled: true,
  agentAutoUpdate: false,
  agentUpdateWaveSize: 3,
  nonWhitelistedAction: "none",
  shutdownEscalationEnabled: false,
  shutdownCountdownSeconds: 60,
  captureEvidenceOnNonWhitelisted: false,
  silenceThresholdMinutes: 5,
  escalaLetra: 112.5,
  desenfoqueDialogos: true,
};

const ACCIONES_NO_LISTADO: readonly string[] = [
  "none",
  "lockSession",
  "shutdown",
];

/** ¿Es el valor uno de los tres modos de respuesta válidos? */
export function esAccionNoListado(
  valor: unknown,
): valor is AccionNoListado {
  return typeof valor === "string" && ACCIONES_NO_LISTADO.includes(valor);
}

/**
 * Modo efectivo a partir de lo guardado en el archivo. Si el
 * campo nuevo viene y es válido, manda él. Si no — instalaciones
 * de antes del selector único — se deriva de los booleanos
 * viejos, con prioridad del más severo:
 * apagado > cierre de sesión > nada.
 */
export function derivarAccionNoListado(
  guardado: Record<string, unknown>,
): AccionNoListado {
  if (esAccionNoListado(guardado.nonWhitelistedAction)) {
    return guardado.nonWhitelistedAction;
  }
  if (guardado.shutdownOnNonWhitelisted === true) return "shutdown";
  if (guardado.lockSessionOnInsert === true) return "lockSession";
  return "none";
}

/**
 * Los dos booleanos que el agente lleva recibiendo siempre,
 * derivados del modo único. El formato hacia el agente no
 * cambia: ningún agente desplegado necesita actualización
 * para este ajuste.
 */
export function booleanosParaAgente(accion: AccionNoListado): {
  lockSessionOnInsert: boolean;
  shutdownOnNonWhitelisted: boolean;
} {
  return {
    lockSessionOnInsert: accion === "lockSession",
    shutdownOnNonWhitelisted: accion === "shutdown",
  };
}

const SETTINGS_PATH = path.join(process.cwd(), "config", "app_settings.json");

const CLAVE_CACHE_AJUSTES = "ajustes:app";
// Red de seguridad ante cambios del archivo por fuera del panel; la
// invalidación normal es inmediata, al guardar desde /api/settings.
const TTL_CACHE_AJUSTES_MS = 60_000;

async function leerAjustesDeDisco(): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(SETTINGS_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function readAppSettings(): Promise<AppSettings> {
  const redis = await obtenerRedis().catch(() => null);
  if (redis) {
    try {
      const enCache = await redis.get(CLAVE_CACHE_AJUSTES);
      if (enCache) {
        const parsed = JSON.parse(enCache);
        if (parsed && typeof parsed === "object") {
          return {
            ...DEFAULT_SETTINGS,
            ...parsed,
            // La migración se aplica al servir, también desde la
            // caché: lo cacheado es el contenido crudo del archivo.
            nonWhitelistedAction: derivarAccionNoListado(parsed),
          };
        }
      }
    } catch {
      // Caché ilegible o Redis caído a mitad: se sigue con el disco.
    }
  }

  const desdeDisco = await leerAjustesDeDisco();

  if (redis) {
    try {
      await redis.set(
        CLAVE_CACHE_AJUSTES,
        JSON.stringify(desdeDisco),
        "PX",
        TTL_CACHE_AJUSTES_MS,
      );
    } catch {
      // Sin caché esta vez; la siguiente lectura reintenta.
    }
  }

  return {
    ...DEFAULT_SETTINGS,
    ...desdeDisco,
    // Migración al leer: un archivo de antes del selector único
    // solo trae los booleanos viejos; el modo se deriva de ellos.
    nonWhitelistedAction: derivarAccionNoListado(desdeDisco),
  };
}

/** Borra la caché de ajustes. Lo llama POST /api/settings tras guardar el archivo. Nunca lanza. */
export async function invalidarCacheAjustes(): Promise<void> {
  try {
    const redis = await obtenerRedis();
    if (redis) await redis.del(CLAVE_CACHE_AJUSTES);
  } catch {
    // La entrada caduca sola al minuto (TTL_CACHE_AJUSTES_MS).
  }
}
