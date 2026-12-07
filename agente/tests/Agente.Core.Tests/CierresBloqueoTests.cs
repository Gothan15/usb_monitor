// -*- coding: utf-8 -*-
// Pruebas del bloque 2 de la 2.2.0: la política de reintento de
// cierres de desbloqueo, sus diarios en disco, la decisión pura
// de la reconciliación al arrancar y la lectura del conteo
// «closed» en la respuesta de pending-close. Lo que no se puede
// probar aquí es el panel de verdad: solo su contrato.
using USBMonitor.Agente.Core;

namespace Agente.Core.Tests;

public class CierresBloqueoTests
{
    private static readonly DateTime Ahora =
        new(2026, 12, 7, 12, 0, 0, DateTimeKind.Utc);

    // ── política de reintento ────────────────────────────────────

    [Fact]
    public void EsperaSegundos_CreceConLosFallosYSeAcota()
    {
        Assert.Equal(0, PoliticaReintentoCierre.EsperaSegundos(0));
        Assert.Equal(10, PoliticaReintentoCierre.EsperaSegundos(1));
        Assert.Equal(30, PoliticaReintentoCierre.EsperaSegundos(2));
        Assert.Equal(60, PoliticaReintentoCierre.EsperaSegundos(3));
        // Crece de verdad y no se desborda con decenas de fallos.
        Assert.True(PoliticaReintentoCierre.EsperaSegundos(4) >
                    PoliticaReintentoCierre.EsperaSegundos(3));
        Assert.Equal(600, PoliticaReintentoCierre.EsperaSegundos(6));
        Assert.Equal(600, PoliticaReintentoCierre.EsperaSegundos(500));
    }

    [Fact]
    public void DarPorCerrado_SoloAlAgotarElPresupuestoDeCeros()
    {
        // Los primeros «cerré cero» pueden ser la carrera entre
        // el registro del bloqueo y su cierre: se reintentan.
        Assert.False(PoliticaReintentoCierre.DarPorCerrado(0));
        Assert.False(PoliticaReintentoCierre.DarPorCerrado(
            PoliticaReintentoCierre.MaxRespuestasCero - 1));
        Assert.True(PoliticaReintentoCierre.DarPorCerrado(
            PoliticaReintentoCierre.MaxRespuestasCero));
        Assert.True(PoliticaReintentoCierre.DarPorCerrado(
            PoliticaReintentoCierre.MaxRespuestasCero + 10));
    }

    [Fact]
    public void ListoParaReintentar_SegunLaHoraProgramada()
    {
        var cierre = new CierreBloqueoPendiente { Clave = "K1" };
        // Sin hora programada (recién anotado): toca ya.
        Assert.True(cierre.ListoParaReintentar(Ahora));
        cierre.ProximoIntentoUtc = Ahora.AddSeconds(30).ToString("o");
        Assert.False(cierre.ListoParaReintentar(Ahora));
        Assert.True(cierre.ListoParaReintentar(Ahora.AddSeconds(31)));
        // Una hora ilegible no encierra el cierre para siempre.
        cierre.ProximoIntentoUtc = "no-es-una-fecha";
        Assert.True(cierre.ListoParaReintentar(Ahora));
    }

    // ── diarios en disco ─────────────────────────────────────────

    [Fact]
    public void GestorCierres_IdaYVueltaYArchivoQueSeBorraAlVaciar()
    {
        var datos = Fabrica.DirectorioTemporal();
        Assert.Empty(GestorCierresBloqueo.Cargar(datos));

        var cierres = new List<CierreBloqueoPendiente>
        {
            new()
            {
                Clave = "K1", Letra = "E:", Serial = "S1", Nombre = "Memoria",
                Intentos = 2, RespuestasCero = 1,
                ProximoIntentoUtc = Ahora.ToString("o"),
            },
            new() { Clave = "K2", Serial = "S2" },
        };
        GestorCierresBloqueo.Guardar(datos, cierres);
        Assert.True(File.Exists(GestorCierresBloqueo.Ruta(datos)));

        var cargados = GestorCierresBloqueo.Cargar(datos);
        Assert.Equal(2, cargados.Count);
        var primero = cargados.Single(c => c.Clave == "K1");
        Assert.Equal("E:", primero.Letra);
        Assert.Equal(2, primero.Intentos);
        Assert.Equal(1, primero.RespuestasCero);
        Assert.Equal(3, primero.FallosTotales);

        // Sin cierres, el diario desaparece: no queda un archivo
        // vacío que el próximo arranque interprete mal.
        GestorCierresBloqueo.Guardar(datos, new List<CierreBloqueoPendiente>());
        Assert.False(File.Exists(GestorCierresBloqueo.Ruta(datos)));
        Assert.Empty(GestorCierresBloqueo.Cargar(datos));
    }

