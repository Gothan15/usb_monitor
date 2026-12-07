// -*- coding: utf-8 -*-
// Pruebas del bloque 3 de la 2.2.0 en el Core: la política de
// descarte de evidencia por intentos (la edad sola ya no tira
// paquetes), la marca de captura prioritaria y la custodia de
// las fotos diferidas que hace el vigía de sesión. La captura
// Win32 y el proceso del vigía no se prueban aquí.
using USBMonitor.Agente.Core;

namespace Agente.Core.Tests;

public class EvidenciaBloque3Tests
{
    private const string Clave = "USB\\VID_0781&PID_5567\\123456";

    private static readonly DateTime Ahora =
        new(2026, 12, 7, 12, 0, 0, DateTimeKind.Utc);

    private static string CarpetaNueva() =>
        GestorEvidencia.Carpeta(Fabrica.DirectorioTemporal());

    // ── política de descarte por intentos ────────────────────────

    [Fact]
    public void DebeDescartarse_SinIntentosNuncaPorViejoQueSea()
    {
        // El caso que originó el bloque: una PC una semana sin
        // red; el paquete nunca se intentó y no se descarta.
        Assert.False(PoliticaDescarteEvidencia.DebeDescartarse(
            intentos: 0, Ahora.AddDays(-30), Ahora, dias: 7));
    }

    [Fact]
    public void DebeDescartarse_ConIntentosYEdadSuperadaSi()
    {
        Assert.True(PoliticaDescarteEvidencia.DebeDescartarse(
            intentos: 1, Ahora.AddDays(-8), Ahora, dias: 7));
        Assert.True(PoliticaDescarteEvidencia.DebeDescartarse(
            intentos: 9, Ahora.AddDays(-100), Ahora, dias: 7));
    }

    [Fact]
    public void DebeDescartarse_ConIntentosPeroAunRecienteNo()
    {
        Assert.False(PoliticaDescarteEvidencia.DebeDescartarse(
            intentos: 4, Ahora.AddDays(-7), Ahora, dias: 7));
        Assert.False(PoliticaDescarteEvidencia.DebeDescartarse(
            intentos: 4, Ahora.AddHours(-3), Ahora, dias: 7));
    }

    [Fact]
    public void Intentos_SobrevivenAlGuardarYRecargarElPaquete()
    {
        var carpeta = CarpetaNueva();
        var paquete = new PaqueteEvidencia
        {
            Clave = Clave,
            CapturedAt = "2026-12-07T12:00:00Z",
            Intentos = 2,
        };
        GestorEvidencia.GuardarPaquete(carpeta, paquete);
        var recargado = Assert.Single(GestorEvidencia.ListarPaquetes(carpeta));
        Assert.Equal(2, recargado.Intentos);
    }

    // ── captura prioritaria ──────────────────────────────────────

    [Fact]
    public void Solicitar_ConPrioritariaQuedaEnLaSolicitud()
    {
        var carpeta = CarpetaNueva();
        Assert.True(GestorEvidencia.Solicitar(
            carpeta, Clave, "S1", "2026-12-07T12:00:00Z",
            instancia: "b1", prioritaria: true));
        var solicitud = Assert.Single(GestorEvidencia.ListarSolicitudes(carpeta));
        Assert.True(solicitud.Prioritaria);
    }

    [Fact]
    public void MarcarPrioritaria_SellaSolicitudYPaqueteDeLaClave()
    {
        var carpeta = CarpetaNueva();
        GestorEvidencia.Solicitar(
            carpeta, Clave, "S1", "2026-12-07T12:00:00Z", instancia: "b1");
        GestorEvidencia.Solicitar(
            carpeta, "USB\\OTRA", "S2", "2026-12-07T12:00:00Z", instancia: "b2");
        GestorEvidencia.GuardarPaquete(carpeta, new PaqueteEvidencia
        {
            Clave = Clave, Instancia = "b0", CapturedAt = "2026-12-07T11:00:00Z",
            FotoPendiente = true,
        });

        GestorEvidencia.MarcarPrioritaria(carpeta, Clave);

        var solicitudes = GestorEvidencia.ListarSolicitudes(carpeta);
        Assert.True(solicitudes.Single(s => s.Clave == Clave).Prioritaria);
        // La de otra clave no se toca.
        Assert.False(solicitudes.Single(s => s.Clave != Clave).Prioritaria);
        var paquete = Assert.Single(GestorEvidencia.ListarPaquetes(carpeta));
        Assert.True(paquete.Prioritaria);
    }

    // ── custodia de fotos diferidas ──────────────────────────────

    [Fact]
    public void Diferidas_GuardarListarYBorrarSinTocarLaCarpetaPrincipal()
    {
        var carpeta = CarpetaNueva();
        var paquete = new PaqueteEvidencia
        {
            Clave = Clave,
            Instancia = "b1",
            CapturedAt = "2026-12-07T12:00:00Z",
            FotoPendiente = true,
        };
        GestorEvidencia.GuardarDiferida(carpeta, paquete);

        // La copia vive en su subcarpeta: la cola de subida del
        // servicio (ListarPaquetes de la principal) no la ve.
        Assert.Empty(GestorEvidencia.ListarPaquetes(carpeta));
        var diferida = Assert.Single(GestorEvidencia.ListarDiferidas(carpeta));
        Assert.Equal(Clave, diferida.Clave);
        Assert.True(diferida.FotoPendiente);

        GestorEvidencia.BorrarDiferida(carpeta, Clave, "b1");
        Assert.Empty(GestorEvidencia.ListarDiferidas(carpeta));
    }
}
