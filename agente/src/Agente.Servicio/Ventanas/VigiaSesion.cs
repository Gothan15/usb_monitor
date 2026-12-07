// -*- coding: utf-8 -*-
// El vigía de sesión: el proceso SIN ventana que captura la
// evidencia en la sesión del usuario (bloque 3 de la 2.2.0).
//
// Hasta la 2.1.3, el vigilante de la carpeta de evidencia y el
// disparador de la captura vivían DENTRO de la ventana del
// compañero: si el compañero no estaba (tarea de inicio fallida,
// proceso muerto), no había evidencia aunque el bloqueo y la
// sesión existieran. Ahora la evidencia tiene su propio proceso,
// lanzado y supervisado por el servicio con la misma mecánica
// que el compañero (LanzadorCompanero + ficha de vida), y la
// ventana del asistente deja de tener cualquier relación con
// ella: la única dependencia que queda es que exista sesión de
// usuario, que es física — sin escritorio no hay pantalla que
// fotografiar —.
//
// Su trabajo, en un sondeo de 1 s con vigilante de archivos de
// atajo, como hacía el compañero:
//  - Recoger las solicitudes que el servicio deja en la
//    carpeta `evidencia` y capturar cada una (las prioritarias
//    primero: son las de un apagado armado y tienen que ganar
//    a la cuenta atrás).
//  - Completar las fotos DIFERIDAS (la sesión estaba bloqueada
//    al capturar): ya no vencen a los 10 minutos. El vigía
//    custodia su propia copia del paquete en `diferidas` y la
//    completa en el primer desbloqueo en que la pantalla se
//    deje fotografiar, aunque sea tras el siguiente arranque y
//    aunque el servicio ya hubiera subido (y borrado) el
//    paquete original sin foto: la copia completada vuelve a
//    la carpeta y el panel actualiza la imagen de la evidencia
//    con esa segunda subida.
//  - Al capturar, retira un instante la ventana del compañero
//    si está en pantalla: la evidencia es el escritorio del
//    usuario, no el aviso de bloqueo.
using System.IO;
using System.Runtime.InteropServices;
using USBMonitor.Agente.Core;

namespace USBMonitor.Agente.Servicio.Ventanas;

/// <summary>Punto de entrada y bucle del vigía de sesión (modo «vigia»).</summary>
public static class VigiaSesion
{
    private static Mutex? _mutex;
    private static FileSystemWatcher? _vigilante;

    private static readonly object CerrojoTramitadas = new();
    private static readonly HashSet<string> Tramitadas = new();

    // Último intento de completar cada foto diferida: no hace
    // falta reintentarlo en cada sondeo de un segundo (salvo las
    // prioritarias, que se intentan en cada pasada).
    private static readonly Dictionary<string, DateTime> IntentosDiferida = new();

    /// <summary>
    /// Arranca el vigía: instancia única por sesión, su ficha de
    /// vida para el servicio y el bucle en un hilo STA (la
    /// captura usa WPF y UI Automation, que lo exigen).
    /// </summary>
    public static void Ejecutar()
    {
        RegistroVentanas.Configurar("vigia.log");

        bool creada;
        try
        {
            _mutex = new Mutex(true, @"Local\USBMonitorVigiaSesion", out creada);
        }
        catch (Exception ex)
        {
            RegistroVentanas.Error("No se pudo crear el Mutex del vigía de sesión.", ex);
            creada = true;
        }
        if (!creada)
        {
            RegistroVentanas.Advertencia(
                "Ya hay un vigía de sesión en marcha: este proceso sale.");
            try { _mutex?.Dispose(); } catch { /* Sin efecto. */ }
            _mutex = null;
            return;
        }

        // La captura (WPF/UI Automation) exige STA, como las
        // ventanas: si el hilo principal no lo es, se abre uno
        // dedicado y se espera a que termine, igual que hace
        // AppVentanas con las ventanas.
        if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
        {
            Exception? error = null;
            var hilo = new Thread(() =>
            {
                try { Bucle(); }
                catch (Exception ex) { error = ex; }
            });
            hilo.SetApartmentState(ApartmentState.STA);
            hilo.IsBackground = false;
            hilo.Name = "USBMonitor.VigiaSesion";
            hilo.Start();
            hilo.Join();
            if (error is not null) throw error;
            return;
        }
        Bucle();
    }

