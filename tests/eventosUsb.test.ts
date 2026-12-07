import { describe, expect, it } from "vitest";

import {
  EVENTOS_APAGADO,
  apagadoEnCursoDesdeEvento,
  etiquetaEventoUsb,
  resolverApagadoEnCurso,
  type DatosApagadoEquipo,
} from "@/lib/eventosUsb";

// ── Etiquetas de la familia del apagado y la escalera ─────────
// Los códigos nuevos del overhaul (recuperación del apagado y
// los peldaños de la escalera) tienen que presentarse en
// español, no con el código crudo.
describe("etiquetaEventoUsb — apagado y escalera", () => {
  it("traduce los eventos del apagado", () => {
    expect(etiquetaEventoUsb("SHUTDOWN_ARMED")).toBe("Apagado programado");
    expect(etiquetaEventoUsb("SHUTDOWN_CANCELLED")).toBe("Apagado cancelado");
    expect(etiquetaEventoUsb("SHUTDOWN_RECOVERED")).toBe("Apagado recuperado");
    expect(etiquetaEventoUsb("SHUTDOWN_ORPHANED")).toBe("Apagado sin el agente");
  });

  it("traduce los peldaños de la escalera de respuesta", () => {
    expect(etiquetaEventoUsb("ESCALATION_WARNING")).toBe("Escalera: aviso");
    expect(etiquetaEventoUsb("ESCALATION_LOCK")).toBe(
      "Escalera: sesión bloqueada",
    );
  });
});

// ── ¿Sigue en curso la cuenta atrás? ──────────────────────────
// Equipos deriva «Apagado en curso» del ÚLTIMO evento de la
// familia: solo armarla o recuperarla la deja en curso.
describe("apagadoEnCursoDesdeEvento", () => {
  it("la arma y la recuperación la mantienen en curso", () => {
    expect(apagadoEnCursoDesdeEvento("SHUTDOWN_ARMED")).toBe(true);
    expect(apagadoEnCursoDesdeEvento("SHUTDOWN_RECOVERED")).toBe(true);
  });

  it("la cancelación y la orfandad la cierran", () => {
    expect(apagadoEnCursoDesdeEvento("SHUTDOWN_CANCELLED")).toBe(false);
    expect(apagadoEnCursoDesdeEvento("SHUTDOWN_ORPHANED")).toBe(false);
  });

  it("sin evento o con un evento ajeno, no hay cuenta", () => {
    expect(apagadoEnCursoDesdeEvento(null)).toBe(false);
    expect(apagadoEnCursoDesdeEvento(undefined)).toBe(false);
    expect(apagadoEnCursoDesdeEvento("BLOCKED")).toBe(false);
    expect(apagadoEnCursoDesdeEvento("ESCALATION_WARNING")).toBe(false);
  });

  it("tolera minúsculas y espacios del dato guardado", () => {
    expect(apagadoEnCursoDesdeEvento(" shutdown_armed ")).toBe(true);
  });

  it("la familia del apagado es justo la de abrir y cerrar", () => {
    expect([...EVENTOS_APAGADO].sort()).toEqual(
      [
        "SHUTDOWN_ARMED",
        "SHUTDOWN_CANCELLED",
        "SHUTDOWN_ORPHANED",
        "SHUTDOWN_RECOVERED",
      ].sort(),
    );
  });
});

