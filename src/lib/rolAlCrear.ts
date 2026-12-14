// Rol que nace con un usuario nuevo.
//
// Un administrador puede crear otro administrador, pero solo
// desde la PC del servidor (la misma regla que la lista
// blanca, ver ipServidor.ts): crear un admin es entregar las
// llaves del panel y no debe poder hacerse desde un navegador
// remoto, ni siquiera con sesión de administrador. Crear un
// usuario normal sigue abierto a cualquier administrador,
// venga de donde venga. Sin rol en la petición, nace USER,
// como siempre.

export type RolAlCrear = "ADMIN" | "USER";

export type ResolucionRol =
  | { ok: true; role: RolAlCrear }
  | { ok: false; status: number; error: string };

// Regla pura: decide el rol según lo pedido y si la petición
// nace en el servidor. La ruta solo traduce el resultado.
export function resolverRolAlCrear(
  valor: unknown,
  desdeElServidor: boolean,
): ResolucionRol {
  // Sin rol pedido: usuario normal, el comportamiento de siempre.
  if (valor === undefined || valor === null || valor === "") {
    return { ok: true, role: "USER" };
  }
  if (typeof valor !== "string") {
    return { ok: false, status: 400, error: "Rol no válido" };
  }

  const pedido = valor.trim().toUpperCase();
  if (pedido === "USER") return { ok: true, role: "USER" };
  if (pedido === "ADMIN") {
    if (!desdeElServidor) {
      return {
        ok: false,
        status: 403,
        error:
          "Crear un administrador solo se puede desde la PC del servidor",
      };
    }
    return { ok: true, role: "ADMIN" };
  }
  return { ok: false, status: 400, error: "Rol no válido" };
}
