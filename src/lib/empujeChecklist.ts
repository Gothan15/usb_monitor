// ──────────────────────────────────────────────
//  Lista de verificación del empujón SMB — máquina recién creada
//  Los pasos que hay que cumplir EN EL DESTINO (una VM o un
//  equipo nuevo) para que la instalación forzada (SMB al
//  recurso C$ + servicio temporal por RPC) funcione tanto en
//  grupo de trabajo (perfil Privado, cuenta local) como en
//  dominio (perfil Dominio, cuenta de dominio; entornos con
//  Kaspersky controlando el equipo incluidos). Sustituye a la vieja lista
//  de WinRM: el empujador (USBMonitorEmpujador.exe --comprobar)
//  verifica en vivo los requisitos puerto445, sesion, scm e
//  instalado, y cada paso declara cuáles lo verifican.
//
//  El FAQ enseña los pasos como guía; en la vista de Tareas,
//  la fila de cada destino enseña esta misma lista marcada con
//  el resultado real de su comprobación.
// ──────────────────────────────────────────────

export interface PasoEmpuje {
  id: string;
  titulo: string;
  descripcion: string;
  /** Comandos a ejecutar en el destino (PowerShell de administrador). */
  comandos: string[];
  /** Ids de requisito del empujador que verifican este paso en vivo. */
  checks: string[];
}

export const PASOS_EMPUJE_VM: PasoEmpuje[] = [
  {
    id: "red-privada",
    titulo: "Red visible, compartición activa y perfil Privado o Dominio",
    descripcion:
      "La máquina debe verse desde el equipo del panel (en VirtualBox o VMware, el adaptador en modo puente o en la misma red interna), con «Compartir archivos e impresoras» activo para que el recurso C$ exista, y su conexión en perfil Privado o Dominio: con perfil Público, las reglas de firewall de compartición no aplican en Windows cliente y el puerto 445 no responde. En dominio el perfil ya es Dominio y vale tal cual: no hay que pasarlo a Privado (una política de dominio o Kaspersky puede impedirlo, y ese era el paso que fallaba). El comando solo intenta pasar a Privado las redes que estén en Público; si una política lo bloquea, lo dice claro y no abre SMB ni RPC en Público: toca que la red quede en Privado o Dominio.",
    comandos: [
      // Solo se toca el perfil si está en Público: Privado y
      // Dominio (DomainAuthenticated) ya valen y no se fuerzan.
      "Get-NetConnectionProfile | ForEach-Object { if ($_.NetworkCategory.ToString() -eq 'Public') { try { Set-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex -NetworkCategory Private -ErrorAction Stop } catch { Write-Warning \"No se pudo pasar la red a Privado: $($_.Exception.Message). Si una política de dominio o Kaspersky lo bloquea, no abras SMB/RPC en Público: pide que la red quede en Privado o Dominio.\" } } }",
    ],
    checks: ["puerto445"],
  },
  {
    id: "cuenta-admin",
    titulo: "Cuenta administradora con contraseña (local o de dominio)",
    descripcion:
      "El empujón entra con una cuenta administradora del destino: local en grupo de trabajo o de dominio (escrita como DOMINIO\\usuario; sin el dominio delante, Windows la interpreta como cuenta local). En grupo de trabajo una cuenta sin contraseña no puede abrir sesión remota. Es la cuenta que se escribe al crear la tarea de instalación; si el equipo se acaba de crear, es la del usuario de la instalación de Windows una vez puesta su contraseña. El comando de abajo solo hace falta para la cuenta local: la de dominio la manda el directorio y su contraseña no se toca en el destino.",
    comandos: ["net user <usuario> <contraseña>"],
    checks: ["sesion"],
  },
  {
    id: "token-sin-filtro",
    titulo: "Administrador completo en remoto (solo cuenta local)",
    descripcion:
      "Solo hace falta con cuenta administradora local: sin este valor, el administrador local entra recortado por UAC cuando accede por red y el gestor de servicios remoto responde «acceso denegado» aunque la contraseña sea la correcta. Se crea una sola vez en el destino; es el mismo ajuste que antes pedía WinRM. Con cuenta de dominio sobra: esa entra con su token completo y este valor no le afecta.",
    comandos: [
      "New-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' -Name LocalAccountTokenFilterPolicy -Value 1 -PropertyType DWord -Force",
    ],
    checks: ["scm"],
  },
  {
    id: "firewall",
    titulo: "Firewall: Compartir archivos y Administración remota de servicios",
    descripcion:
      "Las dos reglas que el empujón necesita: SMB (puerto 445) para copiar el agente al recurso C$ y la administración remota de servicios (RPC) para crear el servicio temporal que lo instala. Con el perfil en Privado o Dominio y la compartición activa suelen venir ya permitidas; si la sesión abre pero el servicio no se crea, es aquí donde mirar. Los comandos habilitan solo las reglas de los perfiles Dominio y Privado de cada grupo: en Público no se abre nada.",
    comandos: [
      // Se habilitan solo las reglas Dominio/Privado del grupo:
      // habilitar el grupo entero encendería también variantes
      // de perfil Público, y eso no se quiere.
      "Get-NetFirewallRule -DisplayGroup 'Compartir archivos e impresoras' | Where-Object { $_.Profile -match 'Domain|Private' } | Enable-NetFirewallRule",
      "Get-NetFirewallRule -DisplayGroup 'Administración remota de servicios' | Where-Object { $_.Profile -match 'Domain|Private' } | Enable-NetFirewallRule",
    ],
    checks: ["puerto445", "scm"],
  },
  {
    id: "sin-agente",
    titulo: "El agente no está ya instalado",
    descripcion:
      "Si USBMonitorService ya existe en el destino no hay nada que empujar: a ese equipo se llega por el canal del agente (la orden de actualización), y la tarea lo omite o lo actualiza según la opción elegida al crearla. Este paso es un dato de la comprobación, no un fallo.",
    comandos: [],
    checks: ["instalado"],
  },
];

export type EstadoPasoEmpuje = "cumple" | "no-cumple" | "sin-comprobar";

/** Forma mínima de un requisito comprobado (salida del empujador). */
export interface RequisitoComprobado {
  id: string;
  ok: boolean;
}

/**
 * Estado de un paso según el último resultado del empujador:
 * «cumple» solo si TODOS sus requisitos están presentes y en
 * verde; «no-cumple» si alguno de los presentes falló;
 * «sin-comprobar» si aún no hay resultado o la comprobación se
 * detuvo antes de llegar a ese paso (sin SMB no hay sesión que
 * comprobar, por ejemplo).
 */
export function estadoPasoEmpuje(
  paso: PasoEmpuje,
  checks: RequisitoComprobado[] | null,
): EstadoPasoEmpuje {
  if (!checks) return "sin-comprobar";
  const porId = new Map(checks.map((c) => [c.id, c.ok]));
  const presentes = paso.checks.filter((id) => porId.has(id));
  if (presentes.some((id) => !porId.get(id))) return "no-cumple";
  if (presentes.length === paso.checks.length) return "cumple";
  return "sin-comprobar";
}

/**
 * true si los pasos de preparación están en verde. El paso
 * «sin-agente» no cuenta: que el agente ya esté es un dato para
 * la tarea (omitir o ir por el canal), no un incumplimiento.
 */
export function pasosPreparacionCumplen(
  checks: RequisitoComprobado[] | null,
): boolean {
  if (!checks) return false;
  return PASOS_EMPUJE_VM.filter((paso) => paso.id !== "sin-agente").every(
    (paso) => estadoPasoEmpuje(paso, checks) === "cumple",
  );
}