    [Fact]
    public void GestorBloquesPanel_IdaYVuelta()
    {
        var datos = Fabrica.DirectorioTemporal();
        Assert.Empty(GestorBloquesPanel.Cargar(datos));
        GestorBloquesPanel.Guardar(datos, new List<BloqueRegistradoPanel>
        {
            new()
            {
                Clave = "K1", Letra = "E:", Serial = "S1",
                Nombre = "Memoria", IdPanel = "fila-9",
            },
        });
        var cargados = GestorBloquesPanel.Cargar(datos);
        var unico = Assert.Single(cargados);
        Assert.Equal("K1", unico.Clave);
        Assert.Equal("fila-9", unico.IdPanel);
    }

    // ── reconciliación al arrancar ───────────────────────────────

    [Fact]
    public void Clasificar_SeparaLosDeDispositivosAusentesDeLosVivos()
    {
        var registrados = new List<BloqueRegistradoPanel>
        {
            new() { Clave = "conectado", Serial = "S1" },
            new() { Clave = "ausente", Serial = "S2" },
            new() { Clave = "tambien-ausente", Serial = "S3" },
        };
        var (aCerrar, vivos) = ReconciliacionBloqueos.Clasificar(
            registrados, new[] { "conectado" });
        Assert.Equal(
            new[] { "ausente", "tambien-ausente" },
            aCerrar.Select(b => b.Clave).ToArray());
        Assert.Equal(new[] { "conectado" }, vivos.Select(b => b.Clave).ToArray());
    }

    [Fact]
    public void Clasificar_SinRegistradosOSinConectados()
    {
        var (aCerrarVacio, vivosVacio) = ReconciliacionBloqueos.Clasificar(
            new List<BloqueRegistradoPanel>(), new[] { "x" });
        Assert.Empty(aCerrarVacio);
        Assert.Empty(vivosVacio);

        // Todo desconectado al arrancar: todo se cierra.
        var (aCerrar, vivos) = ReconciliacionBloqueos.Clasificar(
            new List<BloqueRegistradoPanel> { new() { Clave = "K1" } },
            Array.Empty<string>());
        Assert.Single(aCerrar);
        Assert.Empty(vivos);
    }

    // ── la respuesta de pending-close, por el cliente ────────────

    private static async Task<(ResultadoCierreBloqueo, int)> CerrarCon(
        Func<HttpRequestMessage, HttpResponseMessage> responder)
    {
        var manejador = new ManejadorFalso(responder);
        var (config, datos) = Fabrica.ConfiguracionEnPuerto(9);
        using var cliente = new ClientePanel(config, manejador, datos);
        return await cliente.CerrarBloqueoDetalladoAsync("E:", "S1");
    }

    [Fact]
    public async Task CerrarDetallado_ConteoPositivoConfirma()
    {
        var (resultado, cerrados) = await CerrarCon(
            _ => ManejadorFalso.Json(200, """{"ok":true,"closed":2}"""));
        Assert.Equal(ResultadoCierreBloqueo.Confirmado, resultado);
        Assert.Equal(2, cerrados);
    }

    [Fact]
    public async Task CerrarDetallado_CeroCierresNoConfirma()
    {
        // El corazón del bloque 2: «ok» con closed=0 NO es un
        // cierre; la fila sigue abierta y toca reintentar.
        var (resultado, cerrados) = await CerrarCon(
            _ => ManejadorFalso.Json(200, """{"ok":true,"closed":0}"""));
        Assert.Equal(ResultadoCierreBloqueo.SinCierres, resultado);
        Assert.Equal(0, cerrados);
    }

    [Fact]
    public async Task CerrarDetallado_SinConteoEsUnPanelAnteriorYConfirma()
    {
        var (resultado, _) = await CerrarCon(
            _ => ManejadorFalso.Json(200, """{"ok":true}"""));
        Assert.Equal(ResultadoCierreBloqueo.Confirmado, resultado);
    }

    [Fact]
    public async Task CerrarDetallado_ErrorDelPanelEsSinRespuesta()
    {
        var (resultado, _) = await CerrarCon(
            _ => ManejadorFalso.Json(500, """{"ok":false}"""));
        Assert.Equal(ResultadoCierreBloqueo.SinRespuesta, resultado);
    }

    [Fact]
    public async Task CerrarDetallado_SinRedEsSinRespuesta()
    {
        var (resultado, _) = await CerrarCon(
            _ => throw new HttpRequestException("sin red"));
        Assert.Equal(ResultadoCierreBloqueo.SinRespuesta, resultado);
    }
}
