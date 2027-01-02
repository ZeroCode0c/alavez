# Filosofía

[English](PHILOSOPHY.md) · **Español**

`alavez` nació de un fork de Jellyfin y acabó marchándose de él. Quedarse con el motor de
sincronización y tirar lo demás no fue simplificar por simplificar: lo que se tiró
estorbaba. Este documento dice para qué existe el proyecto y, más útil todavía, qué se
niega a hacer. Cuando una decisión no es evidente, se zanja aquí.

## Una sala, no un servidor

Un servidor posee los medios, decide quién puede verlos y los envía. `alavez` no posee
nada. Es una sala: un sitio donde cuatro personas que ya tienen la misma película le dan al
play en el mismo instante.

Todo lo que sigue sale de esa frase. No hay biblioteca que cuidar, ni catálogo que
explorar, ni metadatos que buscar, ni carátulas que rascar, ni usuarios que administrar, ni
escalera de transcodificación, ni ancho de banda que planificar. La red lleva tiempo, texto
y unos kilobytes de huellas de audio. **Nunca lleva vídeo.**

## Cero burocracia, y lo que cuesta

No hay cuentas. No hay dueño, ni administrador, ni roles, ni permisos. Cualquiera en la
sala puede añadir un vídeo, reordenar la playlist, quitar una entrada, empezar la
reproducción, pausar a todo el mundo e invitar a alguien más. Una sala es un enlace; tener
el enlace es toda la pertenencia.

Es deliberado y tiene un precio, que se dice claro en vez de esconderse: **la sala no
protege de la gente que hay dentro.** Alguien a quien invitaste puede vaciar la playlist.
Ése es un desenlace aceptable para cuatro amigos viendo una película, y es el modelo
equivocado para cualquier otra cosa. Si lo que se muestra se estropearía porque un
desconocido tenga el enlace, `alavez` es la herramienta equivocada — no mal configurada,
equivocada.

A cambio nadie configura nada, nadie espera a que le aprueben una invitación, y nadie se
queda fuera de una película porque quien montó la sala se fue a dormir.

## Cada quien trae su archivo

Cada miembro reproduce su propia copia, de su propio disco, en su propio reproductor. Dos
copias de la misma película casi nunca son idénticas —otro rip, otros fotogramas por
segundo, otra pista de audio—, así que la sala no da por hecho que lo sean. Las copias
idénticas se emparejan por un hash rápido; las distintas se emparejan **correlacionando su
audio**, lo que da el desfase y la escala de tiempo que llevan una línea temporal a la
otra.

Es lo único de verdad difícil del proyecto, y es la razón por la que el motor merecía
conservarse cuando el fork no.

El streaming no es un plan B. No hay copia en el servidor que emitir.

## Las abstracciones se completan solas

El único campo de texto de toda la interfaz es el del chat.

Eliges archivos; lo demás se deduce. El título, la duración, el hash rápido, el fotograma
representativo, la ruta en tu disco, si tu copia coincide con la de alguien y cuánto está
desplazada: nada de eso se escribe, y nada de eso se pregunta. Crear una sala es un botón.
Tu nombre llega puesto y lo reescribes si te importa. Invitar es copiar un enlace. Añadir
vídeos abre el diálogo de archivos de tu propia máquina.

Un formulario es una pregunta que el programa no supo contestar solo. Cada uno es un
pequeño fracaso.

## No se le exige nada al reproductor

mpv reproduce lo que se le dice y sigue el reloj. No se le pide entender salas, tokens,
playlists ni hashes, y no se le parchea, ni se le rodea de scripts, ni se le envuelve en un
protocolo propio. La sala web guarda el conocimiento y le entrega al reproductor todo lo
que necesita, la ruta del archivo incluida.

El navegador es la sala: playlist, disponibilidad, chat, invitaciones. No es un
reproductor. Todo lo que existía para que un navegador pudiera decodificar el Matroska de
otro —la compilación de ffmpeg a WebAssembly, el remultiplexor a MP4 fragmentado, los
husmeadores de contenedores, las sondas de códecs— se ha ido, y con ello los cuatro errores
distintos que existían para esquivar.

## Medir, nunca predecir

