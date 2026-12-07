// -*- coding: utf-8 -*-
// Cierre de desbloqueos a prueba de fallos (Release 2.2.0, bloque 2).
//
// El fallo que originó este plan: al extraer un dispositivo ya
// desbloqueado, el agente mandaba UN aviso de cierre al panel, no
// comprobaba el resultado y todo el estado vivía en memoria. Si el
// aviso se perdía (sin red en ese instante, el panel reiniciándose)
// o el agente se reiniciaba antes, la fila del panel quedaba «En
// uso» para siempre y la siguiente inserción ni siquiera pedía
// contraseña (el panel ya se autocorrige desde la PR #234; esto
// elimina la causa en el agente).
//
// La cura tiene tres piezas, todas en este archivo salvo el
// transporte (ClientePanel):
//
//  - PoliticaReintentoCierre: la decisión pura de cuánto esperar
//    entre reintentos y cuándo un «cerré cero filas» deja de ser
//    una carrera y pasa a ser «ya no hay fila abierta».
//  - GestorCierresBloqueo: los cierres aún no confirmados por el
//    panel, en disco (cierres-bloqueo.json). Un cierre entra al
//    anotarse y solo sale cuando el panel confirma (closed > 0)
//    o la política lo da por resuelto; sobrevive a reinicios y
//    a la parada del servicio, como la cola de eventos.
//  - GestorBloquesPanel + ReconciliacionBloqueos: el registro en
//    disco de los bloqueos que este agente abrió en el panel
//    (bloques-panel.json) y la decisión pura de la reconciliación
//    al arrancar: los registrados cuyo dispositivo ya no está
//    conectado se cierran; los que siguen enchufados se dejan al
//    barrido inicial, que los re-registra.
using System.Text.Json.Serialization;

namespace USBMonitor.Agente.Core;

/// <summary>Cómo quedó un intento de cierre ante el panel.</summary>
public enum ResultadoCierreBloqueo
{
    /// <summary>El panel confirmó: cerró al menos una fila (closed &gt; 0).</summary>
    Confirmado,
    /// <summary>El panel respondió ok pero no cerró ninguna fila (closed = 0).</summary>
    SinCierres,
    /// <summary>Sin respuesta útil del panel (red caída, error HTTP, cuerpo ilegible).</summary>
    SinRespuesta,
}

/// <summary>
/// La política pura de reintento de un cierre no confirmado:
/// espera creciente con techo y un presupuesto de respuestas
/// «cerré cero» tras el cual el cierre se da por resuelto.
/// </summary>
public static class PoliticaReintentoCierre
{
    /// <summary>
    /// Respuestas «closed = 0» seguidas que se toleran antes de
    /// dar el cierre por resuelto. Un cero puede ser una carrera
    /// legítima (el aviso de cierre llega al panel ANTES que el
    /// registro del bloqueo, si las dos llamadas se cruzan), así
    /// que los primeros ceros se reintentan; pero un cero eterno
    /// significa que la fila ya no está abierta (la cerró el
    /// barrido del panel, la caducidad o un administrador): el
    /// estado que el cierre buscaba ya se cumple y seguir
    /// reintentando sería ruido para siempre.
    /// </summary>
    public const int MaxRespuestasCero = 6;

    /// <summary>
    /// Segundos de espera tras N intentos fallidos (de red o con
    /// cero cierres): 10, 30, 60, 120, 300 y techo de 600. Pura,
    /// para poder probarla sin reloj ni red.
    /// </summary>
    public static int EsperaSegundos(int intentosFallidos)
    {
        return intentosFallidos switch
        {
            <= 0 => 0,
            1 => 10,
            2 => 30,
            3 => 60,
            4 => 120,
            5 => 300,
            _ => 600,
        };
    }

    /// <summary>¿Este «cerré cero» agota el presupuesto y resuelve el cierre?</summary>
    public static bool DarPorCerrado(int respuestasCero) =>
        respuestasCero >= MaxRespuestasCero;
}

/// <summary>Un cierre anotado y aún no confirmado por el panel.</summary>
public sealed class CierreBloqueoPendiente
{
    /// <summary>Clave del dispositivo (instancia PnP normalizada).</summary>
    [JsonPropertyName("clave")] public string Clave { get; set; } = "";
    [JsonPropertyName("letra")] public string? Letra { get; set; }
    [JsonPropertyName("serial")] public string? Serial { get; set; }
    /// <summary>Nombre visible, solo para que el registro se entienda.</summary>
    [JsonPropertyName("nombre")] public string? Nombre { get; set; }
    /// <summary>Intentos que acabaron sin respuesta del panel.</summary>
    [JsonPropertyName("intentos")] public int Intentos { get; set; }
    /// <summary>Respuestas del panel con «cerré cero filas», seguidas.</summary>
    [JsonPropertyName("respuestasCero")] public int RespuestasCero { get; set; }
    /// <summary>Instante ISO (UTC) del próximo reintento; vacío = ya toca.</summary>
    [JsonPropertyName("proximoIntentoUtc")] public string ProximoIntentoUtc { get; set; } = "";