    private static void Bucle()
    {
        try
        {
            RegistroVentanas.Info($"Vigía de sesión iniciado, pid {Environment.ProcessId}.");
            VigiaSesionPid.Escribir(DatosVentanas.CarpetaDatos);
            var carpeta = GestorEvidencia.Carpeta(DatosVentanas.CarpetaDatos);
            Directory.CreateDirectory(carpeta);
            IniciarVigilanteArchivo(carpeta);
            while (true)
            {
                RevisarSolicitudes(carpeta);
                RevisarFotosDiferidas(carpeta);
                Thread.Sleep(1000);
            }
        }
        catch (Exception ex)
        {
            RegistroVentanas.Error("EL VIGÍA DE SESIÓN SE CERRÓ POR UN ERROR", ex);
            throw;
        }
        finally
        {
            try { _vigilante?.Dispose(); } catch { /* cierre best-effort */ }
            VigiaSesionPid.Borrar(DatosVentanas.CarpetaDatos);
            try { _mutex?.ReleaseMutex(); } catch { /* Puede no ser dueño en una salida rara. */ }
            try { _mutex?.Dispose(); } catch { /* Sin efecto. */ }
            _mutex = null;
        }
    }

    /// <summary>
    /// Vigilante de la carpeta: una solicitud nueva no espera al
    /// sondeo de 1 s (la pantalla cambia). El sondeo queda de
    /// respaldo, como con pending_local.json en el compañero.
    /// </summary>
    private static void IniciarVigilanteArchivo(string carpeta)
    {
        try
        {
            _vigilante = new FileSystemWatcher(carpeta)
            {
                Filter = "*.solicitud.json",
                NotifyFilter = NotifyFilters.LastWrite |
                               NotifyFilters.FileName |
                               NotifyFilters.Size,
                EnableRaisingEvents = true,
            };
            _vigilante.Created += (_, _) =>
            {
                try { RevisarSolicitudes(carpeta); }
                catch { /* el sondeo de 1 s lo recoge igual */ }
            };
        }
        catch (Exception ex)
        {
            RegistroVentanas.Error(
                "Sin vigilante de la carpeta de evidencia; queda el sondeo.", ex);
        }
    }

    /// <summary>
    /// Recoge las solicitudes nuevas y captura cada una. Las
    /// prioritarias van primero: su bloqueo tiene un apagado
    /// armado y la foto tiene que ganar a la cuenta atrás.
    /// </summary>
    private static void RevisarSolicitudes(string carpeta)
    {
        try
        {
            var solicitudes = GestorEvidencia.ListarSolicitudes(carpeta)
                .OrderByDescending(s => s.Prioritaria)
                .ToList();
            foreach (var solicitud in solicitudes)
            {
                // La identidad tramitada es la de la INSTANCIA:
                // dos bloqueos del mismo dispositivo son dos
                // fotos, no una.
                var segura = GestorEvidencia.ClaveArchivo(
                    solicitud.Clave, solicitud.Instancia);
                lock (CerrojoTramitadas)
                {
                    if (!Tramitadas.Add(segura)) continue;
                }
                CapturarEvidencia(carpeta, solicitud);
            }
        }
        catch (Exception ex)
        {
            RegistroVentanas.Error("No se pudo revisar la carpeta de evidencia.", ex);
        }
    }

