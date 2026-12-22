"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { motion } from "framer-motion";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  KeyRound,
  OctagonX,
  RotateCw,
  Router,
  Trash2,
  Usb,
  Wifi,
} from "lucide-react";
import { HttpError } from "@/lib/http";
import * as equiposApi from "@/lib/api/equipos";
import { useToast } from "@/hooks/use-toast";
import { Computer, formatDateTime, haceCuanto } from "./types";
import { OrdenarPor } from "./OrdenarPor";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DashboardPagination } from "./DashboardPagination";
import {
  BulkBar,
  PageCheckbox,
  RowCheckbox,
  useBulkSelection,
} from "./BulkSelection";
import { useTableSort } from "@/hooks/useTableSort";
import { useBusqueda } from "@/hooks/useBusqueda";
import { CampoBusqueda } from "@/components/shared/CampoBusqueda";
import { UsbEnFila } from "./UsbEnFila";
import { Spinner } from "@/components/ui/spinner";
import { InstallTaskDialog } from "./InstallTaskDialog";
import { CredentialDialog } from "./CredentialDialog";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Rocket } from "lucide-react";

interface Props {
  computers: Computer[];
  loading: boolean;
  onDelete?: (id: string) => Promise<void> | void;
  onBulkDelete?: (ids: string[]) => Promise<void> | void;
}

// Columnas de la tabla de equipos: la cabecera y cada fila
// comparten esta rejilla para que los valores queden alineados
// en columnas en vez de apilados dentro de la fila. La columna
// de servicio es la píldora de ancho fijo (148 px) y la de
// acciones la caja fija de iconos (136 px): con anchos que no
// dependen del texto, la fila no se corre ni se aplasta cuando
// un estado cambia (al reiniciar, por ejemplo). «Última
// conexión» y «Registro» comparten una sola columna apilada,
// y ese hueco va al nombre del equipo, que ya no se corta.
const GRID =
  "md:grid md:grid-cols-[1.75rem_minmax(10rem,1.2fr)_9.25rem_minmax(15rem,1.5fr)_minmax(11rem,0.9fr)_8.5rem] md:items-center md:gap-x-5";

const COLUMNAS_ORDEN: { key: keyof Computer; label: string }[] = [
  { key: "name", label: "Nombre" },
  { key: "ipAddress", label: "Dirección IP" },
  { key: "isActive", label: "Servicio" },
  { key: "lastSeen", label: "Última conexión" },
  { key: "createdAt", label: "Registro" },
];

// Campos por los que busca el campo de búsqueda. Constante de
// módulo a propósito: `useBusqueda` memoiza su índice por la
// identidad de esta lista.
const CAMPOS_BUSQUEDA: readonly (keyof Computer)[] = ["name", "ipAddress"];

/**
 * El estado del servicio como píldora de ancho fijo (148 px,
 * la columna entera): el estado «Reiniciando», con su ruleta,
 * vive DENTRO de la píldora, así que al reiniciar ninguna
 * columna se desplaza ni se aplasta. El dato sale de la señal
 * del agente (GET /api/computers lo deriva de lastSeen): el
 * agente ES el servicio.
 */
function PildoraServicio({
  computer,
  reiniciando,
}: {
  computer: Computer;
  reiniciando: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex w-[9.25rem] items-center gap-2 border px-2.5 py-1.5 text-sm",
        reiniciando
          ? "border-[var(--acero)]/60 text-[var(--acero)]"
          : computer.isActive
            ? "border-border text-foreground"
            : "border-border text-muted-foreground",
      )}
    >
      {reiniciando ? (
        <Spinner size={14} />
      ) : (
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            computer.isActive
              ? "bg-emerald-500"
              : "bg-muted-foreground/40",
          )}
        />
      )}
      <span className="truncate">
        {reiniciando
          ? "Reiniciando"
          : computer.isActive
            ? "En ejecución"
            : "Sin señal"}
      </span>
    </span>
  );
}

