// -*- coding: utf-8 -*-
// Notificaciones nativas de dispositivos de Windows (bloque 1 de
// la 2.2.0): la fuente primaria de eventos de conexión y
// extracción, la misma que usa el Explorador.
//
// Hasta la 2.1.3 la detección colgaba de WMI: la enumeración
// Win32_DiskDrive como fuente y Win32_DeviceChangeEvent como
// despertador. WMI es la capa más floja de Windows para esto:
// sus avisos se pierden o se duplican cuando un disco se
// re-enumera tras desbloquear, y de esa flojera nació la ventana
// anti-parpadeo de 90 s que dejó un desbloqueo trabado.
//
// Esto es la vía del núcleo: RegisterDeviceNotification sobre
// las interfaces de VOLUMEN y de DISCO. El aviso llega al
// instante y no parpadea al re-enumerar. Como el agente es un
// servicio sin ventana, el registro se hace sobre una ventana
// de mensajes (message-only, HWND_MESSAGE) en un hilo dedicado
// con su bomba de mensajes: vive en la sesión 0, invisible para
// todo el mundo, y solo existe para recibir WM_DEVICECHANGE.
// (El plan decía «con el handle de servicio»: el host genérico
// de .NET no expone ese handle a la aplicación, y registrarse
// por la ventana de mensajes es la vía equivalente que el
// propio Windows ofrece a los servicios.)
//
// WMI no desaparece: la enumeración queda como barrido de
// verificación periódico que reconcilia lo que el agente cree
// con lo que hay conectado, y un ajuste interno de server.json
// («deteccionNativa»: "0") vuelve a la detección por WMI sin
// reinstalar si la nativa diera problemas en algún equipo.
using System.Runtime.InteropServices;
using USBMonitor.Agente.Core;

namespace USBMonitor.Agente.Servicio;

/// <summary>
/// Avisos nativos de llegada/extracción de volúmenes y discos.
/// Al llegar un WM_DEVICECHANGE relevante invoca el callback
/// (en su propio hilo: el callback solo debe despertar trabajo,
/// nunca hacerlo en línea).
/// </summary>
public sealed class NotificadorDispositivos : IDisposable
{
    private static readonly Registrador Log = Registro.Obtener("dispositivos");

    // Interfaces de dispositivo vigiladas: volúmenes (las letras
    // que el Explorador monta) y discos (el hardware en sí).
    private static readonly Guid GuidVolumenes =
        new("53F5630D-B6BF-11D0-94F2-00A0C91EFB8B");
    private static readonly Guid GuidDiscos =
        new("53F56307-B6BF-11D0-94F2-00A0C91EFB8B");

    private const int WmDeviceChange = 0x0219;
    private const int WmQuit = 0x0012;
    private const int DbtDeviceArrival = 0x8000;
    private const int DbtDeviceRemoveComplete = 0x8004;
    private const int DbtDevNodesChanged = 0x0007;
    private const int DbtDevTypDeviceInterface = 0x00000005;
    private static readonly IntPtr HwndMessage = new(-3);

    private readonly Action _alCambiar;
    // La referencia al delegado tiene que vivir en un campo: si
    // el recolector lo recoge, la ventana se queda sin
    // procedimiento y el proceso muere al primer aviso.
    private readonly DelegadoVentana _procedimiento;
    private readonly ManualResetEventSlim _listo = new(false);
    private readonly List<IntPtr> _registros = new();
    private Thread? _hilo;
    private uint _idHilo;
    private IntPtr _ventana;
    private bool _arrancado;

    public NotificadorDispositivos(Action alCambiar)
    {
        _alCambiar = alCambiar;
        _procedimiento = ProcedimientoVentana;
    }

    /// <summary>
    /// Arranca el hilo de notificaciones y espera a saber si el
    /// registro funcionó. False = la vía nativa no está en este
    /// equipo; quien llama sigue con WMI, como antes.
    /// </summary>
    public bool Iniciar()
    {
        _hilo = new Thread(HiloNotificaciones)
        {
            IsBackground = true,
            Name = "USBMonitor.NotifDispositivos",
        };
        _hilo.Start();
        _listo.Wait(TimeSpan.FromSeconds(5));
        return _arrancado;
    }

    /// <summary>Detiene el hilo y desregistra los avisos.</summary>
    public void Detener()
    {
        try
        {
            if (_idHilo != 0)
                PostThreadMessage(_idHilo, WmQuit, IntPtr.Zero, IntPtr.Zero);
            _hilo?.Join(TimeSpan.FromSeconds(3));
        }
        catch
        {
            // Cierre best-effort: el proceso se está deteniendo.
        }
    }

    public void Dispose() => Detener();

