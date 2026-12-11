"use client";

import { Building2, Lock, User } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { dominioValido } from "@/lib/installTasks";

/** Los tres campos de la cuenta común, tal como se escriben. */
export interface CuentaComun {
  dominio: string;
  usuario: string;
  clave: string;
}

export const CUENTA_COMUN_VACIA: CuentaComun = {
  dominio: "",
  usuario: "",
  clave: "",
};

interface Props {
  /** Interruptor encendido: una sola cuenta para todos. */
  activa: boolean;
  onActivaChange: (activa: boolean) => void;
  cuenta: CuentaComun;
  /** Un campo cambió: el padre guarda el estado, aquí solo se pinta. */
  onCampo: (campo: keyof CuentaComun, valor: string) => void;
}

/**
 * Interruptor «usar la misma cuenta para todas» y, encendido,
 * su única tarjeta de tres campos: Dominio, Usuario y
 * Contraseña. Apagado por defecto en quien lo usa: el caso
 * normal sigue siendo la credencial propia de cada equipo, y
 * la cuenta común solo aparece tras este interruptor (una
 * cuenta de dominio que administre todas, o la misma cuenta
 * local repetida). El dominio vacío significa cuenta local;
 * al enviar se compone DOMINIO\usuario (componerUsuarioDominio).
 * La contraseña vive solo en memoria de la pantalla: no se
 * guarda nunca, igual que las de cada fila.
 */
export function CredencialComun({
  activa,
  onActivaChange,
  cuenta,
  onCampo,
}: Props) {
  const dominioMal = activa && !dominioValido(cuenta.dominio);
  return (
    <div>
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <Switch
          checked={activa}
          onCheckedChange={onActivaChange}
          aria-label="Usar la misma cuenta para todas"
        />
        Usar la misma cuenta para todas
      </label>
      {activa && (
        <div className="mt-2 border border-border/60 bg-muted/20 px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-32 flex-1">
              <Building2 className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={cuenta.dominio}
                onChange={(e) => onCampo("dominio", e.target.value)}
                placeholder="Dominio (opcional)"
                className="h-8 pl-9 text-sm"
                autoComplete="off"
                aria-label="Dominio de la cuenta común"
                aria-invalid={dominioMal || undefined}
              />
            </div>
            <div className="relative min-w-32 flex-1">
              <User className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={cuenta.usuario}
                onChange={(e) => onCampo("usuario", e.target.value)}
                placeholder="Usuario"
                className="h-8 pl-9 text-sm"
                autoComplete="off"
                aria-label="Usuario de la cuenta común"
              />
            </div>
            <div className="relative min-w-32 flex-1">
              <Lock className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="password"
                value={cuenta.clave}
                onChange={(e) => onCampo("clave", e.target.value)}
                placeholder="Contraseña"
                className="h-8 pl-9 text-sm"
                autoComplete="off"
                aria-label="Contraseña de la cuenta común"
              />
            </div>
          </div>
          <p
            className={`mt-1.5 text-xs ${dominioMal ? "text-destructive" : "text-muted-foreground"}`}
          >
            {dominioMal
              ? "El dominio no puede llevar espacios ni \\ ni @: va en su campo, sin el usuario pegado."
              : "Con dominio se entra como DOMINIO\\usuario en todas; sin dominio, la misma cuenta local en cada equipo."}
          </p>
        </div>
      )}
    </div>
  );
}
