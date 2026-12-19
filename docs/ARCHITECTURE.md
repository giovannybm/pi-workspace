# Arquitectura de `pi-workspace`

Este monorepo organiza extensiones, temas, skills y librerías compartidas para **[Pi (`pi.dev`)](https://pi.dev)** usando **pnpm workspaces**. Su pieza central es un **bridge híbrido entre Pi y Google Antigravity (`agy`)** construido sobre el protocolo estándar **ACP (Agent Client Protocol)** de Gemini.

## 1. Estructura del Workspace

```text
pi-workspace/
├── package.json                                 # Scripts del monorepo y devDependencies compartidas
├── pnpm-workspace.yaml                          # Definición de workspaces por categoría
├── tsconfig.base.json                           # Configuración base de TypeScript (ESM / NodeNext)
├── docs/
│   └── ARCHITECTURE.md                          # Este documento
└── packages/
    ├── shared/
    │   └── acp-client/                          # @pi-workspace/acp-client
    │       └── Cliente ACP reutilizable (stdio JSON-RPC 2.0 sobre `agy acp`)
    ├── extensions/
    │   └── antigravity-acp/                     # @pi-workspace/pi-antigravity-acp
    │       └── Extensión Pi (herramientas + comandos interactivos + modo attach)
    ├── themes/
    │   └── antigravity-theme/                   # @pi-workspace/pi-theme-antigravity
    │       └── Tema OKHSL "antigravity-neon" para la TUI de Pi
    └── skills/
        └── antigravity-bridge-skill/            # @pi-workspace/pi-skill-antigravity
            └── Skill SKILL.md que guía a Pi sobre cuándo delegar a Antigravity
```

Cada paquete dentro de `packages/extensions/`, `packages/themes/` y `packages/skills/` es un **Pi package** instalable de forma independiente mediante `pi install ./packages/...` o `pi -e ./packages/...`.

## 2. Cómo funciona el Bridge Pi ↔ Antigravity (`agy acp`)

```text
┌────────────────────────────────────────────────────────────────────┐
│                        Pi Coding Agent (TUI / RPC)                 │
│                                                                    │
│  ┌──────────────────────┐   ┌───────────────────────────────────┐  │
│  │ Tools para el LLM    │   │ Comandos + Modo Attach (/agy)     │  │
│  │ - antigravity_prompt │   │ - /agy <prompt>                   │  │
│  │ - antigravity_session│   │ - /agy-attach (relay directo)     │  │
│  └──────────┬───────────┘   │ - /agy-status / /agy-mode / ...   │  │
│             │               └─────────────────┬─────────────────┘  │
│             └────────────────┬────────────────┘                    │
│                              ▼                                     │
│                   AntigravityBridgeManager                         │
│     • Ciclo de vida lazy (arranca al usar, cierra en shutdown)     │
│     • Persiste sessionId y configuración en la sesión de Pi        │
│     • Traduce permisos ACP -> ctx.ui.select / política auto        │
│     • Stream de updates -> onUpdate / status / widgets de Pi       │
└──────────────────────────────┬─────────────────────────────────────┘
                               │ @pi-workspace/acp-client
                               │ (JSON-RPC 2.0 NDJSON over stdio)
                               ▼
                 ┌───────────────────────────┐
                 │      agy acp --stdio      │
                 │  Antigravity ACP Server   │
                 │  • initialize             │
                 │  • session/new            │
                 │  • session/load / resume  │
                 │  • session/prompt         │
                 │  • session/cancel         │
                 │  • session/set_mode       │
                 │  • session/update (notif) │
                 │  • session/request_perm   │
                 └───────────────────────────┘
```

### Principios de diseño

1. **Separación en capas (`@pi-workspace/acp-client` vs `@pi-workspace/pi-antigravity-acp`)**
   - `@pi-workspace/acp-client` no depende de Pi: encapsula el subproceso `agy acp`, la conexión `@agentclientprotocol/sdk`, eventos tipados de streaming (texto, pensamientos, tool calls, plan), cancelación y callbacks de permisos. Puede reutilizarse en otras extensiones, CLIs o tests.
   - `@pi-workspace/pi-antigravity-acp` conecta ese cliente con el `ExtensionAPI` de Pi 1.8+:
     - **Herramientas para el LLM de Pi**: `antigravity_prompt` (delegar tareas con streaming de progreso) y `antigravity_session` (inspeccionar estado, listar/crear/reanudar sesiones, cambiar modo, cancelar o cerrar).
     - **Comandos interactivos**: `/agy <prompt>`, `/agy-attach` (alterna un modo relay que envía tus mensajes directamente a Antigravity interceptando el evento `input`), `/agy-status`, `/agy-mode`, `/agy-session`, `/agy-cancel`, `/agy-reset`.
     - **Gestión de permisos configurable**: política `"ask"` (pregunta en la TUI con `ctx.ui.select(..., { blockedKind: "permission" })`), `"allow-once"`, `"allow-always"` o `"deny"`, además de soporte para modos de sesión de Antigravity (`default`, `accept-edits`, `plan`, etc.).

2. **Ciclo de vida seguro para Pi**
   - El factory de la extensión **no** levanta procesos en segundo plano al cargar.
   - El subproceso `agy acp` se lanza de forma lazy cuando se invoca un comando o herramienta.
   - El handler `session_shutdown` cierra la sesión ACP y termina el subproceso limpiamente de forma idempotente.
   - Los paquetes host de Pi (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox`) se declaran únicamente en `peerDependencies: "*"` dentro de la extensión, evitando duplicados en tiempo de ejecución.

3. **Hardening inspirado en producción (`EstebanForge/pi-extensions/packages/pi-antigravity-bridge`)**
   - **Reutilización de sesiones en memoria (`heldSessions`, issue #21)**: evita llamar `session/load` sobre una sesión ya abierta en el proceso vivo de `agy acp` (previene carreras de replay que terminan el siguiente turno prematuramente).
   - **Supresión de replay durante `session/load`**: descarta notificaciones `session/update` mientras `session/load` reproduce historial previo.
   - **Aislamiento de proceso y Windows (`windowsHide: true`, issue #42)**: oculta la ventana de consola en Windows, protege `stdin` contra `EPIPE` y cierra el grupo de procesos en POSIX al hacer `dispose()`.
   - **Redacción de secretos en `stderr`**: limpia claves (`AIza...`, `ya29...`, `Authorization: Bearer ...`, campos token JSON) antes de mostrar diagnósticos en `/agy-status` o `/agy-doctor`.
   - **Permisos fail-closed con memoria de sesión**: valida `optionId` contra las opciones ofrecidas por el servidor, aplica timeout (default 480s), drena diálogos pendientes al cancelar/desconectar y recuerda decisiones `allow_always` / `reject_always` por herramienta en la conexión.
   - **Parsing seguro de booleanos (issue #23)**: `"off"`, `"false"` y `"0"` nunca se evalúan como `true`.
   - **Detección de avisos de cuota (issues #39 y #43)** y filtrado del eco heredado `"approved but never executed"` en `tool_call_update`.
   - **Extracción de diffs nativos** desde `tool_call.content[]` (`type: "diff"`) y lectura de `usage` cuando el servidor lo reporta.

4. **Roadmap — Fase 2 (Provider `/model` + MCP Tool Bridge)**
   - Exponer modelos `antigravity/*` directamente en el selector `/model` de Pi vía `pi.registerProvider("antigravity", { streamSimple })`.
   - Añadir un servidor MCP HTTP local dentro del proceso de Pi y pasarlo mediante `mcpServers` (ya soportado en `AntigravityAcpClientOptions.mcpServers`) para que Antigravity pueda invocar herramientas/extensiones nativas de Pi.

5. **Escalabilidad del Workspace**
   - Añadir una nueva extensión: crear un directorio en `packages/extensions/<nombre>/` con `package.json` (`keywords: ["pi-package"]`, `pi.extensions`).
   - Añadir un nuevo tema: crear en `packages/themes/<nombre>/` o agregar otro `.json` a `packages/themes/antigravity-theme/themes/`.
   - Añadir un nuevo skill: crear en `packages/skills/<nombre>/skills/<skill-name>/SKILL.md`.