    /// <summary>¿Ya toca reintentar este cierre?</summary>
    public bool ListoParaReintentar(DateTime ahoraUtc) =>
        !DateTime.TryParse(ProximoIntentoUtc, out var proximo) ||
        proximo.ToUniversalTime() <= ahoraUtc;

    /// <summary>Fallos totales que alimentan la espera creciente.</summary>
    public int FallosTotales => Intentos + RespuestasCero;
}

/// <summary>El diario en disco de los cierres sin confirmar: `cierres-bloqueo.json`.</summary>
public static class GestorCierresBloqueo
{
    public const string NombreArchivo = "cierres-bloqueo.json";

    public static string Ruta(string directorioDatos) =>
        Path.Combine(directorioDatos, NombreArchivo);

    /// <summary>Los cierres guardados (lista vacía si no hay diario).</summary>
    public static List<CierreBloqueoPendiente> Cargar(string directorioDatos) =>
        ArchivoJson.Leer<List<CierreBloqueoPendiente>>(Ruta(directorioDatos))
        ?? new List<CierreBloqueoPendiente>();

    /// <summary>Guarda la lista completa (escritura atómica); sin cierres, el archivo se borra.</summary>
    public static void Guardar(string directorioDatos, List<CierreBloqueoPendiente> cierres)
    {
        if (cierres.Count == 0)
        {
            try
            {
                var ruta = Ruta(directorioDatos);
                if (File.Exists(ruta)) File.Delete(ruta);
            }
            catch
            {
                // Best-effort: un diario vacío que no se deja
                // borrar se relee como lista vacía igualmente.
            }
            return;
        }
        ArchivoJson.EscribirAtomico(Ruta(directorioDatos), cierres);
    }
}

/// <summary>Un bloqueo que este agente registró en el panel y aún no consta cerrado.</summary>
public sealed class BloqueRegistradoPanel
{
    /// <summary>Clave del dispositivo (instancia PnP normalizada).</summary>
    [JsonPropertyName("clave")] public string Clave { get; set; } = "";
    [JsonPropertyName("letra")] public string? Letra { get; set; }
    [JsonPropertyName("serial")] public string? Serial { get; set; }
    /// <summary>Nombre visible, solo para que el registro se entienda.</summary>
    [JsonPropertyName("nombre")] public string? Nombre { get; set; }
    /// <summary>Id de la fila que el panel creó al registrar el bloqueo.</summary>
    [JsonPropertyName("idPanel")] public string? IdPanel { get; set; }
}

/// <summary>El registro en disco de los bloqueos abiertos en el panel: `bloques-panel.json`.</summary>
public static class GestorBloquesPanel
{
    public const string NombreArchivo = "bloques-panel.json";

    public static string Ruta(string directorioDatos) =>
        Path.Combine(directorioDatos, NombreArchivo);

    /// <summary>Los bloqueos registrados guardados (lista vacía si no hay registro).</summary>
    public static List<BloqueRegistradoPanel> Cargar(string directorioDatos) =>
        ArchivoJson.Leer<List<BloqueRegistradoPanel>>(Ruta(directorioDatos))
        ?? new List<BloqueRegistradoPanel>();

    /// <summary>Guarda la lista completa (escritura atómica); sin bloqueos, el archivo se borra.</summary>
    public static void Guardar(string directorioDatos, List<BloqueRegistradoPanel> bloques)
    {
        if (bloques.Count == 0)
        {
            try
            {
                var ruta = Ruta(directorioDatos);
                if (File.Exists(ruta)) File.Delete(ruta);
            }
            catch
            {
                // Best-effort, como en el gestor de cierres.
            }
            return;
        }
        ArchivoJson.EscribirAtomico(Ruta(directorioDatos), bloques);
    }
}

/// <summary>
/// La decisión pura de la reconciliación al arrancar: qué
/// bloqueos registrados hay que cerrar y cuáles siguen vivos.
/// Separable de Windows y del panel para poder probarla.
/// </summary>
public static class ReconciliacionBloqueos
{
    /// <summary>
    /// Parte los bloqueos registrados en dos: los que hay que
    /// CERRAR (su dispositivo no está entre las claves
    /// conectadas al arrancar: la fila del panel quedó abierta
    /// de una vida anterior del agente y nadie más la cerrará)
    /// y los VIVOS (siguen enchufados: el barrido inicial los
    /// re-registra y su ciclo sigue como siempre).
    /// </summary>
    public static (List<BloqueRegistradoPanel> ACerrar, List<BloqueRegistradoPanel> Vivos)
        Clasificar(
            IEnumerable<BloqueRegistradoPanel> registrados,
            IEnumerable<string> clavesConectadas)
    {
        var conectadas = new HashSet<string>(clavesConectadas, StringComparer.Ordinal);
        var aCerrar = new List<BloqueRegistradoPanel>();
        var vivos = new List<BloqueRegistradoPanel>();
        foreach (var bloque in registrados)
        {
            if (conectadas.Contains(bloque.Clave))
                vivos.Add(bloque);
            else
                aCerrar.Add(bloque);
        }
        return (aCerrar, vivos);
    }
}
