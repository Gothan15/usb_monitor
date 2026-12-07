// -*- coding: utf-8 -*-
// Pruebas de server.json: lectura, prioridad de rutas, la
// credencial por clave, la purga del token antiguo (2.0) y el
// guardado.
using USBMonitor.Agente.Core;

namespace Agente.Core.Tests;

public class ConfiguracionTests
{
    private static (Configuracion Config, string App, string Datos) Crear(string jsonApp)
    {
        var app = Fabrica.DirectorioTemporal();
        var datos = Fabrica.DirectorioTemporal();
        File.WriteAllText(Path.Combine(app, "server.json"), jsonApp);
        return (new Configuracion(app, datos), app, datos);
    }

    [Fact]
    public void LeeValoresDelArchivo()
    {
        var (config, _, _) = Crear(
            """{"serverHost":"panel.local","serverPort":8443,"serverScheme":"https"}""");
        Assert.Equal("panel.local", config.HostServidor);
        Assert.Equal(8443, config.PuertoServidor);
        Assert.Equal("https", config.EsquemaServidor);
        Assert.Equal("https://panel.local:8443", config.UrlBase);
    }

    [Fact]
    public void SinArchivo_ValoresPorDefectoYSinCredencial()
    {
        var app = Fabrica.DirectorioTemporal();
        var datos = Fabrica.DirectorioTemporal();
        var config = new Configuracion(app, datos);
        Assert.Equal("localhost", config.HostServidor);
        Assert.Equal(3000, config.PuertoServidor);
        Assert.Equal("http", config.EsquemaServidor);
        Assert.False(config.TieneClave);
        Assert.Null(config.EquipoId);
        Assert.Null(config.CodigoEnrolamiento);
    }

    [Fact]
    public void Guardar_FusionaSinPerderClavesYElCodigoVuelve()
    {
        var (config, app, datos) = Crear("""{"serverHost":"viejo.local"}""");
        Assert.True(config.Guardar(new Dictionary<string, object?> { ["serverPort"] = 4000 }));
        Assert.True(config.GuardarCodigoEnrolamiento("CODIGO-1234"));
        Assert.True(config.GuardarEquipoId("equipo-9"));

        var releida = new Configuracion(app, datos);
        Assert.Equal("viejo.local", releida.HostServidor);
        Assert.Equal(4000, releida.PuertoServidor);
        Assert.Equal("CODIGO-1234", releida.CodigoEnrolamiento);
        Assert.Equal("equipo-9", releida.EquipoId);
    }

    [Fact]
    public void DeteccionNativa_PorDefectoTrueYSoloLaApagaUnNoExplicito()
    {
        // Sin la clave: nativa encendida (es la fuente primaria
        // desde la 2.2.0).
        var (sinClave, _, _) = Crear("""{"serverHost":"x.local"}""");
        Assert.True(sinClave.DeteccionNativa);
        // El ajuste interno de vuelta a WMI: "0", false o "false".
        var (conCero, _, _) = Crear("""{"deteccionNativa":"0"}""");
        Assert.False(conCero.DeteccionNativa);
        var (conFalse, _, _) = Crear("""{"deteccionNativa":false}""");
        Assert.False(conFalse.DeteccionNativa);
        var (conTextoFalse, _, _) = Crear("""{"deteccionNativa":"false"}""");
        Assert.False(conTextoFalse.DeteccionNativa);
        // Cualquier otra cosa no es un «no»: sigue encendida.
        var (conUno, _, _) = Crear("""{"deteccionNativa":"1"}""");
        Assert.True(conUno.DeteccionNativa);
    }

    [Fact]
    public void ConsolaRegistroVisible_PorDefectoTrueYSeGuarda()
    {
        var (config, app, datos) = Crear("""{"serverHost":"x.local"}""");
        Assert.True(config.ConsolaRegistroVisible);
        Assert.True(config.GuardarConsolaRegistroVisible(false));

        var releida = new Configuracion(app, datos);
        Assert.False(releida.ConsolaRegistroVisible);
        Assert.True(releida.GuardarConsolaRegistroVisible(true));
        Assert.True(new Configuracion(app, datos).ConsolaRegistroVisible);
    }

    [Fact]
    public void Guardar_PurgaElTokenAntiguoDelArchivo()
    {
        // Un server.json que viene del sistema anterior trae el
        // token guardado: en la 2.0 nadie lo lee y el primer
        // guardado lo saca del archivo, sin perder lo demás.
        var (config, app, datos) = Crear("""{"agentToken":"legado","serverHost":"x.local"}""");
        Assert.True(config.GuardarEquipoId("equipo-7"));

        var releida = new Configuracion(app, datos);
        Assert.Equal("x.local", releida.HostServidor);
        Assert.Equal("equipo-7", releida.EquipoId);
        var crudo = File.ReadAllText(Path.Combine(app, "server.json"));
        Assert.DoesNotContain("agentToken", crudo);
    }

    [Fact]
    public void LaCarpetaDeDatosEsElRespaldo()
    {
        var app = Fabrica.DirectorioTemporal();
        var datos = Fabrica.DirectorioTemporal();
        File.WriteAllText(
            Path.Combine(datos, "server.json"),
            """{"serverHost":"desde-datos.local"}""");
        var config = new Configuracion(app, datos);
        Assert.Equal("desde-datos.local", config.HostServidor);
    }
}