    /// <summary>
    /// Captura la foto del momento de un bloqueo y deja el
    /// paquete en la carpeta para que el servicio lo suba. Si la
    /// ventana del compañero está en pantalla, se retira un
    /// instante antes de la foto. Si la captura entera fallara,
    /// el paquete sale igual, sin imagen y con la nota — el
    /// panel prefiere una evidencia parcial a ninguna —. Y si la
    /// foto quedó diferida, el vigía custodia su copia para
    /// completarla en el primer desbloqueo.
    /// </summary>
    private static void CapturarEvidencia(string carpeta, SolicitudEvidencia solicitud)
    {
        var ventanaCompanero = OcultarVentanaCompanero();
        try
        {
            if (ventanaCompanero != IntPtr.Zero) Thread.Sleep(120);

            PaqueteEvidencia paquete;
            try
            {
                paquete = CapturadorEvidencia.Capturar(solicitud);
            }
            catch (Exception ex)
            {
                RegistroVentanas.Error("La captura de evidencia falló.", ex);
                paquete = new PaqueteEvidencia
                {
                    Clave = solicitud.Clave,
                    Serial = solicitud.Serial,
                    Instancia = solicitud.Instancia,
                    BloqueoId = solicitud.BloqueoId,
                    Prioritaria = solicitud.Prioritaria,
                    CapturedAt = DateTime.UtcNow.ToString("o"),
                    Nota = $"La captura falló en el equipo: {ex.Message}",
                };
            }

            GestorEvidencia.GuardarPaquete(carpeta, paquete);
            GestorEvidencia.BorrarSolicitud(carpeta, solicitud.Clave, solicitud.Instancia);
            if (paquete.FotoPendiente)
            {
                // La copia custodiada: aunque el servicio suba el
                // paquete sin foto y lo borre, la foto aún podrá
                // completarse y llegar como segunda subida.
                GestorEvidencia.GuardarDiferida(carpeta, paquete);
            }
            RegistroVentanas.Info(
                $"Evidencia capturada para el bloqueo del serial {solicitud.Serial}.");
        }
        catch (Exception ex)
        {
            RegistroVentanas.Error("No se pudo completar la captura de evidencia.", ex);
        }
        finally
        {
            RestaurarVentanaCompanero(ventanaCompanero);
        }
    }

    /// <summary>
    /// Las fotos que quedaron diferidas (la sesión estaba
    /// bloqueada al capturar): si la sesión ya se desbloqueó, la
    /// pantalla se deja fotografiar y el paquete se completa.
    /// SIN vencimiento de 10 minutos (ese era el agujero del
    /// bloque 3): un apagado o un cierre de sesión ya no matan
    /// la foto; se completa en el primer desbloqueo tras el
    /// siguiente arranque, con la nota de retraso que la propia
    /// captura anota.
    /// </summary>
    private static void RevisarFotosDiferidas(string carpeta)
    {
        try
        {
            // Adopción: un paquete diferido que aún no tenga
            // copia custodiada (lo dejó el compañero de una
            // versión anterior, o el vigía murió entre capturar
            // y custodiar) la gana ahora.
            var custodiadas = GestorEvidencia.ListarDiferidas(carpeta)
                .Select(p => GestorEvidencia.ClaveArchivo(p.Clave, p.Instancia))
                .ToHashSet();
            foreach (var paquete in GestorEvidencia.ListarPaquetes(carpeta))
            {
                if (!paquete.FotoPendiente) continue;
                var identidad = GestorEvidencia.ClaveArchivo(
                    paquete.Clave, paquete.Instancia);
                if (custodiadas.Add(identidad))
                    GestorEvidencia.GuardarDiferida(carpeta, paquete);
            }
            // La custodia también tiene tope: es una papelera de
            // espera, no un archivo infinito.
            GestorEvidencia.AplicarTopePaquetes(
                GestorEvidencia.CarpetaDiferidas(carpeta), 20);

            foreach (var diferida in GestorEvidencia.ListarDiferidas(carpeta))
            {
                var identidad = GestorEvidencia.ClaveArchivo(
                    diferida.Clave, diferida.Instancia);
                if (!diferida.Prioritaria &&
                    IntentosDiferida.TryGetValue(identidad, out var ultimo) &&
                    DateTime.UtcNow - ultimo < TimeSpan.FromSeconds(15))
                    continue;
                IntentosDiferida[identidad] = DateTime.UtcNow;
                CompletarFotoDiferida(carpeta, diferida);
            }
        }
        catch (Exception ex)
        {
            RegistroVentanas.Error("No se pudieron revisar las fotos diferidas.", ex);
        }
    }