    private void HiloNotificaciones()
    {
        _idHilo = GetCurrentThreadId();
        try
        {
            if (!CrearVentanaMensajes())
            {
                _listo.Set();
                return;
            }
            _arrancado = RegistrarAvisos();
            _listo.Set();
            if (!_arrancado) return;
            Log.Info(
                "Notificaciones nativas de dispositivos activas " +
                "(volúmenes y discos): detección al instante.");
            // Bomba de mensajes: aquí viven los WM_DEVICECHANGE.
            while (GetMessage(out var mensaje, IntPtr.Zero, 0, 0) > 0)
            {
                TranslateMessage(ref mensaje);
                DispatchMessage(ref mensaje);
            }
        }
        catch (Exception exc)
        {
            Log.Error($"El hilo de notificaciones nativas falló: {exc.Message}");
            _listo.Set();
        }
        finally
        {
            foreach (var registro in _registros)
                UnregisterDeviceNotification(registro);
            _registros.Clear();
            if (_ventana != IntPtr.Zero)
            {
                DestroyWindow(_ventana);
                _ventana = IntPtr.Zero;
            }
        }
    }

    private bool CrearVentanaMensajes()
    {
        var clase = new ClaseVentana
        {
            Tamano = Marshal.SizeOf<ClaseVentana>(),
            Procedimiento = _procedimiento,
            Instancia = GetModuleHandle(null),
            NombreClase = "USBMonitorNotifDispositivos",
        };
        if (RegisterClassEx(ref clase) == 0)
        {
            Log.Advertencia(
                $"RegisterClassEx para notificaciones falló (error {Marshal.GetLastWin32Error()}).");
            return false;
        }
        _ventana = CreateWindowEx(
            0, clase.NombreClase, "USBMonitorNotif", 0,
            0, 0, 0, 0, HwndMessage, IntPtr.Zero, clase.Instancia, IntPtr.Zero);
        if (_ventana == IntPtr.Zero)
        {
            Log.Advertencia(
                $"CreateWindowEx para notificaciones falló (error {Marshal.GetLastWin32Error()}).");
            return false;
        }
        return true;
    }

    private bool RegistrarAvisos()
    {
        foreach (var guid in new[] { GuidVolumenes, GuidDiscos })
        {
            var filtro = new FiltroInterfaz
            {
                Tamano = Marshal.SizeOf<FiltroInterfaz>(),
                Tipo = DbtDevTypDeviceInterface,
                GuidClase = guid,
                Nombre = "",
            };
            var registro = RegisterDeviceNotification(
                _ventana, ref filtro, 0);
            if (registro == IntPtr.Zero)
            {
                Log.Advertencia(
                    "RegisterDeviceNotification falló " +
                    $"(error {Marshal.GetLastWin32Error()}): la detección queda por WMI.");
                return false;
            }
            _registros.Add(registro);
        }
        return true;
    }

    private IntPtr ProcedimientoVentana(
        IntPtr ventana, uint mensaje, IntPtr wParam, IntPtr lParam)
    {
        if (mensaje == WmDeviceChange)
        {
            var tipo = (int)wParam;
            if (tipo is DbtDeviceArrival or DbtDeviceRemoveComplete or DbtDevNodesChanged)
            {
                try { _alCambiar(); }
                catch { /* el callback solo despierta: nunca tumba la bomba */ }
            }
            return new IntPtr(1);
        }
        return DefWindowProc(ventana, mensaje, wParam, lParam);
    }

    // ── Win32 ────────────────────────────────────────────────────

    private delegate IntPtr DelegadoVentana(
        IntPtr ventana, uint mensaje, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ClaseVentana
    {
        public int Tamano;
        public uint Estilo;
        public DelegadoVentana Procedimiento;
        public int ExtraClase;
        public int ExtraVentana;
        public IntPtr Instancia;
        public IntPtr Icono;
        public IntPtr Cursor;
        public IntPtr Fondo;
        [MarshalAs(UnmanagedType.LPWStr)] public string? NombreMenu;
        [MarshalAs(UnmanagedType.LPWStr)] public string NombreClase;
        public IntPtr IconoPequeno;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FiltroInterfaz
    {
        public int Tamano;
        public int Tipo;
        public int Reservado;
        public Guid GuidClase;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 1)]
        public string Nombre;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Mensaje
    {
        public IntPtr Ventana;
        public uint Id;
        public IntPtr WParam;
        public IntPtr LParam;
        public uint Hora;
        public int X;
        public int Y;
    }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern ushort RegisterClassEx(ref ClaseVentana clase);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateWindowEx(
        int estiloExtendido, string clase, string nombre, uint estilo,
        int x, int y, int ancho, int alto, IntPtr padre, IntPtr menu,
        IntPtr instancia, IntPtr parametro);

    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr ventana);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr RegisterDeviceNotification(
        IntPtr destinatario, ref FiltroInterfaz filtro, int banderas);

    [DllImport("user32.dll")]
    private static extern bool UnregisterDeviceNotification(IntPtr registro);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr DefWindowProc(
        IntPtr ventana, uint mensaje, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern int GetMessage(
        out Mensaje mensaje, IntPtr ventana, uint minima, uint maxima);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref Mensaje mensaje);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr DispatchMessage(ref Mensaje mensaje);

    [DllImport("user32.dll")]
    private static extern bool PostThreadMessage(
        uint hilo, int mensaje, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string? modulo);
}
