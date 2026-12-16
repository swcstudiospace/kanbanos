# Rebrand + Brand-Slot Inventory — Wave 3 input [SPE-48394][SPE-48396][SPE-48399]

Date: 2026-12-14. Method: case-insensitive grep counts in workspace snapshot (no git; tracked/generated split requires host git ls-files). Rename execution gated Q1/Q11 + host tooling; this is the classification the sweep will execute against.

## Hit counts by area (files matching `zcode`, ts/tsx/js/mjs/json/md/yml/yaml; ZCODE\_ subset ts/tsx/mjs/md)

| Area                                         | zcode files                                                                                                                                              | ZCODE\_ files | Dominant class                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| apps/zcode-cli                               | 2520                                                                                                                                                     | 354           | must-rename + legacy-migration (cli bin name `zcode`, env, config)                          |
| packages/desktop                             | 1637                                                                                                                                                     | 618           | must-rename + legacy-migration (Electron app id, data dirs, tray/build)                     |
| packages/ui                                  | 1605                                                                                                                                                     | 99            | must-rename (UI copy, @zcode/\* imports)                                                    |
| docs                                         | 1267                                                                                                                                                     | 326           | must-rename; changelog entries = historically justified                                     |
| packages/services                            | 468                                                                                                                                                      | 76            | must-rename + legacy (session DB paths)                                                     |
| packages/shared                              | 210                                                                                                                                                      | 60            | legacy-migration-required (protocol channels `zcode:*`, `zcode-artifact://`, persisted ids) |
| scripts                                      | 92                                                                                                                                                       | 46            | must-rename (build/dist layout `dist/zcode/`, install paths)                                |
| packages/web                                 | 78                                                                                                                                                       | 10            | must-rename                                                                                 |
| packages/server                              | 51                                                                                                                                                       | 21            | must-rename + legacy                                                                        |
| packages/provider                            | 15                                                                                                                                                       | 0             | must-rename (builtin ids zai/bigmodel are NOT zcode hits — W5 auth scope)                   |
| packages/client / rpc / config / third-party | 13 / 3 / 7 / 5                                                                                                                                           | 1 / 0 / 0 / 0 | must-rename; third-party = vendored, review per-file                                        |
| Root docs                                    | README.md, README.en.md, NOTICE.md, UI_PLUGIN.md, CONTEXT.md, DESIGN.md, AGENTS.md, package.json, pnpm-workspace.yaml, mise.toml, Dockerfile.desktop-e2e | —             | must-rename (NOTICE upstream Z.AI attribution = justified retain)                           |

Package names: 40+ `@zcode/*` (incl. @zcode-dev/plugin-api) — rename requires lockfile/workspace regeneration on host (pnpm unavailable here).

## Classification rules for execution

- **must-rename**: user-visible strings, titles, package/bin names, log prefixes, new env/config identifiers, docs copy.
- **legacy-migration-required**: existing `ZCODE_*` env, `zcode:` protocol channels, `zcode-artifact://` scheme, data dirs, persisted session/config keys — read-compat + consented migration (W6), never blind replace.
- **historically justified**: dated changelog lines in README, upstream copyright in NOTICE/THIRD-PARTY-NOTICES.
- **vendored/generated**: third-party/, THIRD-PARTY-NOTICES.md (3.5 MB), binary/.e2e artifacts — per-file review, default retain.

## Brand slots (every slot the new logo must fill)

| Slot                | Path/source                                                       | Formats                                                                                |
| ------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Public logo set     | public/logo/icons/                                                | png 16/24/32/48/64/128/256/512/1024, icon.icns, icon.ico                               |
| Public raster       | public/icon_512@2x.png                                            | png                                                                                    |
| Desktop build icons | packages/desktop/build/                                           | icon.png, icon.icns, icon.ico, icon_windows.png, icon_installer.{png,icns,ico}, icons/ |
| Tray icon           | electron-builder.config.js:932 (build/icon.ico → tray_icon.ico)   | ico                                                                                    |
| Web favicon         | packages/web/index.html:8 (inline embedded icon, comment in zh)   | embedded                                                                               |
| README hero         | README.md `<img src="public/logo/icons/1024x1024.png" width=128>` | png (banner slot is new, Q11)                                                          |

Not Autonogrammer slots (retain): packages/ui/src/assets/provider-icons/\* (third-party provider logos incl. openrouter/zai/bigmodel), cli/payment/channel/plugin icon sets, desktop chrome-extension icons.

## Gate

Zero unjustified hits + slot-by-slot contrast/legibility evidence = W3 done (Wave 8 register). Currently: inventory done, rename/logo/banner/LICENSE execution blocked on Q1 (licence+holder), Q11 (brand direction), host git/pnpm.
