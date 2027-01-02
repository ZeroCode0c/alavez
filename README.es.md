# alavez

[English](README.md) · **Español**

[![CI](https://github.com/ZeroCode0c/alavez/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeroCode0c/alavez/actions/workflows/ci.yml)
[![Rust](https://img.shields.io/badge/rust-1.85%2B-b7410e)](https://www.rust-lang.org)
[![Licencia](https://img.shields.io/badge/licencia-MIT-blue)](LICENSE)

**Ver una película juntos cuando cada quien ya tiene su propia copia.** Sin biblioteca en un
servidor, sin streaming y sin cuentas: la sala mantiene a todos en el mismo fotograma,
incluso cuando vuestras copias son rips distintos a distintos fotogramas por segundo.

> **Estado: temprano, pero funciona.** Dos agentes, dos mpv y el **coordinador de verdad** se
> han movido de extremo a extremo en una sola máquina, y lo que esto existe para hacer
> funciona: un rip con dos segundos de negro delante se midió, solo por el audio, con un
> milisegundo de error, y un acelerado PAL se identificó como exactamente 25/23.976 — ninguno
> de los dos declarado, los dos deducidos. Después ambos reproductores cayeron en el mismo
> momento de la misma película. Lo que no se ha probado nunca es la sala en un navegador
> contra varias máquinas de verdad, y sigue sin haber versión publicada ni binario: se instala
> desde este repositorio. Mira el changelog.

- **Tu archivo, tu reproductor.** Cada quien reproduce su copia desde su disco en mpv. La
  red lleva tiempo y unos kilobytes de huellas de audio; nunca vídeo.
- **Las copias distintas también encajan.** Dos rips de la misma película se emparejan
  correlacionando su audio, lo que recupera tanto el desfase como la escala de fotogramas
  entre ellos.
- **Sin burocracia.** Una sala es un enlace. Sin cuentas, sin dueño y sin permisos:
  cualquiera en la sala puede añadir, reordenar, quitar, reproducir e invitar.
  [Lee lo que eso cuesta](PHILOSOPHY.es.md#cero-burocracia-y-lo-que-cuesta).
- **Nada que rellenar.** El único campo de texto es el chat. Títulos, duraciones, hashes,
  miniaturas, rutas y alineación se deducen de los archivos que eliges.
- **Nadie bloquea a nadie.** Una playlist se reproduce tengan o no todos todo lo que hay en
  ella.

## Cómo encaja

Tres piezas en un repositorio, publicadas juntas:

| Pieza | Qué hace | Lenguaje |
| --- | --- | --- |
| [`coordinator/`](coordinator) | Guarda las salas, elige qué reloj sigue la sala, correlaciona el audio para sacar los desfases y reparte por WebSocket. No abre ni un archivo de vídeo. | Rust |
| [`agent/`](agent) | Corre en cada máquina: conoce los archivos y sus rutas, los hashea, saca las huellas y la miniatura, lanza mpv y obedece a la sala. | TypeScript |
| [`web/`](web) | La sala: playlist, disponibilidad, chat, invitaciones. La sirve el coordinador. No es un reproductor. | — |

## Instalación

Con Nix, desde este repositorio:

```sh
# El coordinador, con la sala servida desde dentro. Un puerto, nada de medios.
nix run github:ZeroCode0c/alavez

# La mitad local: los archivos, mpv, y nada que decida.
nix run github:ZeroCode0c/alavez#agent -- watch <enlace> --file <tu copia>
```

**De dónde sale el primer enlace.** Abre la dirección del propio coordinador —
`http://127.0.0.1:8347` por defecto— y pulsa *Crear una sala*. La dirección a la que te lleva
es la invitación: pásasela a quienes vais a ver la película y apunta ahí el agente de cada
quien. Entrar es ese enlace y nada más; no hay una segunda cosa que configurar.

**Sin abrir una terminal.** Una vez instalado, el paquete del agente se queda con los enlaces
`alavez://`, y el botón *Abrir en mpv* de la sala se la entrega. El comando sigue impreso
debajo del botón, porque un esquema que nadie ha reclamado en la máquina no hace nada en
absoluto y tampoco lo dice.

En NixOS, como servicio:

```nix
{
  inputs.alavez.url = "github:ZeroCode0c/alavez";

  # en tu configuración
  imports = [ inputs.alavez.nixosModules.default ];
  services.alavez.enable = true;          # 127.0.0.1:8347 por defecto, a propósito
  environment.systemPackages = [ inputs.alavez.packages.${system}.alavez-agent ];
}
```

**Cuando una noche sale mal.** El agente apunta cada sesión en
`~/.local/state/alavez/agent.log` (`$XDG_STATE_HOME/alavez/agent.log`), se haya pedido
`--verbose` o no: el desfase que midió, qué hacía el reloj, cada reconexión, rotado a los
4 MiB. Ese es el archivo que hay que leer, o que adjuntar a una incidencia — `--verbose` solo
añade esas mismas líneas a la terminal, que una sala abierta desde el botón *Abrir en mpv* no
tiene. `--no-log` lo apaga. El coordinador no tiene log propio: cuenta lo que hace por la
salida de error, que con el servicio de arriba es `journalctl -u alavez`.

**Lee [`SECURITY.md`](SECURITY.md) antes de atarlo a algo que alcance un desconocido.** El
token de una sala es toda la pertenencia: no hay cuentas ni a quién pedirle permiso.

Sin Nix, construye las tres piezas como cuenta [Desarrollo](#desarrollo). No hay release ni
paquete en ningún otro sitio todavía.

## Desarrollo

```sh
make check      # todo lo que corre el CI
make test       # sólo las pruebas
make fmt        # formatear
```

El coordinador es un workspace de Cargo:

```sh
cd coordinator
cargo test -p spfp1        # las características de audio y el correlador
cargo clippy --all-targets
```

`docs/coordinator.md` es el diseño que sigue el código: un actor por sala, los estados
ilegales hechos irrepresentables, y la lista de qué piezas se portan del fork y cuáles se
tiran. Léelo antes de tocar la máquina de estados.
[`CONTRIBUTING.md`](CONTRIBUTING.md) cubre el resto.

## Idiomas

Inglés y español desde el principio. El chat y la sala se traducen con catálogos JSON
planos en `i18n/`; lo que se dirige a una máquina (el protocolo de cable, los registros) se
queda en inglés. Añadir un idioma es un `<código>.json` nuevo con las mismas claves — mira
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## Seguridad

El coordinador abre un puerto y el agente lanza un reproductor y guarda tokens de sala, así
que lee [`SECURITY.md`](SECURITY.md) antes de sacar una sala fuera de tu propia red. En
corto: **el token de una sala es toda la pertenencia, y la sala no te protege de la gente a
la que invitas.** Eso es el diseño, no un agujero en él.

## Licencia

MIT — mira [LICENSE](LICENSE).
