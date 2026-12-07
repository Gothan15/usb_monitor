import { beforeEach, describe, expect, it, vi } from "vitest";

// Selector único de respuesta ante un dispositivo fuera de la
// lista blanca (nonWhitelistedAction): migración desde los dos
// booleanos viejos, derivación de los booleanos que recibe el
// agente y persistencia del campo nuevo.
//
// El archivo config/app_settings.json se sustituye por un
// almacén en memoria: appSettings lee con los promises de "fs"
// y la ruta /api/settings con "fs/promises"; ambas vías quedan
// apuntando al mismo contenido.
const almacen = vi.hoisted(() => ({ contenido: null as string | null }));

function errorNoExiste() {
  return Object.assign(new Error("ENOENT: no such file or directory"), {
    code: "ENOENT",
  });
}

async function leerAlmacen() {
  if (almacen.contenido === null) throw errorNoExiste();
  return almacen.contenido;
}

vi.mock("fs", () => ({
  promises: { readFile: leerAlmacen },
}));

vi.mock("fs/promises", () => ({
  default: {
    readFile: leerAlmacen,
    writeFile: async (_ruta: string, datos: string) => {
      almacen.contenido = String(datos);
    },
    mkdir: async () => undefined,
  },
}));

// La ruta de ajustes exige sesión de administrador al guardar;
// aquí la sesión siempre pasa. La base solo se importa, no se usa.
vi.mock("@/lib/auth", () => ({
  requireAuth: async () => ({ id: "admin-de-prueba" }),
}));
vi.mock("@/lib/db", () => ({ db: {} }));

import {
  booleanosParaAgente,
  derivarAccionNoListado,
  readAppSettings,
} from "@/lib/appSettings";
import { GET, POST } from "@/app/api/settings/route";

function guardarCrudo(obj: Record<string, unknown>) {
  almacen.contenido = JSON.stringify(obj);
}

beforeEach(() => {
  almacen.contenido = null;
});

describe("derivarAccionNoListado: migración desde los booleanos viejos", () => {
  it("sin nada guardado, la respuesta es «none»", () => {
    expect(derivarAccionNoListado({})).toBe("none");
  });

  it("con ambos booleanos a false, la respuesta es «none»", () => {
    expect(
      derivarAccionNoListado({
        lockSessionOnInsert: false,
        shutdownOnNonWhitelisted: false,
      }),
    ).toBe("none");
  });

  it("solo bloquear sesión → «lockSession»", () => {
    expect(derivarAccionNoListado({ lockSessionOnInsert: true })).toBe(
      "lockSession",
    );
  });

  it("solo apagado → «shutdown»", () => {
    expect(derivarAccionNoListado({ shutdownOnNonWhitelisted: true })).toBe(
      "shutdown",
    );
  });

  it("con ambos a true manda el más severo: «shutdown»", () => {
    expect(
      derivarAccionNoListado({
        lockSessionOnInsert: true,
        shutdownOnNonWhitelisted: true,
      }),
    ).toBe("shutdown");
  });

  it("si el campo nuevo viene válido, manda él aunque los viejos digan otra cosa", () => {
    expect(
      derivarAccionNoListado({
        nonWhitelistedAction: "lockSession",
        shutdownOnNonWhitelisted: true,
      }),
    ).toBe("lockSession");
    expect(
      derivarAccionNoListado({
        nonWhitelistedAction: "none",
        lockSessionOnInsert: true,
        shutdownOnNonWhitelisted: true,
      }),
    ).toBe("none");
  });

  it("un campo nuevo inválido se ignora y se deriva de los viejos", () => {
    expect(
      derivarAccionNoListado({
        nonWhitelistedAction: "apagar",
        lockSessionOnInsert: true,
      }),
    ).toBe("lockSession");
    expect(derivarAccionNoListado({ nonWhitelistedAction: 42 })).toBe("none");
  });
});

describe("booleanosParaAgente: lo que recibe el agente no cambia", () => {
  it("«none» → false/false", () => {
    expect(booleanosParaAgente("none")).toEqual({
      lockSessionOnInsert: false,
      shutdownOnNonWhitelisted: false,
    });
  });

  it("«lockSession» → true/false", () => {
    expect(booleanosParaAgente("lockSession")).toEqual({
      lockSessionOnInsert: true,
      shutdownOnNonWhitelisted: false,
    });
  });

  it("«shutdown» → false/true", () => {
    expect(booleanosParaAgente("shutdown")).toEqual({
      lockSessionOnInsert: false,
      shutdownOnNonWhitelisted: true,
    });
  });
});

describe("readAppSettings: la migración se aplica al leer", () => {
  it("un archivo legado con ambos booleanos a true se lee como «shutdown»", async () => {
    guardarCrudo({ lockSessionOnInsert: true, shutdownOnNonWhitelisted: true });
    const ajustes = await readAppSettings();
    expect(ajustes.nonWhitelistedAction).toBe("shutdown");
  });

  it("un archivo legado con solo bloqueo de sesión se lee como «lockSession»", async () => {
    guardarCrudo({ lockSessionOnInsert: true });
    const ajustes = await readAppSettings();
    expect(ajustes.nonWhitelistedAction).toBe("lockSession");
  });

  it("un archivo con el campo nuevo se lee tal cual", async () => {
    guardarCrudo({ nonWhitelistedAction: "shutdown" });
    const ajustes = await readAppSettings();
    expect(ajustes.nonWhitelistedAction).toBe("shutdown");
  });

  it("sin archivo, el modo por defecto es «none»", async () => {
    const ajustes = await readAppSettings();
    expect(ajustes.nonWhitelistedAction).toBe("none");
  });
});

describe("/api/settings: persistencia del campo nuevo", () => {
  it("GET sirve el modo derivado si el archivo es legado", async () => {
    guardarCrudo({ shutdownOnNonWhitelisted: true });
    const res = await GET();
    const datos = await res.json();
    expect(datos.nonWhitelistedAction).toBe("shutdown");
  });

  it("guardar el modo nuevo lo persiste, retira los booleanos viejos y se relee igual", async () => {
    // Instalación vieja: solo existen los booleanos.
    guardarCrudo({ lockSessionOnInsert: true, shutdownOnNonWhitelisted: true });

    const res = await POST(
      new Request("http://localhost/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nonWhitelistedAction: "lockSession" }),
      }),
    );
    expect(res.status).toBe(200);

    // Lo guardado en el «archivo»: el campo nuevo y ni rastro de
    // los viejos, para que no quede una segunda fuente de verdad.
    const guardado = JSON.parse(almacen.contenido ?? "{}");
    expect(guardado.nonWhitelistedAction).toBe("lockSession");
    expect(guardado).not.toHaveProperty("lockSessionOnInsert");
    expect(guardado).not.toHaveProperty("shutdownOnNonWhitelisted");

    // Y al releer por las dos vías (ajustes del servidor y GET de
    // la pestaña) sale el mismo modo guardado.
    const ajustes = await readAppSettings();
    expect(ajustes.nonWhitelistedAction).toBe("lockSession");
    const resGet = await GET();
    const datos = await resGet.json();
    expect(datos.nonWhitelistedAction).toBe("lockSession");
  });
});