Si dos copias encajan se **mide**, correlacionando su audio, no se adivina con una tabla de
códecs, de fotogramas por segundo ni de duraciones. Esta regla se aprendió cara en el fork
del que viene, donde una tabla de nombres de códec decidía si un archivo se reproduciría y
cada fila equivocada era una sala que se unía, se declaraba sana y moría a los segundos.

Una tabla es una predicción sobre dos motores que no se conocen. Una medición es una
respuesta sobre *este* archivo.

La regla llega más lejos que los archivos. Una copia que se desfasa no se desfasa *al azar*:
un cristal está a unas partes por millón y ahí se queda, así que el hueco crece a un ritmo, y
un ritmo se puede medir. Corregir la posición una y otra vez es un programa tratando el
síntoma porque nunca miró la causa; el agente lee la pendiente de su propio hueco y se la
quita a la velocidad de reproducción, y después no queda nada que corregir. Menos
correcciones no es la meta. *Ninguna* lo es, y el camino es una medición.

## La comodidad se elige, la exactitud no

Cuánto puede desfasarse alguien antes de que la sala lo traiga de vuelta se mide de su propia
red, porque corregir a alguien por menos que su propio error de medida sólo hace que la imagen
dé tirones. Pero el número que sale es sobre una *línea*, y una sala la ven personas: a veces
importa menos que dos imágenes estén a un cuarto de segundo que tener una imagen que nadie
toca, y sólo quien está delante de la pantalla sabe cuál de las dos noches es ésta.

Por eso el deslizador de la sala pide **más** holgura, nunca menos. El coordinador se queda
con el mayor de lo que pediste y de lo que mide tu línea. La comodidad es tuya; la exactitud
que tu red no tiene no es tuya para reclamarla.

## Nadie bloquea a nadie

Una playlist empieza tengan o no todos todo lo que hay en ella. Quien no tenga la entrada
que se está reproduciendo se salta ésa, se queda en la sala, sigue hablando en el chat y
vuelve en la siguiente. La reproducción nunca queda secuestrada por el más lento, el peor
preparado o el ausente.

Lo mismo vale para quien esté llenando el búfer: que un seguidor se atasque no congela a
todos. Sólo el miembro cuyo reloj sigue la sala puede detenerla, y si se atasca lo
bastante, la sala elige a otro y sigue.

## Una sala termina cuando todos la han abandonado

No hay quien cierre una sala ni quien tenga que quedarse despierto para mantenerla abierta.
Dura mientras quede alguien localizable dentro, y se limpia —playlist incluida— en cuanto no
queda nadie.

Así que reiniciar una sala es que todos se vayan yendo y que alguien haga una nueva. No lo
decide un dueño, no hace falta un líder para ello, y no hay que confiarle la decisión a nadie.

Irse es un botón y te quita de la lista; estar ilocalizable no lo es, y te guarda el sitio
mientras la sala dure, así que un apagón no te cuesta más que el rato que estuviste fuera. La
diferencia también importa al final: una sala cuyo último miembro **pulsó salir** termina en el
acto, porque alguien lo dijo, mientras que una cuyo último miembro simplemente **se apagó** se
guarda veinte minutos, porque nadie dijo nada y el router aún puede volver.

Una sala nueva es nueva de verdad: el enlace de anoche no la abre, y la identidad de anoche no
es la tuya en ella.

## El color dice de quién es el problema

La disponibilidad se ve en el contorno de cada entrada, y el color codifica **de quién es el
problema**, no cuánta gente tiene el archivo:

| Color | Significado | Quién actúa |
| --- | --- | --- |
| Rojo | A ti te falta | Tú |
| Amarillo | A alguien le falta, no a ti | Esa persona, o nadie |
| Verde | Lo tienen todos | Nadie |

Un archivo que sólo tienes tú es amarillo, no rojo: por tu parte no pasa nada, así que para
ti no hay urgencia. Un contorno discontinuo significa que alguna copia es otro rip y se
alineará por audio. El color nunca lleva el significado solo: cada entrada lo dice también
con palabras, y nombra a quien le falta.

## Un solo repositorio

El coordinador, el agente local y la sala viven en un repositorio, se construyen y se
publican juntos. El fork al que esto sustituye estaba repartido en tres, y mantener un
protocolo de cable coherente entre tres repositorios —con un alias de rutas que salía de un
clon para entrar en otro y que así pasara la comprobación de tipos— costó más de lo que
nunca dio.

Un repositorio, un protocolo, una versión.
