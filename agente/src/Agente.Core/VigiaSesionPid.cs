// -*- coding: utf-8 -*-
// La ficha del vigía de sesión vivo: el mismo patrón que la del
// compañero (CompaneroPid), con su propio archivo
// (vigia-sesion.pid.json). El servicio la usa para saber si el
// vigía — el proceso sin ventana que captura la evidencia en la
// sesión del usuario desde la 2.2.0 — sigue en marcha o hay que
// relanzarlo, sin depender de buscar texto en líneas de
// comandos por WMI.
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace USBMonitor.Agente.Core;

/// <summary>Ficha de vida del vigía de sesión (pid, proceso, sesión, arranque).</summary>
public static class VigiaSesionPid
{
    /// <summary>Nombre del archivo en el directorio de datos.</summary>
    public const string NombreArchivo = "vigia-sesion.pid.json";

    /// <summary>La ficha tal como se guarda en disco.</summary>
    public sealed class Ficha
    {
        [JsonPropertyName("pid")]
        public int Pid { get; set; }

        [JsonPropertyName("proceso")]
        public string? Proceso { get; set; }

        [JsonPropertyName("sesion")]
        public int Sesion { get; set; }

        [JsonPropertyName("inicio")]
        public string? Inicio { get; set; }
    }

    private static string Ruta(string? directorioDatos) =>
        Path.Combine(
            directorioDatos ?? Registro.DirectorioDatos,
            NombreArchivo);

    /// <summary>
    /// Escribe la ficha del proceso ACTUAL (la llama el vigía al
    /// arrancar). Los fallos se tragan: sin ficha, el servicio
    /// simplemente no lo da por vivo y lo relanza.
    /// </summary>
    public static void Escribir(string? directorioDatos = null)
    {
        try
        {
            using var actual = Process.GetCurrentProcess();
            var ficha = new Ficha
            {
                Pid = actual.Id,
                Proceso = actual.ProcessName,
                Sesion = actual.SessionId,
                Inicio = actual.StartTime.ToUniversalTime().ToString("o"),
            };
            var ruta = Ruta(directorioDatos);
            var temporal = ruta + $".{actual.Id}.tmp";
            File.WriteAllText(temporal, JsonSerializer.Serialize(ficha));
            File.Move(temporal, ruta, overwrite: true);
        }
        catch
        {
            // La ficha es una mejora de detección, no un requisito.
        }
    }

    /// <summary>Borra la ficha (el vigía al cerrarse).</summary>
    public static void Borrar(string? directorioDatos = null)
    {
        try
        {
            var ruta = Ruta(directorioDatos);
            if (File.Exists(ruta)) File.Delete(ruta);
        }
        catch
        {
            // Una ficha huérfana no engaña a nadie: la
            // comprobación de vida mira el proceso, no el papel.
        }
    }

    /// <summary>La ficha guardada, o null si no hay o no se puede leer.</summary>
    public static Ficha? Leer(string? directorioDatos = null)
    {
        try
        {
            var ruta = Ruta(directorioDatos);
            if (!File.Exists(ruta)) return null;
            return JsonSerializer.Deserialize<Ficha>(File.ReadAllText(ruta));
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// ¿El proceso encontrado por el PID de la ficha ES el vigía
    /// que la escribió? Nombre, sesión y hora de arranque: un PID
    /// reciclado no coincide en las tres. Pura, para probarla sin
    /// procesos de verdad (la misma regla que CompaneroPid).
    /// </summary>
    public static bool CoincideProceso(
        Ficha ficha,
        string? nombreProceso,
        int sesionProceso,
        DateTime inicioProcesoUtc)
    {
        if (ficha.Pid <= 0) return false;
        if (!string.Equals(
                ficha.Proceso, nombreProceso,
                StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }
        if (ficha.Sesion != sesionProceso) return false;
        if (!DateTime.TryParse(
                ficha.Inicio,
                null,
                System.Globalization.DateTimeStyles.RoundtripKind,
                out var inicioFicha))
        {
            return false;
        }
        // La hora de arranque puede diferir en la precisión del
        // formato al guardar y releer: 2 s de margen.
        return Math.Abs(
            (inicioFicha.ToUniversalTime() - inicioProcesoUtc)
                .TotalSeconds) <= 2;
    }
}
