# pi-workspace

Workspace monorepo de extensiones, temas, skills y utilidades para **[Pi (`pi.dev`)](https://pi.dev)**, centrado en el bridge entre **Pi** y **Google Antigravity (`agy`)** usando el protocolo **ACP (Agent Client Protocol)** de Gemini.

## Subproyectos

| Paquete | Ruta | Tipo | Descripción |
| --- | --- | --- | --- |
| `@pi-workspace/acp-client` | [packages/shared/acp-client](packages/shared/acp-client) | Librería | Cliente TypeScript de `agy acp` sobre JSON-RPC 2.0 (`stdio`) |
| `@pi-workspace/pi-antigravity-acp` | [packages/extensions/antigravity-acp](packages/extensions/antigravity-acp) | Pi Extension | Bridge híbrido (herramientas LLM + comandos `/agy` + modo `/agy-attach`) |
| `@pi-workspace/pi-theme-antigravity` | [packages/themes/antigravity-theme](packages/themes/antigravity-theme) | Pi Theme | Tema oscuro `antigravity-neon` en formato OKHSL |
| `@pi-workspace/pi-theme-gio-dev` | [packages/themes/gio-dev-theme](packages/themes/gio-dev-theme) | Pi Theme + Header | Tema `gio-dev` + header pixel-art `gio.dev    (pi info)       (pi logo)` |
| `@pi-workspace/pi-skill-antigravity` | [packages/skills/antigravity-bridge-skill](packages/skills/antigravity-bridge-skill) | Pi Skill | Skill `antigravity-acp` con guías de delegación efectiva |

Ver [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) para el diagrama y diseño técnico completo.

## Requisitos

- Node.js `>= 22.19.0`
- `pnpm` `>= 10`
- `pi` (`@earendil-works/pi-coding-agent` `>= 1.8.0`)
- `agy` (Google Antigravity CLI con subcomando `agy acp` autenticado)

## Uso rápido

```bash
# 1. Instalar dependencias y compilar paquetes compartidos
pnpm install
pnpm build

# 2. Verificar tipos y pruebas
pnpm typecheck
pnpm test

# 3. Listar los modelos de Antigravity directamente en Pi
pi --no-extensions -e ./packages/extensions/antigravity-acp --list-models

# 4. Iniciar Pi usando directamente un modelo de Antigravity
pi -e ./packages/extensions/antigravity-acp --provider antigravity --model gemini-4-neon

# 5. Probar el bridge junto con el tema + header pixel-art `gio.dev` y el skill:
pi \
  -e ./packages/extensions/antigravity-acp \
  -e ./packages/themes/gio-dev-theme \
  --theme ./packages/themes/gio-dev-theme/themes/gio-dev.json \
  --use-theme gio-dev \
  --skill ./packages/skills/antigravity-bridge-skill/skills
```

### Instalación local en Pi

```bash
pi install ./packages/extensions/antigravity-acp
pi install ./packages/themes/gio-dev-theme
pi install ./packages/themes/antigravity-theme
pi install ./packages/skills/antigravity-bridge-skill
```

## Comandos del Bridge en Pi

Una vez cargada la extensión `@pi-workspace/pi-antigravity-acp`:

- `/agy <prompt>` — Envía un prompt directo a la sesión activa de Antigravity vía ACP.
- `/agy-attach` — Activa/desactiva el modo relay directo (todo lo que escribas en Pi pasa a Antigravity hasta volver a ejecutar `/agy-attach`).
- `/agy-status` / `/agy-doctor` — Muestra estado de conexión, `sessionId`, modo, agente custom, comandos ACP, política de permisos y `stderr` redactado.
- `/agy-session [new|list|resume <id>|load <id>|fork|close]` — Administra sesiones ACP.
- `/agy-mode [modo]` — Cambia el modo de ejecución (`auto` por defecto, persistido en `~/.pi/agent/antigravity-acp.json`).
- `/agy-model [modelo]` — Cambia el modelo ACP en vivo vía `session/set_config_option`.
- `/agy-permissions [ask|allow-once|allow-always|deny|clear-memory]` — Configura la política de permisos (`allow-always` por defecto, persistido globalmente).
- `/agy-mcp [list|on|off|reload]` — Inspecciona, activa/desactiva o recarga la herencia automática de servidores MCP de Pi hacia `agy acp` (activada por defecto).
- `/agy-orch [cmd] [tarea]` — Lanza comandos de orquestación nativos de Antigravity (solo activo con modelos `antigravity/*`).
- `/agy-agent [nombre|default]` — Lista o selecciona un agente personalizado de `agy agents` (solo activo con modelos `antigravity/*`).
- `/swarm`, `/teamwork`, `/boost`, `/plan`, `/goal`, `/grill-me`, `/browser`, `/run-workflow` — Interceptados y ejecutados directamente con widget de progreso de workers y plan **solo cuando el modelo activo en Pi es `antigravity/*`**.
- `/agy-cancel` — Cancela el turno en curso en Antigravity.
- `/agy-reset` — Cierra la sesión actual y reinicia el proceso `agy acp`.

Además, el modelo de Pi dispone de las herramientas `antigravity_prompt`, `antigravity_session` y (únicamente cuando el modelo activo es `antigravity/*`) `antigravity_orchestrate`.
