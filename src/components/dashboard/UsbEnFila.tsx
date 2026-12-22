"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  ChevronUp,
  Disc3,
  HardDrive,
  Network,
  Printer,
  ShieldCheck,
  ShieldPlus,
  Smartphone,
  Usb,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn, normalizeComputerName } from "@/lib/utils";
import * as equiposApi from "@/lib/api/equipos";
import * as listaBlancaApi from "@/lib/api/listaBlanca";
import { useToast } from "@/hooks/use-toast";
import { useLiveData } from "@/components/providers/LiveDataProvider";
import { formatBytes, etiquetaTipoDispositivo } from "@/app/user/utils";
import { SerialCopiable } from "./SerialCopiable";
import {
  type Computer,
  type ConnectedUSBDevice,
  formatTime,
} from "./types";

// Icono según el tipo de dispositivo, con el mismo criterio
// que usaba la antigua hoja inferior de «Ver USB».
function IconoTipo({ kind, className }: { kind?: string; className?: string }) {
  const cls = className ?? "h-5 w-5";
  switch ((kind || "").toUpperCase()) {
    case "TELEFONO":
      return <Smartphone className={cls} />;
    case "OPTICO":
      return <Disc3 className={cls} />;
    case "RED":
      return <Network className={cls} />;
    case "IMPRESORA":
      return <Printer className={cls} />;
    case "DISCO":
      return <HardDrive className={cls} />;
    default:
      return <Usb className={cls} />;
  }
}

// Nombre corto para la pastilla del riel: el nombre del
// volumen o, si falta, el modelo del dispositivo.
function nombreCorto(d: ConnectedUSBDevice) {
  return d.volumeName || d.model || "Dispositivo USB";
}

/**
 * Los USB conectados de un equipo, dentro de su propia fila:
 * un riel fino de pastillas cortas (nombre + punto de estado)
 * y, al pulsarlo, el detalle completo como franja de la fila.
 * Sustituye a la hoja inferior que se abría antes: nada de
 * ventanas ni cajas flotantes sobre la tabla.
 *
 * Los datos son los de siempre (`dispositivosUsb` del equipo)
 * y la frescura también: empuje en vivo del socket cuando el
 * agente de ESTE equipo avisa un cambio y sondeo de respaldo
 * cada 4 s mientras la franja está abierta.
 */
