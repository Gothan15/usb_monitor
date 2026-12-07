// -*- coding: utf-8 -*-
// Captura de evidencia: la «foto del momento» de un bloqueo de un
// dispositivo NO autorizado (ajuste del panel
// captureEvidenceOnNonWhitelisted, apagado por defecto).
//
// El reparto de papeles, por sesiones: el SERVICIO (sesión 0, sin
// escritorio) detecta el bloqueo y deja una SOLICITUD en
// <datos>/evidencia; el VIGÍA DE SESIÓN (proceso sin ventana en la
// sesión del usuario, desde la 2.2.0; antes era la ventana del
// compañero) la recoge, captura — pantalla, ventana en primer
// plano, procesos y pestañas — y deja el PAQUETE completo en la
// misma carpeta; el servicio lo sube al panel cuando tiene el id
// del bloqueo y red.
//
// Aquí vive solo lo separable de Windows: los DTOs del paquete y
// el gestor de la carpeta (solicitudes, paquetes, deduplicación y
// tope). La captura en sí (GDI, UI Automation) está en el proceso
// compañero, tras CapturadorEvidencia.
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace USBMonitor.Agente.Core;

/// <summary>Solicitud de captura que el servicio deja al compañero.</summary>
public sealed class SolicitudEvidencia
{
    [JsonPropertyName("clave")] public string Clave { get; set; } = "";
    [JsonPropertyName("serial")] public string? Serial { get; set; }
    /// <summary>Instante ISO en que el servicio detectó el bloqueo.</summary>
    [JsonPropertyName("instante")] public string Instante { get; set; } = "";
    /// <summary>
    /// Identidad de ESTE bloqueo concreto (el id del bloqueo en
    /// el panel si ya consta; si no, el instante de detección).
    /// Dos bloqueos del mismo dispositivo son dos instancias:
    /// cada una tiene su solicitud y su foto, aunque la primera
    /// aún no haya subido.
    /// </summary>
    [JsonPropertyName("instancia")] public string Instancia { get; set; } = "";
    /// <summary>Id del bloqueo en el panel, si ya constaba al pedir la foto.</summary>
    [JsonPropertyName("bloqueoId")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? BloqueoId { get; set; }
    /// <summary>
    /// Captura prioritaria: la respuesta armada para este
    /// bloqueo es el apagado y la foto tiene que ganar a la
    /// cuenta atrás, no esperar al ciclo normal del vigía de
    /// sesión (bloque 3 de la 2.2.0).
    /// </summary>
    [JsonPropertyName("prioritaria")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Prioritaria { get; set; }
}

/// <summary>Un proceso de la sesión en el momento de la captura.</summary>
public sealed class ProcesoEvidencia
{
    [JsonPropertyName("proceso")] public string Proceso { get; set; } = "";
    /// <summary>Título de su ventana principal, si tiene (revela el documento abierto).</summary>
    [JsonPropertyName("titulo")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Titulo { get; set; }
}

/// <summary>Una pestaña de navegador (la activa de cada ventana, o una de la lista completa).</summary>
public sealed class PestanaNavegador
{
    [JsonPropertyName("navegador")] public string Navegador { get; set; } = "";
    [JsonPropertyName("titulo")] public string Titulo { get; set; } = "";
    [JsonPropertyName("url")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Url { get; set; }
}

/// <summary>
/// El paquete completo que el compañero deja en la carpeta y el
/// servicio sube al panel. La imagen viaja dentro del propio JSON
/// (base64): simplifica el transporte y el reintento sin red.
/// </summary>
public sealed class PaqueteEvidencia
{
    [JsonPropertyName("clave")] public string Clave { get; set; } = "";
    [JsonPropertyName("serial")] public string? Serial { get; set; }
    /// <summary>La instancia de bloqueo de la solicitud que lo originó.</summary>
    [JsonPropertyName("instancia")] public string Instancia { get; set; } = "";
    /// <summary>
    /// Id del bloqueo en el panel si constaba al pedir la foto:
    /// el servicio sube el paquete contra este id, no contra el
    /// último bloqueo del dispositivo. No viaja al panel: es la
    /// dirección local de entrega.
    /// </summary>
    [JsonPropertyName("bloqueoId")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? BloqueoId { get; set; }
    /// <summary>
    /// True si la foto no se pudo hacer porque no había
    /// escritorio (sesión bloqueada) y queda pendiente: el
    /// compañero la completa al desbloquear, y el servicio
    /// espera unos minutos antes de subir el paquete sin ella.
    /// </summary>
    [JsonPropertyName("fotoPendiente")] public bool FotoPendiente { get; set; }
    /// <summary>Instante ISO de la captura.</summary>
    [JsonPropertyName("capturedAt")] public string CapturedAt { get; set; } = "";
    [JsonPropertyName("foregroundProcess")] public string? ForegroundProcess { get; set; }
    [JsonPropertyName("foregroundTitle")] public string? ForegroundTitle { get; set; }
    [JsonPropertyName("processes")] public List<ProcesoEvidencia> Processes { get; set; } = new();
    [JsonPropertyName("browserTabs")] public List<PestanaNavegador> BrowserTabs { get; set; } = new();
    /// <summary>True si la lista de pestañas es la completa; false si solo van las activas.</summary>
    [JsonPropertyName("tabsComplete")] public bool TabsComplete { get; set; }
    /// <summary>Nota cuando algo no se pudo capturar (p. ej. sin escritorio disponible).</summary>
    [JsonPropertyName("nota")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Nota { get; set; }
    [JsonPropertyName("imagenBase64")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? ImagenBase64 { get; set; }
    /// <summary>
    /// Subidas intentadas de verdad (el servicio llegó a llamar
    /// al panel con este paquete, saliera bien o mal). Es la
    /// base del descarte por edad del bloque 3 de la 2.2.0: el
    /// tope de días solo descarta paquetes que YA tuvieron
    /// intentos con red; uno nunca intentado (la PC lleva una
    /// semana sin red, el bloqueo sin id aún) se conserva,
    /// porque su evidencia no ha tenido ni la oportunidad de
    /// llegar.
    /// </summary>
    [JsonPropertyName("intentos")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public int Intentos { get; set; }
    /// <summary>La captura fue prioritaria (la respuesta armada era el apagado).</summary>
    [JsonPropertyName("prioritaria")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Prioritaria { get; set; }
}

/// <summary>
/// La política pura de descarte de paquetes por edad (bloque 3
/// de la 2.2.0): la edad por sí sola ya no descarta nada — un
/// paquete solo envejece hacia la papelera si además tuvo
/// intentos de subida. Sin intentos no hubo red o no hubo id:
/// la evidencia sigue pudiendo llegar en cuanto la PC vuelva,
/// y tirarla sería perderla sin haberlo intentado ni una vez.
/// </summary>
public static class PoliticaDescarteEvidencia
{
    /// <summary>
    /// ¿Debe descartarse un paquete capturado en `capturadoUtc`
    /// que hoy sigue sin subir, con el tope de `dias` días?
    /// Solo si ya tuvo al menos un intento de subida y su edad
    /// supera el tope.
    /// </summary>
    public static bool DebeDescartarse(
        int intentos, DateTime capturadoUtc, DateTime ahoraUtc, int dias) =>
        intentos > 0 && ahoraUtc - capturadoUtc > TimeSpan.FromDays(dias);
}

/// <summary>
/// Gestor de la carpeta `evidencia`: nombres de archivo seguros a
/// partir de la clave del dispositivo (la instancia PnP lleva
/// barras y no vale como nombre), escritura atómica con la misma
/// mecánica de ArchivoJson y el tope de paquetes sin subir.
/// </summary>
public static class GestorEvidencia
{
    public const string NombreCarpeta = "evidencia";
    private const string SufijoSolicitud = ".solicitud.json";
    private const string SufijoPaquete = ".json";

    /// <summary>Carpeta de evidencia dentro del directorio de datos.</summary>
    public static string Carpeta(string directorioDatos) =>
        Path.Combine(directorioDatos, NombreCarpeta);

    /// <summary>
    /// Nombre de archivo seguro para una clave: la instancia PnP
    /// («USB\VID_…») no puede ser nombre de archivo, así que se usa
    /// la huella SHA-256 de la clave en mayúsculas. La clave real
    /// viaja dentro del JSON, no en el nombre.
    /// </summary>
    public static string NombreSeguro(string clave)
    {
        var huella = SHA256.HashData(Encoding.UTF8.GetBytes(clave.Trim().ToUpperInvariant()));
        return Convert.ToHexString(huella)[..32].ToLowerInvariant();
    }

    /// <summary>
    /// Nombre de archivo de una instancia de bloqueo: la huella
    /// de la clave a secas para los archivos heredados (sin
    /// instancia), y la de «clave|instancia» cuando el bloqueo
    /// tiene identidad propia — así dos bloqueos del mismo
    /// dispositivo conviven en la carpeta sin pisarse.
    /// </summary>
    public static string ClaveArchivo(string clave, string instancia) =>
        string.IsNullOrEmpty(instancia)
            ? NombreSeguro(clave)
            : NombreSeguro(clave + "|" + instancia);

    public static string RutaSolicitud(string carpeta, string clave, string instancia = "") =>
        Path.Combine(carpeta, ClaveArchivo(clave, instancia) + SufijoSolicitud);

    public static string RutaPaquete(string carpeta, string clave, string instancia = "") =>
        Path.Combine(carpeta, ClaveArchivo(clave, instancia) + SufijoPaquete);

    /// <summary>
    /// Deja una solicitud de captura para un bloqueo. Devuelve
    /// false si ya había una solicitud o un paquete para esa
    /// INSTANCIA de bloqueo (una sola foto por bloqueo); otro
    /// bloqueo del mismo dispositivo, con otra instancia, sí
    /// crea la suya aunque la primera siga sin subir.
    /// </summary>
    public static bool Solicitar(
        string carpeta, string clave, string? serial, string instanteIso,
        string instancia = "", string? bloqueoId = null, bool prioritaria = false)
    {
        if (File.Exists(RutaSolicitud(carpeta, clave, instancia)) ||
            File.Exists(RutaPaquete(carpeta, clave, instancia)))
            return false;
        ArchivoJson.EscribirAtomico(RutaSolicitud(carpeta, clave, instancia), new SolicitudEvidencia
        {
            Clave = clave,
            Serial = serial,
            Instante = instanteIso,
            Instancia = instancia,
            BloqueoId = bloqueoId,
            Prioritaria = prioritaria,
        });
        return true;
    }

    /// <summary>
    /// Marca como prioritaria la evidencia de una clave: la
    /// solicitud que aún espere captura y el paquete que ya
    /// exista (p. ej. con la foto diferida) quedan señalados
    /// para que el vigía de sesión los atienda por delante del
    /// ciclo normal y el servicio los suba sin la espera de
    /// gracia. Lo llama el servicio al armar el apagado: la
    /// captura tiene que ganar a la cuenta atrás.
    /// </summary>
    public static void MarcarPrioritaria(string carpeta, string clave)
    {
        foreach (var solicitud in ListarSolicitudes(carpeta))
        {
            if (!string.Equals(solicitud.Clave, clave, StringComparison.Ordinal)) continue;
            if (solicitud.Prioritaria) continue;
            solicitud.Prioritaria = true;
            ArchivoJson.EscribirAtomico(
                RutaSolicitud(carpeta, solicitud.Clave, solicitud.Instancia), solicitud);
        }
        foreach (var paquete in ListarPaquetes(carpeta))
        {
            if (!string.Equals(paquete.Clave, clave, StringComparison.Ordinal)) continue;
            if (paquete.Prioritaria) continue;
            paquete.Prioritaria = true;
            GuardarPaquete(carpeta, paquete);
        }
    }

    /// <summary>Solicitudes pendientes que el compañero aún no ha capturado.</summary>
    public static List<SolicitudEvidencia> ListarSolicitudes(string carpeta)
    {
        var salida = new List<SolicitudEvidencia>();
        if (!Directory.Exists(carpeta)) return salida;
        foreach (var ruta in Directory.EnumerateFiles(carpeta, "*" + SufijoSolicitud))
        {
            var solicitud = ArchivoJson.Leer<SolicitudEvidencia>(ruta);
            if (solicitud is not null && !string.IsNullOrEmpty(solicitud.Clave))
                salida.Add(solicitud);
        }
        return salida;
    }

    /// <summary>Paquetes completos a la espera de subir al panel.</summary>
    public static List<PaqueteEvidencia> ListarPaquetes(string carpeta)
    {
        var salida = new List<PaqueteEvidencia>();
        if (!Directory.Exists(carpeta)) return salida;
        foreach (var ruta in Directory.EnumerateFiles(carpeta, "*" + SufijoPaquete))
        {
            if (ruta.EndsWith(SufijoSolicitud, StringComparison.OrdinalIgnoreCase)) continue;
            var paquete = ArchivoJson.Leer<PaqueteEvidencia>(ruta);
            if (paquete is not null && !string.IsNullOrEmpty(paquete.Clave))
                salida.Add(paquete);
        }
        return salida;
    }

    /// <summary>El compañero guarda el paquete capturado (atómico).</summary>
    public static void GuardarPaquete(string carpeta, PaqueteEvidencia paquete) =>
        ArchivoJson.EscribirAtomico(RutaPaquete(carpeta, paquete.Clave, paquete.Instancia), paquete);

    public static void BorrarSolicitud(string carpeta, string clave, string instancia = "") =>
        BorrarSiExiste(RutaSolicitud(carpeta, clave, instancia));

    public static void BorrarPaquete(string carpeta, string clave, string instancia = "") =>
        BorrarSiExiste(RutaPaquete(carpeta, clave, instancia));

    /// <summary>
    /// Tope de paquetes sin subir: si hay más de `maximo`, se
    /// borran los más antiguos (por fecha del archivo) y se
    /// devuelven las claves borradas para que el servicio lo anote
    /// en su registro. Sin tope, una PC sin red acabaría llenando
    /// el disco con capturas de pantalla.
    /// </summary>
    public static List<string> AplicarTopePaquetes(string carpeta, int maximo)
    {
        var borradas = new List<string>();
        if (!Directory.Exists(carpeta)) return borradas;
        var rutas = Directory.EnumerateFiles(carpeta, "*" + SufijoPaquete)
            .Where(r => !r.EndsWith(SufijoSolicitud, StringComparison.OrdinalIgnoreCase))
            .OrderBy(r => File.GetLastWriteTimeUtc(r))
            .ToList();
        while (rutas.Count > maximo)
        {
            var ruta = rutas[0];
            rutas.RemoveAt(0);
            var paquete = ArchivoJson.Leer<PaqueteEvidencia>(ruta);
            BorrarSiExiste(ruta);
            borradas.Add(paquete?.Clave ?? Path.GetFileName(ruta));
        }
        return borradas;
    }

    // ── el id del bloqueo, persistente ────────────────────────
    //
    // El paquete sabe a qué bloqueo del panel pertenece si el id
    // constaba al pedir la foto. Si no constaba (el registro aún
    // no había vuelto), el servicio lo buscaba en un mapa EN
    // MEMORIA: un reinicio del servicio antes de subir el
    // paquete lo dejaba huérfano para siempre — capturado, nunca
    // subido, sin un solo error en el registro —. Ahora el id se
    // anota en disco en cuanto se conoce: en el mapa de la
    // carpeta y sellado dentro de la solicitud y del paquete
    // que lo esperen.

    /// <summary>Nombre del mapa clave → id de bloqueo, en la carpeta de evidencia.</summary>
    public const string NombreArchivoIds = "ids-bloqueo.json";

    /// <summary>Ruta del mapa de ids de bloqueo.</summary>
    public static string RutaIds(string carpeta) =>
        Path.Combine(carpeta, NombreArchivoIds);

    /// <summary>El mapa clave → id de bloqueo guardado en disco (vacío si no hay).</summary>
    public static Dictionary<string, string> CargarIdsBloqueo(string carpeta)
    {
        var mapa = ArchivoJson.Leer<Dictionary<string, string>>(RutaIds(carpeta));
        return mapa is null
            ? new Dictionary<string, string>()
            : new Dictionary<string, string>(mapa);
    }

    /// <summary>
    /// Anota el id del bloqueo de una clave: lo guarda en el
    /// mapa de la carpeta y lo sella dentro de la solicitud y
    /// del paquete de esa clave que aún no lo tuvieran. Así el
    /// id sobrevive a cualquier reinicio del servicio.
    /// </summary>
    public static void AnotarIdBloqueo(string carpeta, string clave, string bloqueoId)
    {
        if (string.IsNullOrWhiteSpace(bloqueoId)) return;
        var mapa = CargarIdsBloqueo(carpeta);
        if (!mapa.TryGetValue(clave, out var actual) || actual != bloqueoId)
        {
            mapa[clave] = bloqueoId;
            ArchivoJson.EscribirAtomico(RutaIds(carpeta), mapa);
        }
        foreach (var solicitud in ListarSolicitudes(carpeta))
        {
            if (!string.Equals(solicitud.Clave, clave, StringComparison.Ordinal)) continue;
            if (!string.IsNullOrEmpty(solicitud.BloqueoId)) continue;
            solicitud.BloqueoId = bloqueoId;
            ArchivoJson.EscribirAtomico(
                RutaSolicitud(carpeta, solicitud.Clave, solicitud.Instancia), solicitud);
        }
        foreach (var paquete in ListarPaquetes(carpeta))
        {
            if (!string.Equals(paquete.Clave, clave, StringComparison.Ordinal)) continue;
            if (!string.IsNullOrEmpty(paquete.BloqueoId)) continue;
            paquete.BloqueoId = bloqueoId;
            GuardarPaquete(carpeta, paquete);
        }
    }

    /// <summary>
    /// Carpeta de paquetes descartados, dentro de la de
    /// evidencia: lo que el panel rechaza para siempre y lo que
    /// envejece sin subir va aquí, no a la basura — queda en el
    /// disco para revisión manual, acotada por el mismo tope
    /// FIFO de paquetes.
    /// </summary>
    public static string CarpetaDescartadas(string carpeta) =>
        Path.Combine(carpeta, "descartadas");

    /// <summary>
    /// Mueve el paquete de una clave a la carpeta de
    /// descartadas. Devuelve false si no había paquete o el
    /// movimiento falló (el paquete se queda y se reintenta).
    /// </summary>
    public static bool MoverPaqueteADescartadas(string carpeta, string clave, string instancia = "")
    {
        try
        {
            var origen = RutaPaquete(carpeta, clave, instancia);
            if (!File.Exists(origen)) return false;
            var destino = CarpetaDescartadas(carpeta);
            Directory.CreateDirectory(destino);
            File.Move(
                origen,
                Path.Combine(destino, Path.GetFileName(origen)),
                overwrite: true);
            return true;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// Tope por edad CON intentos (bloque 3 de la 2.2.0): los
    /// paquetes que superan `dias` desde su captura Y ya
    /// tuvieron intentos de subida se mueven a la carpeta de
    /// descartadas y se devuelven sus claves. Un paquete nunca
    /// intentado se conserva por viejo que sea (lo acota el
    /// tope de cantidad): su evidencia no ha tenido ni una
    /// oportunidad de llegar y la edad, sola, no es motivo
    /// para perderla — antes este tope tiraba paquetes de PCs
    /// que pasaban la semana sin red sin haberlos intentado
    /// ni una vez. La edad se mide desde la captura del
    /// paquete (su CapturedAt), no desde el archivo: cada
    /// intento reescribe el paquete y la fecha del archivo
    /// dejaría de decir la verdad.
    /// </summary>
    public static List<string> AplicarTopeEdad(
        string carpeta, int dias, DateTime ahoraUtc)
    {
        var movidas = new List<string>();
        if (!Directory.Exists(carpeta)) return movidas;
        foreach (var ruta in Directory.EnumerateFiles(carpeta, "*" + SufijoPaquete))
        {
            if (ruta.EndsWith(SufijoSolicitud, StringComparison.OrdinalIgnoreCase)) continue;
            var paquete = ArchivoJson.Leer<PaqueteEvidencia>(ruta);
            if (paquete is null || string.IsNullOrEmpty(paquete.Clave)) continue;
            var capturado = DateTime.TryParse(paquete.CapturedAt, out var instante)
                ? instante.ToUniversalTime()
                : File.GetLastWriteTimeUtc(ruta);
            if (!PoliticaDescarteEvidencia.DebeDescartarse(
                    paquete.Intentos, capturado, ahoraUtc, dias))
                continue;
            if (MoverPaqueteADescartadas(carpeta, paquete.Clave, paquete.Instancia))
                movidas.Add(paquete.Clave);
        }
        return movidas;
    }

    // ── las fotos diferidas, custodiadas por el vigía ─────────
    //
    // Cuando la foto no se pudo hacer (sesión bloqueada), el
    // paquete queda con FotoPendiente y el servicio puede
    // subirlo sin ella pasado su tiempo de gracia — y al
    // subirlo lo BORRA de la carpeta —. Para que la foto aún
    // pueda completarse en el primer desbloqueo (aunque sea
    // tras el siguiente arranque, bloque 3 de la 2.2.0), el
    // vigía de sesión guarda su propia copia del paquete en la
    // subcarpeta `diferidas`: al desbloquear, completa la foto
    // sobre la copia y la devuelve a la carpeta principal, y
    // el servicio la sube como segunda subida del mismo
    // bloqueo (el panel actualiza la imagen de la evidencia).

    /// <summary>Subcarpeta con las copias de paquetes de foto diferida.</summary>
    public static string CarpetaDiferidas(string carpeta) =>
        Path.Combine(carpeta, "diferidas");

    /// <summary>Guarda (o refresca) la copia custodiada de un paquete diferido.</summary>
    public static void GuardarDiferida(string carpeta, PaqueteEvidencia paquete)
    {
        var destino = CarpetaDiferidas(carpeta);
        Directory.CreateDirectory(destino);
        ArchivoJson.EscribirAtomico(
            RutaPaquete(destino, paquete.Clave, paquete.Instancia), paquete);
    }

    /// <summary>Las copias custodiadas de fotos diferidas aún sin completar.</summary>
    public static List<PaqueteEvidencia> ListarDiferidas(string carpeta) =>
        ListarPaquetes(CarpetaDiferidas(carpeta));

    /// <summary>Retira la copia custodiada (foto ya completada o paquete descartado).</summary>
    public static void BorrarDiferida(string carpeta, string clave, string instancia = "") =>
        BorrarSiExiste(RutaPaquete(CarpetaDiferidas(carpeta), clave, instancia));

    private static void BorrarSiExiste(string ruta)
    {
        try
        {
            if (File.Exists(ruta)) File.Delete(ruta);
        }
        catch
        {
            // Best-effort: un archivo rebelde se reintenta en el
            // siguiente ciclo o lo barre el tope.
        }
    }
}
