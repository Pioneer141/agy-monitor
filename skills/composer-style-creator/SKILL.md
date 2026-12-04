---
name: composer-style-creator
description: >-
  Design, validate, save, and live-apply custom Antigravity composer input box CSS styles
  into AGY Console (`agy-monitor`) via `agy-monitor_composer_style_mcp` (or CLI fallback).
  Use when the user asks to create, customize, tweak, or delete a custom input box style in AGY Console.
---

# AGY Console Custom Composer Style Creator

Use this skill whenever the user wants to design a new custom Antigravity composer (input box) style, tweak attributes (border-radius, border width, glass blur, padding, shadow), or manage existing custom styles in **AGY Console (`美化 → 输入框样式`)**.

## Tool Catalog (`agy-monitor_composer_style_mcp`)

| Tool | Purpose |
| :--- | :--- |
| `composer_style_list` | Inspect built-in presets, saved custom styles, currently active style ID, and active attribute tweaks. |
| `composer_style_save` | Create or update a custom composer style (`name`, `css`, optional `lightCss`, `description`, `preview`, `activate`, `tweaks`) and immediately stage live CSS. |
| `composer_style_apply` | Switch active `style_id` (built-in or `custom_cs_*`) and/or update attribute tweaks (`radius`, `borderWidth`, `blur`, `padding`, `shadow`, or `reset_tweaks: true`). |
| `composer_style_delete` | Delete a custom composer style by `id`. |

### Zero-Restart CLI Fallback (when MCP server has not yet loaded)

If `composer_style_save` is not yet visible in your MCP tool list (e.g., before the user restarts Antigravity after installing/updating), write a temporary JSON payload file (e.g., inside your conversation scratch directory) and execute the plugin's validated CLI script directly:

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\agy-monitor\sidecars\agy_monitor\backend\composer_style_cli.mjs" save "<path-to-payload.json>"
```

Supported subcommands: `list`, `save <jsonFile>`, `apply <jsonFile>`, `delete <styleId>`.

---

## Strict CSS Safety & Host Layout Rules (MUST FOLLOW)

Antigravity 2.0's real composer DOM consists of:
- Outer wrapper: `.surface-composer` (`{{WRAP}}`)
- **Single outer rounded card**: `.surface-composer-card` + sibling Queued Messages card (`[role="region"][aria-label="Queued messages"]`) — both automatically unified under `{{CARD}}`!
- Inner Lexical `contenteditable` editor: `#antigravity.agentSidePanelInputBox` *(automatically reset to transparent & borderless by AGY Console — **NEVER style this directly**!)*
- Bottom action bar: `.agy-composer-footer` (`{{FOOTER}}`) and submit button (`{{SEND}}`)

To guarantee zero double-boxes, zero layout collapse, and crisp dark/light adaptation:

1. **Always use placeholder selectors**:
   - `{{CARD}}` — outer composer card (default state)
   - `{{CARD_FOCUS}}` — outer composer card when focused (`:focus-within`)
   - `{{WRAP}}` — outer wrapper (rarely needed)
   - `{{FOOTER}}` — bottom toolbar row inside the card
   - `{{SEND}}` — send/submit button inside the footer
2. **NEVER use `::before` or `::after` pseudo-elements** (rejected by validator; they break host flex height and click hit-testing).
   - For gradient borders, ALWAYS use native double-layer background clipping:
     ```css
     {{CARD}} {
       border-radius: 18px !important;
       border: 1.5px solid transparent !important;
       background-color: transparent !important;
       background-image:
         linear-gradient(rgba(18, 20, 30, 0.92), rgba(18, 20, 30, 0.92)),
         linear-gradient(120deg, #f59e0b, #fde68a, #d97706) !important;
       background-origin: border-box !important;
       background-clip: padding-box, border-box !important;
       box-shadow: 0 0 24px rgba(245, 158, 11, 0.22), 0 12px 32px rgba(0, 0, 0, 0.45) !important;
     }
     ```
3. **NEVER use `@import`, `url(http...)`, `url(file:...)`, `javascript:`, or `</style>`**. Pure CSS colors, gradients, borders, shadows, `backdrop-filter`, and optional `@keyframes` (automatically stripped in Lite Mode) only.
4. **Use `!important`** on key visual declarations (`border-radius`, `background-color`, `background-image`, `border`, `box-shadow`, `backdrop-filter`) so custom styles cleanly override host defaults and wallpaper CSS.
5. **Always design BOTH dark mode (`css`) AND light mode (`lightCss`)** so switching Antigravity between Dark and Light themes keeps high text contrast and tasteful aesthetics! (Selectors inside `lightCss` are automatically prefixed for light mode.)
6. **Always include accurate `preview` tokens** (`bg`, `border`, `accent`, `radius`) so the miniature card in `AGY Console → 美化 → 输入框样式` faithfully previews your creation.

---

## End-to-End Workflow

1. **Understand the user's vibe**: If the user gave a style description (e.g. "黑金奢华磨砂 + 聚焦流光金边", "复古像素终端", "冰雪蓝玻璃"), design it directly without unnecessary back-and-forth. If the user submitted the blank starter prompt with no description yet, briefly ask what color palette, material (glass/paper/neon/minimal), or mood they want.
2. **Check existing styles (optional)**: Call `composer_style_list` if updating an existing custom style or avoiding duplicate names.
3. **Save & live-activate**: Call `composer_style_save` (or CLI fallback) with:
   - Concise `name` (2–8 Chinese chars or short English name)
   - Short `description`
   - Clean dark `css` + light `lightCss`
   - Matching `preview: { bg, border, accent, radius }`
   - `activate: true`
4. **Report back concisely**:
   - Confirm the saved style name & ID and summarize its visual highlights (dark + light + focus effect).
   - Include the one-click sidecar link so the user can inspect/tweak attributes (圆角 / 边框 / 模糊 / 内边距 / 阴影) or switch styles in AGY Console:
     ```markdown
     [AGY 控制台](sidecar://agy-monitor/agy_monitor/)
     ```
   - Ask if they want to iterate on border glow, animation speed, corner radius, or light-mode contrast.