    /// <summary>
    /// Completa la foto de una copia diferida: el mismo baile
    /// que la captura inicial (la ventana del compañero se
    /// retira un instante para no salir en la foto) y el paquete
    /// completado vuelve a la carpeta principal. Si el original
    /// sigue ahí, lo sustituye; si el servicio ya lo subió sin
    /// foto y lo borró, el paquete renace con la foto y el
    /// servicio lo sube como segunda subida del mismo bloqueo:
    /// el panel actualiza la imagen de la evidencia en vez de
    /// duplicarla.
    /// </summary>
    private static void CompletarFotoDiferida(string carpeta, PaqueteEvidencia diferida)
    {
        var ventanaCompanero = OcultarVentanaCompanero();
        try
        {
            if (ventanaCompanero != IntPtr.Zero) Thread.Sleep(120);
            if (!CapturadorEvidencia.CompletarFoto(diferida)) return;
            GestorEvidencia.GuardarPaquete(carpeta, diferida);
            GestorEvidencia.BorrarDiferida(carpeta, diferida.Clave, diferida.Instancia);
            IntentosDiferida.Remove(
                GestorEvidencia.ClaveArchivo(diferida.Clave, diferida.Instancia));
            RegistroVentanas.Info(
                $"Foto diferida completada para el bloqueo del serial {diferida.Serial}.");
        }
        catch (Exception ex)
        {
            RegistroVentanas.Error("No se pudo completar la foto diferida.", ex);
        }
        finally
        {
            RestaurarVentanaCompanero(ventanaCompanero);
        }
    }

    // ── la ventana del compañero, fuera de la foto ───────────────

    private delegate bool DelegadoEnumVentanas(IntPtr ventana, IntPtr parametro);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(DelegadoEnumVentanas delegado, IntPtr parametro);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr ventana, out uint procesoId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr ventana);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr ventana);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr ventana, int comando);

    private const int SwHide = 0;
    private const int SwShow = 5;

    /// <summary>
    /// Retira la ventana del compañero si está en pantalla (la
    /// evidencia es el escritorio, no el aviso) y devuelve su
    /// handle para restaurarla tras la captura; IntPtr.Zero si
    /// no había ventana visible. El compañero se localiza por
    /// su ficha de vida, no por el título.
    /// </summary>
    private static IntPtr OcultarVentanaCompanero()
    {
        try
        {
            var ficha = CompaneroPid.Leer(DatosVentanas.CarpetaDatos);
            if (ficha is null || ficha.Pid <= 0) return IntPtr.Zero;
            IntPtr encontrada = IntPtr.Zero;
            EnumWindows((ventana, _) =>
            {
                if (GetWindowThreadProcessId(ventana, out var pid) != 0 &&
                    pid == (uint)ficha.Pid && IsWindowVisible(ventana))
                {
                    encontrada = ventana;
                    return false; // basta la primera: la ventana principal
                }
                return true;
            }, IntPtr.Zero);
            if (encontrada != IntPtr.Zero)
                ShowWindow(encontrada, SwHide);
            return encontrada;
        }
        catch
        {
            // Sin retirada no pasa nada grave: la foto puede
            // incluir el aviso, pero la evidencia no se pierde.
            return IntPtr.Zero;
        }
    }

    /// <summary>Devuelve a la pantalla la ventana retirada para la foto.</summary>
    private static void RestaurarVentanaCompanero(IntPtr ventana)
    {
        try
        {
            if (ventana != IntPtr.Zero && IsWindow(ventana))
                ShowWindow(ventana, SwShow);
        }
        catch
        {
            // Best-effort: el compañero se repinta solo en su
            // próximo refresco si algo cambió.
        }
    }
}