// ── La resolución completa de la cuenta atrás ─────────────────
// Mirar solo el último evento dejaba el distintivo eterno: la
// cuenta que vence apaga la PC y nadie la cierra. La resolución
// cruza el armado con la señal del servicio (parada sin arranque
// = se apagó; arranque = volvió) y, de red, con el plazo y la
// actividad del equipo.
describe("resolverApagadoEnCurso", () => {
  const T0 = new Date("2026-12-07T12:00:00Z");
  const en = (segundos: number) => new Date(T0.getTime() + segundos * 1000);

  function datos(parcial: Partial<DatosApagadoEquipo>): DatosApagadoEquipo {
    return {
      ultimoEvento: "SHUTDOWN_ARMED",
      ultimoEventoEn: T0,
      servicioIniciadoEn: null,
      servicioDetenidoEn: null,
      activo: true,
      cuentaAtrasSegundos: 60,
      umbralSilencioMs: 5 * 60 * 1000,
      // 30 s tras armar: dentro del plazo, sin desenlace aún.
      ahoraMs: T0.getTime() + 30 * 1000,
      ...parcial,
    };
  }

  it("un ARMED reciente sin más señales sigue en curso", () => {
    expect(resolverApagadoEnCurso(datos({}))).toEqual({
      enCurso: true,
      apagadaTrasCuentaAtras: false,
    });
  });

  it("un RECOVERED reciente también sigue en curso", () => {
    expect(
      resolverApagadoEnCurso(datos({ ultimoEvento: "SHUTDOWN_RECOVERED" })),
    ).toEqual({ enCurso: true, apagadaTrasCuentaAtras: false });
  });

  it("ARMED + SERVICE_STOP posterior: se apagó", () => {
    expect(
      resolverApagadoEnCurso(
        datos({ servicioDetenidoEn: en(70), ahoraMs: en(80).getTime() }),
      ),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: true });
  });

  it("ARMED + STOP + START posterior a la parada: volvió a encender", () => {
    expect(
      resolverApagadoEnCurso(
        datos({
          servicioDetenidoEn: en(70),
          servicioIniciadoEn: en(130),
          ahoraMs: en(140).getTime(),
        }),
      ),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: false });
  });

  it("ARMED + START posterior, sin parada: volvió a encender", () => {
    expect(
      resolverApagadoEnCurso(
        datos({ servicioIniciadoEn: en(120), ahoraMs: en(150).getTime() }),
      ),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: false });
  });

  it("una parada anterior al armado no resuelve nada", () => {
    expect(
      resolverApagadoEnCurso(datos({ servicioDetenidoEn: en(-600) })),
    ).toEqual({ enCurso: true, apagadaTrasCuentaAtras: false });
  });

  it("plazo vencido con el equipo sin señal: se da por apagada", () => {
    expect(
      resolverApagadoEnCurso(
        datos({ activo: false, ahoraMs: en(90).getTime() }),
      ),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: true });
  });

  it("plazo vencido con el equipo vivo, dentro del margen: sigue en curso", () => {
    expect(
      resolverApagadoEnCurso(
        datos({ activo: true, ahoraMs: en(90).getTime() }),
      ),
    ).toEqual({ enCurso: true, apagadaTrasCuentaAtras: false });
  });

  it("plazo y umbral vencidos con el equipo vivo: la cuenta ya no existe", () => {
    // Plazo: 60 s; umbral: 300 s → a los 400 s con señal viva,
    // la cuenta tuvo que ser abortada fuera del agente.
    expect(
      resolverApagadoEnCurso(
        datos({ activo: true, ahoraMs: en(400).getTime() }),
      ),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: false });
  });

  it("CANCELLED y ORPHANED se quedan como hoy: sin cuenta", () => {
    expect(
      resolverApagadoEnCurso(datos({ ultimoEvento: "SHUTDOWN_CANCELLED" })),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: false });
    expect(
      resolverApagadoEnCurso(
        datos({
          ultimoEvento: "SHUTDOWN_ORPHANED",
          servicioDetenidoEn: en(70),
        }),
      ),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: false });
  });

  it("sin evento de la familia, no hay cuenta que resolver", () => {
    expect(
      resolverApagadoEnCurso(datos({ ultimoEvento: null, ultimoEventoEn: null })),
    ).toEqual({ enCurso: false, apagadaTrasCuentaAtras: false });
  });

  it("sin la hora del armado no se prueba desenlace: sigue en curso", () => {
    expect(
      resolverApagadoEnCurso(
        datos({ ultimoEventoEn: null, servicioDetenidoEn: en(70) }),
      ),
    ).toEqual({ enCurso: true, apagadaTrasCuentaAtras: false });
  });
});