export function ComputersTab({ computers, loading, onDelete, onBulkDelete }: Props) {
  const { toast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [instalarAbierto, setInstalarAbierto] = useState(false);
  const [actualizandoId, setActualizandoId] = useState<string | null>(null);
  const [ordenesCreadas, setOrdenesCreadas] = useState<ReadonlySet<string>>(
    new Set(),
  );

  const actualizarAgente = useCallback(
    async (computer: Computer) => {
      try {
        setActualizandoId(computer.id);
        await equiposApi.crearOrdenActualizacion(computer.name);
        setOrdenesCreadas((prev) => new Set(prev).add(computer.id));
        toast({
          title: "Orden de actualización creada",
          description: `${computer.name} se actualizará solo por su canal en cuanto recoja la orden.`,
        });
      } catch (error) {
        // HttpError trae el motivo del servidor; el resto es
        // que el panel no respondió.
        if (error instanceof HttpError) {
          toast({
            title: "No se pudo crear la orden",
            description:
              error.message || "El panel no aceptó la orden de actualización.",
            variant: "destructive",
          });
        } else {
          toast({
            title: "No se pudo contactar con el panel",
            variant: "destructive",
          });
        }
      } finally {
        setActualizandoId(null);
      }
    },
    [toast],
  );

  // Detener el apagado desde el panel: se confirma en un
  // diálogo y se crea la orden «cancelar-apagado»; el agente la
  // recoge en segundos porque, con la cuenta en curso, su
  // sondeo de configuración corre acelerado.
  const [pendingDetener, setPendingDetener] = useState<Computer | null>(null);
  const [deteniendoId, setDeteniendoId] = useState<string | null>(null);
  const [apagadosDetenidos, setApagadosDetenidos] = useState<ReadonlySet<string>>(
    new Set(),
  );

  const detenerApagado = useCallback(
    async (computer: Computer) => {
      try {
        setDeteniendoId(computer.id);
        await equiposApi.cancelarApagado(computer.id);
        setApagadosDetenidos((prev) => new Set(prev).add(computer.id));
        setPendingDetener(null);
        toast({
          title: "Orden de detener el apagado enviada",
          description: `${computer.name} cancelará la cuenta atrás en cuanto recoja la orden (segundos).`,
        });
      } catch (error) {
        if (error instanceof HttpError) {
          toast({
            title: "No se pudo crear la orden",
            description:
              error.message || "El panel no aceptó la orden de detener el apagado.",
            variant: "destructive",
          });
        } else {
          toast({
            title: "No se pudo contactar con el panel",
            variant: "destructive",
          });
        }
      } finally {
        setDeteniendoId(null);
      }
    },
    [toast],
  );
  const [busqueda, setBusqueda] = useState("");
  const [tokenAbierto, setTokenAbierto] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // La eliminación se confirma en la propia fila (una franja
  // bajo sus celdas), sin ventana modal: aquí va el equipo que
  // está en ese paso, si lo hay.
  const [confirmandoEliminarId, setConfirmandoEliminarId] = useState<
    string | null
  >(null);
  // Equipo cuya franja de USB conectados está desplegada en su
  // fila (riel de pastillas + detalle), si la hay.
  const [usbAbiertoId, setUsbAbiertoId] = useState<string | null>(null);

  const { sortedData, sortConfig, requestSort } =
    useTableSort<Computer>(computers);

  const bulk = useBulkSelection();
  const [bulkBusy, setBulkBusy] = useState(false);

  const handleBulkConfirm = useCallback(async () => {
    if (!onBulkDelete || bulk.count === 0) return;
    try {
      setBulkBusy(true);
      await onBulkDelete([...bulk.selected]);
      bulk.clear();
    } catch (error) {
      console.error("Error al eliminar equipos por lotes", error);
    } finally {
      setBulkBusy(false);
    }
  }, [onBulkDelete, bulk]);

  // Reiniciar el servicio del agente a distancia (botón de la
  // fila o de la selección): crea la orden «reiniciar» y el
  // agente, al recogerla, se reinicia y relee la configuración
  // al arrancar — los ajustes guardados quedan aplicados al
  // momento —. Mientras la orden vive, el servidor lo dice con
  // reinicioEnCurso y el botón enseña su ruleta.
  const [reiniciandoIds, setReiniciandoIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [reiniciandoBulk, setReiniciandoBulk] = useState(false);

  const reiniciarServicio = useCallback(
    async (objetivos: Computer[]) => {
      if (objetivos.length === 0) return;
      const ids = objetivos.map((c) => c.id);
      const esBulk = objetivos.length > 1;
      if (esBulk) setReiniciandoBulk(true);
      else
        setReiniciandoIds((prev) => new Set(prev).add(ids[0]));
      try {
        const datos = await equiposApi.reiniciarServicio(ids);
        const creadas = datos.creadas ?? [];
        const omitidas = datos.omitidas ?? [];
        if (!esBulk) {
          if (creadas.length === 1) {
            toast({
              title: "Reinicio en curso",
              description: `${creadas[0].pcName} reiniciará su servicio y aplicará la configuración al arrancar.`,
            });
          } else {
            toast({
              title: "Sin reinicio",
              description:
                omitidas[0]?.motivo || "El equipo no aceptó la orden.",
              variant: "destructive",
            });
          }
        } else {
          toast({
            title: `Reinicio en curso en ${creadas.length} equipo(s)`,
            description:
              omitidas.length > 0
                ? `${omitidas.length} omitido(s): ${omitidas
                    .map((o) => o.motivo)
                    .filter((v, i, a) => a.indexOf(v) === i)
                    .join("; ")}.`
                : "Cada servicio aplicará la configuración al arrancar.",
          });
          if (creadas.length > 0) bulk.clear();
        }
      } catch (error) {
        if (error instanceof HttpError) {
          toast({
            title: "No se pudo crear la orden",
            description:
              error.message || "El panel no aceptó la orden de reinicio.",
            variant: "destructive",
          });
        } else {
          toast({
            title: "No se pudo contactar con el panel",
            variant: "destructive",
          });
        }
      } finally {
        if (esBulk) setReiniciandoBulk(false);
        else
          setReiniciandoIds((prev) => {
            const next = new Set(prev);
            next.delete(ids[0]);
            return next;
          });
      }
    },
    [toast, bulk],
  );

  const quickStats = useMemo(() => {
    if (loading) {
      return [
        { label: "Servicio activo", value: "--" },
        { label: "Inventario", value: "--" },
      ];
    }

    const activeCount = sortedData.filter(
      (computer) => computer.isActive,
    ).length;
    const total = sortedData.length;

    const porActualizar = sortedData.filter(
      (computer) => computer.actualizacionDisponible,
    ).length;
    return [
      { label: "Servicio activo", value: activeCount.toString() },
      { label: "Inventario", value: total.toString() },
      { label: "Por actualizar", value: porActualizar.toString() },
    ];
  }, [sortedData, loading]);

  const pageCount = useMemo(() => {
    if (sortedData.length === 0) return 1;
    return Math.max(1, Math.ceil(sortedData.length / Math.max(pageSize, 1)));
  }, [sortedData.length, pageSize]);

  // Ajuste durante el render: si la página queda fuera de rango
  // (menos equipos que antes), se baja a la última válida.
  if (page > pageCount) {
    setPage(pageCount);
  }

  const handlePageChange = useCallback(
    (nextPage: number) => {
      const clamped = Math.min(Math.max(nextPage, 1), pageCount);
      setPage(clamped);
    },
    [pageCount],
  );

  const handlePageSizeChange = useCallback((nextSize: number) => {
    setPageSize(nextSize);
    setPage(1);
  }, []);

  // Filtrado con el hook compartido: índice normalizado una vez
  // por dataset y consulta diferida (antes se re-normalizaba
  // cada campo en cada pulsación).
  const filtrados = useBusqueda(sortedData, busqueda, CAMPOS_BUSQUEDA);

  // Al cambiar la búsqueda se vuelve a la primera página
  // (ajuste durante el render al cambiar el valor anterior).
  const [prevBusqueda, setPrevBusqueda] = useState(busqueda);
  if (busqueda !== prevBusqueda) {
    setPrevBusqueda(busqueda);
    setPage(1);
  }

  const paginatedComputers = useMemo(() => {
    if (filtrados.length === 0) return [];
    const start = (page - 1) * pageSize;
    return filtrados.slice(start, start + pageSize);
  }, [filtrados, page, pageSize]);

  const handleConfirmDelete = useCallback(
    async (computer: Computer) => {
      if (!onDelete) return;

      try {
        setDeletingId(computer.id);
        await onDelete(computer.id);
        setConfirmandoEliminarId(null);
      } catch (error) {
        console.error("Error al eliminar computadora", error);
      } finally {
        setDeletingId(null);
      }
    },
    [onDelete],
  );

  // El botón del token vive fuera de la lista: tiene que verse
  // también sin equipos, porque el diálogo es justamente la vía
  // para dar de alta el primer equipo (crea su fila al generar).
  const botonTokenAgente = (
    <Button
      type="button"
      variant="outline"
      className="rounded-none"
      onClick={() => setTokenAbierto(true)}
    >
      <KeyRound className="mr-2 size-4" />
      Credencial del equipo
    </Button>
  );

  return (
    <motion.section
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: "easeOut" }}
      className="w-full"
      data-tour="computers-main"
    >
      {/* ── Cabecera plana ── */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="flex flex-1 flex-col">
          <h2 className="font-display text-[1.7rem] font-bold leading-tight text-foreground">
            Registro de agentes
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Inventario de equipos con el agente USB instalado y el estado de
            su servicio.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-5 pb-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Wifi className="size-3.5 text-[var(--acero)]" />
            Estado de conectividad
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Router className="size-3.5 text-[var(--acero)]" />
            Agente USB
          </span>
        </div>
      </div>

      {/* ── Tira de cifras ── */}
      <div className="mt-8 flex flex-wrap gap-x-14 gap-y-4 border-t border-border pt-5">
        {quickStats.map((stat) => (
          <div key={stat.label} className="flex items-baseline gap-3">
            <span className="font-display text-[1.7rem] font-bold leading-none tabular-nums text-foreground">
              {stat.value}
            </span>
            <span className="smallcaps text-muted-foreground">
              {stat.label}
            </span>
          </div>
        ))}
      </div>

      {loading ? (
        <div className="mt-4">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="border-t border-border py-6">
              <Skeleton className="h-5 w-52 rounded-none bg-muted/40" />
              <Skeleton className="mt-2.5 h-3 w-28 rounded-none bg-muted/40" />
            </div>
          ))}
        </div>
      ) : computers.length === 0 ? (
        <div className="mt-4 border-t border-border pt-6">
          <div className="flex items-start gap-3 text-sm text-muted-foreground">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--acero)]" />
            <p>
              No hay computadoras monitoreadas aún. Genera el token del
              primer equipo y cópialo en su agente: el equipo queda dado
              de alta en cuanto el agente se presenta con ese token.
            </p>
          </div>
          <div className="mt-4">{botonTokenAgente}</div>
        </div>
      ) : (
        <>
          {/* ── Ordenación y búsqueda ── */}
          <div className="mt-10 flex flex-wrap items-center gap-x-5 gap-y-2">
            {onBulkDelete && (
              <PageCheckbox
                pageIds={paginatedComputers.map((c) => c.id)}
                selected={bulk.selected}
                onChange={bulk.setMany}
              />
            )}
            {botonTokenAgente}
            <CampoBusqueda
              value={busqueda}
              onChange={setBusqueda}
              placeholder="Buscar por nombre o IP"
              className="order-last w-full sm:order-none sm:ml-auto sm:w-[220px]"
            />
            <OrdenarPor
              id="orden-equipos"
              columnas={COLUMNAS_ORDEN}
              sortConfig={sortConfig}
              onSort={requestSort}
            />
          </div>

          {/* ── La flota, como lista de registros ──
              Dim siblings, solo escritorio: al señalar una fila
              con el cursor o con el foco de teclado, esa fila se
              queda a plena opacidad, marca su izquierda con la
              rayita de acero y las hermanas bajan al 60 % para
              seguirla sin perder la lista. Sin señalamiento,
              todas normales y sin rayita. Clics, selección,
              ordenación, tooltips y acciones quedan intactos. */}
          <ul className="filas-dim mt-4 divide-y divide-border border-t border-border">
            {/* Cabecera de la tabla: las etiquetas se dicen una
                sola vez aquí y cada fila alinea sus valores en
                las mismas columnas, sin apilar dato sobre dato. */}
            <li aria-hidden className={`hidden pb-2 pt-1 ${GRID}`}>
              <span />
              <span className="smallcaps text-muted-foreground/70">Equipo</span>
              <span className="smallcaps text-muted-foreground/70">Servicio</span>
              <span className="smallcaps text-muted-foreground/70">
                Versión del agente
              </span>
              <span className="smallcaps text-muted-foreground/70">
                Conexión · Registro
              </span>
              <span className="smallcaps text-right text-muted-foreground/70">
                Acciones
              </span>
            </li>
            {paginatedComputers.map((computer) => {
              const canViewUsb = computer.isActive;
              const eliminando = deletingId === computer.id;
              // El reinicio manda en la fila: vive en la píldora
              // de servicio y en la barra de progreso del borde,
              // sin tocar el ancho de ninguna columna.
              const reiniciandoFila =
                Boolean(computer.reinicioEnCurso) ||
                reiniciandoIds.has(computer.id);
              const usbAbierto = usbAbiertoId === computer.id;
              const confirmandoEliminar =
                confirmandoEliminarId === computer.id;
              return (
                <li
                  key={computer.id}
                  className={`fila-dim relative flex flex-col gap-3 py-4 ${GRID} md:gap-y-0`}
                >
                  {onBulkDelete && (
                    <div>
                      <RowCheckbox
                        checked={bulk.selected.has(computer.id)}
                        onChange={() => bulk.toggle(computer.id)}
                        label={`Seleccionar ${computer.name}`}
                      />
                    </div>
                  )}

                  {/* Nombre e IP */}
                  <div className="min-w-0">
                    <p className="font-display truncate text-xl font-bold leading-snug text-foreground">
                      {computer.name}
                    </p>
                    <p className="mt-1 font-mono text-xs text-muted-foreground">
                      {computer.ipAddress}
                    </p>
                  </div>

                  {/* Servicio: la píldora de ancho fijo. Antes
                      había además un «Servicio: 200 OK / Sin
                      respuesta» de una sonda al :5001 que nunca
                      podía responder — era el mismo dato dos
                      veces y una de las dos mentía. Bajo la
                      píldora, la cuenta atrás de apagado en curso
                      con su botón de detener (solo icono). */}
                  <div className="flex w-[9.25rem] flex-col items-start gap-1.5">
                    <PildoraServicio
                      computer={computer}
                      reiniciando={reiniciandoFila}
                    />
                    {computer.apagadoEnCurso && (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="inline-flex items-center border border-rose-600/60 px-1.5 py-0.5 text-[0.6875rem] font-semibold text-rose-700 dark:text-rose-500">
                          Apagado en curso
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          disabled={
                            deteniendoId === computer.id ||
                            apagadosDetenidos.has(computer.id)
                          }
                          onClick={() => setPendingDetener(computer)}
                          aria-label={`Detener el apagado en ${computer.name}`}
                          title={
                            apagadosDetenidos.has(computer.id)
                              ? "Orden de detener el apagado enviada"
                              : "Detener la cuenta atrás de apagado"
                          }
                          className="size-7 text-rose-700 hover:text-rose-700 dark:text-rose-500 dark:hover:text-rose-500"
                        >
                          {deteniendoId === computer.id ? (
                            <Spinner size={14} />
                          ) : apagadosDetenidos.has(computer.id) ? (
                            <Check className="size-4" />
                          ) : (
                            <OctagonX className="size-4" />
                          )}
                        </Button>
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      <span className="text-sm font-medium text-foreground">
                        {computer.agentVersion
                          ? `v${computer.agentVersion}`
                          : "Sin anunciar"}
                      </span>
                      {computer.actualizacionDisponible && (
                        <>
                          <span className="inline-flex items-center border border-amber-600/50 px-1.5 py-0.5 text-[0.6875rem] font-medium text-amber-700 dark:text-amber-500">
                            Actualización disponible
                            {computer.versionPaquete
                              ? ` · v${computer.versionPaquete}`
                              : ""}
                          </span>
                          {/* Actualizar: solo icono, como todas
                              las acciones de la fila. */}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={
                              actualizandoId === computer.id ||
                              ordenesCreadas.has(computer.id)
                            }
                            onClick={() => void actualizarAgente(computer)}
                            aria-label={`Actualizar el agente de ${computer.name}`}
                            title={
                              ordenesCreadas.has(computer.id)
                                ? "Orden de actualización creada"
                                : `Actualizar el agente${computer.versionPaquete ? ` a la v${computer.versionPaquete}` : ""}`
                            }
                            className="size-8 text-[var(--acero)] hover:text-[var(--acero)]"
                          >
                            {actualizandoId === computer.id ? (
                              <Spinner size={14} />
                            ) : ordenesCreadas.has(computer.id) ? (
                              <Check className="size-4" />
                            ) : (
                              <ArrowUpCircle className="size-4" />
                            )}
                          </Button>
                        </>
                      )}
                    </div>
                    <p className="mt-1 text-[0.6875rem] text-muted-foreground">
                      {computer.lastConfigAt
                        ? `Ajustes pedidos ${haceCuanto(computer.lastConfigAt)}`
                        : "Ajustes sin pedir aún"}
                    </p>
                  </div>

                  {/* Conexión y registro en una sola columna
                      apilada: la última conexión manda y el
                      registro va debajo, más pequeño. El hueco
                      que libera la fusión es para el nombre. */}
                  <div className="min-w-0">
                    <span className="block text-sm tabular-nums text-foreground">
                      {computer.lastSeen
                        ? formatDateTime(computer.lastSeen)
                        : "Nunca"}
                    </span>
                    <span className="mt-1 block text-[0.6875rem] tabular-nums text-muted-foreground">
                      Registro: {formatDateTime(computer.createdAt)}
                    </span>
                  </div>

                  {/* Acciones: solo iconos en la caja fija de
                      136 px — Ver USB, Reiniciar y Eliminar,
                      cada uno con su tooltip. Ninguna acción de
                      la fila va como palabra suelta. */}
                  <div className="flex w-[8.5rem] items-center justify-end gap-1">
                    {bulk.count === 0 && (
                      <>
                        <span className="relative inline-flex">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={!canViewUsb}
                            onClick={() =>
                              setUsbAbiertoId(usbAbierto ? null : computer.id)
                            }
                            aria-label={`Ver USB de ${computer.name}`}
                            aria-expanded={usbAbierto}
                            title="Ver USB conectados"
                            className="size-10"
                          >
                            <Usb className="size-5" />
                          </Button>
                          {(computer.usbConectados ?? 0) > 0 && (
                            <span
                              aria-hidden
                              className="absolute -right-0.5 -top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--acero)] px-1 text-[0.625rem] font-bold tabular-nums text-white"
                            >
                              {computer.usbConectados}
                            </span>
                          )}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          disabled={reiniciandoFila}
                          onClick={() => void reiniciarServicio([computer])}
                          aria-label={`Reiniciar el servicio en ${computer.name}`}
                          title="Reiniciar el servicio del agente: al arrancar aplica la configuración guardada"
                          className="size-10"
                        >
                          {reiniciandoFila ? (
                            <Spinner size={16} />
                          ) : (
                            <RotateCw className="size-5" />
                          )}
                        </Button>
                        {onDelete && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={eliminando}
                            onClick={() =>
                              setConfirmandoEliminarId(
                                confirmandoEliminar ? null : computer.id,
                              )
                            }
                            aria-label={`Eliminar ${computer.name}`}
                            aria-expanded={confirmandoEliminar}
                            title="Eliminar equipo"
                            className="size-10 text-destructive hover:text-destructive"
                          >
                            {eliminando ? (
                              <Spinner size={16} />
                            ) : (
                              <Trash2 className="size-5" />
                            )}
                          </Button>
                        )}
                      </>
                    )}
                  </div>

                  {/* Confirmación de eliminar en su sitio: una
                      franja de la propia fila, sin ventana. */}
                  {confirmandoEliminar && (
                    <div className="md:col-span-full">
                      <div className="flex flex-wrap items-center gap-3 border border-destructive/40 bg-destructive/5 px-3 py-2.5">
                        <AlertTriangle className="size-4 shrink-0 text-destructive" />
                        <p className="min-w-0 flex-1 text-sm text-foreground">
                          ¿Eliminar {computer.name}? Desaparece del
                          panel y su credencial deja de valer; el
                          agente NO se desinstala de esa PC. Esta
                          acción no se puede deshacer.
                        </p>
                        <Button
                          type="button"
                          size="sm"
                          disabled={eliminando}
                          onClick={() => void handleConfirmDelete(computer)}
                          className="bg-rose-600 hover:bg-rose-700"
                        >
                          {eliminando ? "Eliminando..." : "Eliminar"}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={eliminando}
                          onClick={() => setConfirmandoEliminarId(null)}
                        >
                          Cancelar
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Los USB del equipo, desplegados en la fila:
                      el riel de pastillas y su detalle (UsbEnFila). */}
                  {usbAbierto && (
                    <div className="md:col-span-full">
                      <UsbEnFila computer={computer} />
                    </div>
                  )}

                  {/* Barra de progreso del reinicio: 2 px al
                      borde inferior de la fila mientras dura. */}
                  {reiniciandoFila && (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-[var(--acero)]/15"
                    >
                      <motion.span
                        className="block h-full w-1/3 bg-[var(--acero)]"
                        initial={{ x: "-100%" }}
                        animate={{ x: "300%" }}
                        transition={{
                          duration: 1.1,
                          repeat: Infinity,
                          ease: "easeInOut",
                        }}
                      />
                    </span>
                  )}
                </li>
              );
            })}
          </ul>

          {busqueda.trim() && filtrados.length === 0 && (
            <p className="border-t border-border pt-6 text-sm text-muted-foreground">
              Ningún equipo coincide con «{busqueda.trim()}».
            </p>
          )}

          {onBulkDelete && (
            <BulkBar
              count={bulk.count}
              unidad="equipo"
              busy={bulkBusy}
              onConfirm={() => void handleBulkConfirm()}
              onCancel={bulk.clear}
            />
          )}

          {bulk.count > 0 && (
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                disabled={reiniciandoBulk}
                onClick={() =>
                  void reiniciarServicio(
                    computers.filter((c) => bulk.selected.has(c.id)),
                  )
                }
              >
                {reiniciandoBulk ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Spinner size={14} />
                    Reiniciando
                  </span>
                ) : (
                  "Reiniciar el servicio en los seleccionados"
                )}
              </Button>
              <Button onClick={() => setInstalarAbierto(true)}>
                <Rocket className="mr-2 size-4" />
                Instalar el agente en los seleccionados
              </Button>
            </div>
          )}

          <InstallTaskDialog
            open={instalarAbierto}
            onOpenChange={setInstalarAbierto}
            destinos={computers
              .filter((c) => bulk.selected.has(c.id))
              .map((c) => ({ pcName: c.name, ip: c.ipAddress }))}
            onCreada={() => {
              bulk.clear();
              router.push("/admin/tasks");
            }}
          />

          {/* ── Paginación ── */}
            <DashboardPagination
              page={page}
              pageSize={pageSize}
              totalItems={filtrados.length}
              onPageChange={handlePageChange}
              onPageSizeChange={handlePageSizeChange}
              label="computadoras"
            />

        </>
      )}

      <AlertDialog
        open={Boolean(pendingDetener)}
        onOpenChange={(open) => {
          if (!open && deteniendoId === null) {
            setPendingDetener(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              ¿Detener el apagado en {pendingDetener?.name ?? "este equipo"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Se enviará la orden de cancelar la cuenta atrás de
              apagado a ese equipo. Mientras la cuenta corre, su
              agente pregunta por órdenes cada pocos segundos, así
              que la cancelación llega casi al momento. El
              dispositivo que la causó seguirá bloqueado; solo se
              detiene el apagado.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deteniendoId !== null}>
              Volver
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                pendingDetener && void detenerApagado(pendingDetener)
              }
              disabled={deteniendoId !== null}
              className="bg-rose-600 hover:bg-rose-700"
            >
              {deteniendoId !== null ? "Enviando..." : "Detener el apagado"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <CredentialDialog
        open={tokenAbierto}
        onOpenChange={setTokenAbierto}
        computers={computers}
      />
    </motion.section>
  );
}
