# BluePatagon Timesheet — Auto Cargar Horas (Userscript)

Userscript para **Tampermonkey** o **Violentmonkey** que agrega una barra de acciones rápidas en `https://bluepatagon.com/timesheet/` para cargar automáticamente tus horas de hoy o completar días hábiles faltantes.

## Instalación

Instalación directa con 1 clic desde Greasy Fork: https://greasyfork.org/en/scripts/612392-bluepatagon-timesheet-auto-cargar-horas

O de forma manual:

1. Instalá la extensión **Tampermonkey** o **Violentmonkey** en tu navegador (Chrome, Edge, Brave, Firefox, etc.).
2. Abrí el panel de la extensión y elegí **Crear nuevo script** (o arrastrá el archivo `.user.js` al navegador).
3. Copiá y pegá el contenido completo de [bluepatagon-timesheet-autofill.user.js](bluepatagon-timesheet-autofill.user.js).
4. Guardá el script (`Ctrl+S`).
5. Entrá a `https://bluepatagon.com/timesheet/` e iniciá sesión normalmente: vas a ver la barra nueva justo debajo de **Historial de Horas**.

> **Importante:** El script usa `@grant none` para poder interactuar directamente con el selector de fecha **Flatpickr** de la página. No envía datos a ningún servidor externo ni guarda contraseñas.

## Qué hace cada botón

- **⚡ Cargar Hoy (8h)**
  - Si hoy todavía no tiene un registro (y es día hábil), abre el modal, completa todos los campos y pulsa **Registrar** automáticamente.
  - Si hoy ya está cargado (muestra `✓ Hoy cargado`) o es fin de semana, te pide confirmación antes de enviar.
- **📅 Completar Faltantes**
  - Muestra un contador con los días hábiles (`Lun-Vie`) faltantes desde tu último registro hasta hoy.
  - Siempre abre una ventana de confirmación con checkboxes para que elijas qué días cargar (y una opción para mostrar todos los días hábiles sin cargar del mes actual).
  - Mientras corre una carga múltiple podés frenarla con el botón **Detener**.
- **⚙️ Configuración**
  - En el primer uso elegí y guardá tus propios valores desde listas desplegables dinámicas (`<select>`) cargadas automáticamente con las opciones reales de la página:
    - Tipo de Hora (por defecto `Horas Productivas`)
    - Actividad
    - Cliente
    - Código de Orden (se actualiza automáticamente según el Cliente elegido)
  - Campos editables de texto para Duración (`8`), Comentarios, Etiqueta (opcional) y Feriados / días excluidos (`DD/MM/YYYY` separados por coma).
  - **Sugerencias de feriados de Argentina**: consulta la API gratuita con CORS [ArgentinaDatos](https://api.argentinadatos.com/v1/feriados/) para mostrar el próximo feriado y los feriados hábiles del mes actual como botones que agregan o quitan la fecha con un clic. También te avisa si hoy o algún día faltante coincide con un feriado nacional (dejándolo desmarcado por defecto en **Completar Faltantes**).
  - La configuración se guarda localmente en `localStorage` bajo la clave `bp_timesheet_autofill_cfg_v1` (y los feriados se cachean 24 horas).

## Licencia

Distribuido bajo licencia **MIT**.