export function UsbEnFila({ computer }: { computer: Computer }) {
  const { toast } = useToast();
  const [dispositivos, setDispositivos] = useState<ConnectedUSBDevice[]>([]);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detalle, setDetalle] = useState(false);
  const [agregandoSerial, setAgregandoSerial] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cargar = useCallback(
    async (opciones?: { silencioso?: boolean }) => {
      // silencioso: recarga sin enseñar la ruleta ni tocar los
      // avisos — para el empuje en vivo y el sondeo de respaldo.
      const silencioso = opciones?.silencioso === true;
      try {
        if (!silencioso) {
          setCargando(true);
          setError(null);
        }
        const data = await equiposApi.dispositivosUsb(
          computer.id,
          "connected",
          1,
          abortRef.current?.signal,
        );
        setDispositivos(data.items as ConnectedUSBDevice[]);
      } catch (err: any) {
        if (err?.name === "AbortError" || silencioso) return;
        setError(err?.message || "No se pudo obtener información");
      } finally {
        if (!silencioso) setCargando(false);
      }
    },
    [computer.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    // Diferida a una microtarea: los setState de la carga
    // ocurren en un contexto asíncrono, no en el cuerpo
    // síncrono del efecto.
    queueMicrotask(() => {
      if (!controller.signal.aborted) void cargar();
    });
    return () => controller.abort();
  }, [cargar]);

  // Sondeo de respaldo mientras la franja está abierta: cada
  // 4 s se vuelve a pedir la foto del equipo, por si el aviso
  // del socket no llega.
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void cargar({ silencioso: true });
    }, 4000);
    return () => clearInterval(id);
  }, [cargar]);

  // En vivo: si el agente de ESTE equipo reporta un cambio en
  // sus USB, la franja se recarga sola en silencio.
  const { devicesVersion, devicesPcName } = useLiveData();
  const versionDispositivosRef = useRef(0);
  useEffect(() => {
    if (
      devicesVersion === 0 ||
      devicesVersion === versionDispositivosRef.current
    ) {
      return;
    }
    versionDispositivosRef.current = devicesVersion;
    if (!devicesPcName) return;
    if (
      normalizeComputerName(devicesPcName) !==
      normalizeComputerName(computer.name)
    ) {
      return;
    }
    // Diferido a una microtarea: la recarga ocurre en un
    // contexto asíncrono, no en el cuerpo síncrono del efecto.
    queueMicrotask(() => {
      void cargar({ silencioso: true });
    });
  }, [devicesVersion, devicesPcName, computer.name, cargar]);

  // Alta en la lista blanca desde la propia franja: el serial
  // viaja solo, sin teclearlo ni copiarlo (la misma llamada
  // que hacía la hoja antigua).
  const agregarAListaBlanca = useCallback(
    async (d: ConnectedUSBDevice) => {
      if (agregandoSerial) return;
      setAgregandoSerial(d.serialNumber);
      try {
        await listaBlancaApi.agregar({
          serialNumber: d.serialNumber,
          label: d.volumeName || d.model || undefined,
        });
        toast({
          title: "Agregado a la lista blanca",
          description: `${d.volumeName || d.serialNumber} ya es un dispositivo conocido.`,
        });
        void cargar({ silencioso: true });
      } catch (err: any) {
        toast({
          title: "No se pudo agregar",
          description: err?.message || "Error desconocido",
          variant: "destructive",
        });
      } finally {
        setAgregandoSerial(null);
      }
    },
    [agregandoSerial, cargar, toast],
  );

  return (
    <div className="border-t border-border/70 pt-3">
      {error ? (
        <div className="flex flex-wrap items-center justify-between gap-3 py-1 text-sm text-destructive">
          <span>{error}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={cargando}
            onClick={() => void cargar()}
          >
            Reintentar
          </Button>
        </div>
      ) : cargando ? (
        <p className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
          <Spinner size={16} />
          Cargando dispositivos…
        </p>
      ) : dispositivos.length === 0 ? (
        <p className="py-1 text-sm text-muted-foreground">
          No hay dispositivos conectados actualmente.
        </p>
      ) : detalle ? (
        <>
          {/* Detalle completo: una línea por dispositivo con
              nombre, serial, capacidad y estado, dentro de la
              propia fila. */}
          <ul className="filas-dim divide-y divide-border/60">
            {dispositivos.map((d) => (
              <li
                key={d.id}
                className="fila-dim fila-dim-corta flex flex-wrap items-center gap-x-4 gap-y-1.5 py-2.5"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      d.isWhitelisted ? "bg-emerald-500" : "bg-rose-500",
                    )}
                  />
                  <IconoTipo
                    kind={d.deviceKind}
                    className="size-[18px] shrink-0 text-muted-foreground"
                  />
                  <span className="truncate text-sm font-medium text-foreground">
                    {d.volumeName || d.model || "Dispositivo USB"}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  Serie
                  <SerialCopiable serial={d.serialNumber} className="text-xs" />
                </span>
                <span className="text-xs text-muted-foreground">
                  Capacidad: {d.size > 0 ? formatBytes(d.size) : "—"}
                </span>
                <span className="text-xs text-muted-foreground">
                  Unidad: {d.driveLetter ?? "Sin letra"}
                  {etiquetaTipoDispositivo(d.deviceKind)
                    ? ` · ${etiquetaTipoDispositivo(d.deviceKind)}`
                    : ""}
                </span>
                <span className="text-xs text-muted-foreground">
                  Visto: {formatTime(d.lastSeen)}
                </span>
                <span className="ml-auto inline-flex items-center gap-2">
                  {d.isWhitelisted ? (
                    <span className="smallcaps inline-flex items-center gap-1 text-success">
                      <ShieldCheck className="h-3.5 w-3.5" />
                      En lista blanca
                    </span>
                  ) : (
                    <>
                      <span className="smallcaps inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        Fuera de la lista
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        disabled={agregandoSerial === d.serialNumber}
                        onClick={() => void agregarAListaBlanca(d)}
                        title="A la lista blanca"
                        aria-label={`Agregar ${nombreCorto(d)} a la lista blanca`}
                      >
                        {agregandoSerial === d.serialNumber ? (
                          <Spinner size={14} />
                        ) : (
                          <ShieldPlus className="size-4" />
                        )}
                      </Button>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex justify-end pt-1">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              onClick={() => setDetalle(false)}
              title="Contraer el detalle"
              aria-label="Contraer el detalle de los USB"
            >
              <ChevronUp className="size-4" />
            </Button>
          </div>
        </>
      ) : (
        /* El riel: pastillas cortas colgando bajo la fila, una
           por dispositivo (nombre corto y punto de estado:
           verde si está permitido, rojo si está bloqueado).
           Con 3 o más, el riel enseña solo la primera y un
           «+N más»; cualquier pastilla abre el detalle. */
        <div
          className="flex flex-wrap items-center gap-2"
          aria-label={`USB conectados en ${computer.name}`}
        >
          {(dispositivos.length >= 3
            ? dispositivos.slice(0, 1)
            : dispositivos
          ).map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => setDetalle(true)}
              title={`${nombreCorto(d)} · ${d.isWhitelisted ? "Permitido" : "Bloqueado"} — ver el detalle`}
              className="inline-flex max-w-48 items-center gap-1.5 border border-border px-2 py-1 text-xs text-foreground transition-colors hover:border-[var(--acero)]/60"
            >
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  d.isWhitelisted ? "bg-emerald-500" : "bg-rose-500",
                )}
              />
              <span className="truncate">{nombreCorto(d)}</span>
            </button>
          ))}
          {dispositivos.length >= 3 && (
            <button
              type="button"
              onClick={() => setDetalle(true)}
              title="Ver todos los dispositivos conectados"
              className="inline-flex items-center border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-[var(--acero)]/60 hover:text-foreground"
            >
              +{dispositivos.length - 1} más
            </button>
          )}
        </div>
      )}
    </div>
  );
}
