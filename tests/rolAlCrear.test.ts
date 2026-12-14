import { describe, expect, it } from "vitest";

import { resolverRolAlCrear } from "@/lib/rolAlCrear";

// Un admin puede crear otro admin, pero solo desde la PC del
// servidor; el usuario normal nace desde cualquier sitio.
describe("resolverRolAlCrear", () => {
  it("sin rol pedido nace USER, venga de donde venga", () => {
    expect(resolverRolAlCrear(undefined, false)).toEqual({
      ok: true,
      role: "USER",
    });
    expect(resolverRolAlCrear(null, true)).toEqual({
      ok: true,
      role: "USER",
    });
    expect(resolverRolAlCrear("", false)).toEqual({
      ok: true,
      role: "USER",
    });
  });

  it("USER explícito vale también desde un equipo remoto", () => {
    expect(resolverRolAlCrear("USER", false)).toEqual({
      ok: true,
      role: "USER",
    });
    expect(resolverRolAlCrear(" user ", false)).toEqual({
      ok: true,
      role: "USER",
    });
  });

  it("ADMIN vale desde la PC del servidor", () => {
    expect(resolverRolAlCrear("ADMIN", true)).toEqual({
      ok: true,
      role: "ADMIN",
    });
    expect(resolverRolAlCrear("admin", true)).toEqual({
      ok: true,
      role: "ADMIN",
    });
  });

  it("ADMIN desde otro equipo se rechaza con 403", () => {
    const r = resolverRolAlCrear("ADMIN", false);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(403);
      expect(r.error).toContain("PC del servidor");
    }
  });

  it("un rol inventado se rechaza con 400", () => {
    for (const valor of ["SUPERADMIN", 42, true, {}]) {
      const r = resolverRolAlCrear(valor, true);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.status).toBe(400);
    }
  });
});
