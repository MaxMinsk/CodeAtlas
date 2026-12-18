# Сборка и распространение CodeAtlas Desktop

| Платформа | Раннер GitHub Actions | Установщик |
|---|---|---|
| Windows x64 | `windows-2025` | `CodeAtlas-windows-x64.exe` |
| macOS Apple Silicon | `macos-15` | `CodeAtlas-macos-arm64.dmg` |
| macOS Intel | `macos-15-intel` | `CodeAtlas-macos-x64.dmg` |

Сборки выполняются на компьютерах с целевой ОС и архитектурой. В каждый установщик входит автономная копия серверной части CodeAtlas с .NET. Для работы с локальными репозиториями на компьютере пользователя нужен Git. [Раннеры GitHub Actions](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)

## Локальная сборка

Для сборки понадобятся Node.js 24, Rust со стабильным набором инструментов и .NET SDK 10 версии, совместимой с `global.json`. На Windows установите Visual Studio Build Tools с компонентом «Разработка классических приложений на C++», Windows SDK и WebView2. На macOS установите Xcode с инструментами командной строки. [Требования Tauri](https://v2.tauri.app/start/prerequisites/)

Из корня репозитория выполните

```sh
npm ci
npm run desktop:build
```

На Windows установщик появится в `desktop/target/release/bundle/nsis/`, на macOS — в `desktop/target/release/bundle/dmg/`. Скрипт `npm run desktop:prepare` готовит файлы приложения и серверную часть в `desktop/backend`. После подготовки `npm run desktop:bundle` запускает сборку Tauri.

Для проверки упакованного сервера выполните `node tests/desktop.mjs desktop/backend/CodeAtlas.exe` в Windows или `node tests/desktop.mjs desktop/backend/CodeAtlas` на macOS. Команда `cargo test --locked --release --features custom-protocol --manifest-path desktop/Cargo.toml` проверяет оболочку после подготовки файлов приложения.

## Сборка в GitHub Actions

1. Для проверки откройте **Actions → CodeAtlas Desktop → Run workflow**. Скачайте нужный архив из раздела **Artifacts** завершившегося запуска. В архиве будут установщик и его контрольная сумма SHA-256.
2. Для выпуска обновите версии приложения и Rust-пакета в `desktop/tauri.conf.json` и `desktop/Cargo.toml`, обновите `desktop/Cargo.lock` командой `cargo check --manifest-path desktop/Cargo.toml` после подготовки сервера и зафиксируйте изменения. Отправьте тег вида `v1.2.3` на проверенный коммит закрытого репозитория. В случае успешной сборки всех трёх платформ workflow создаст черновик GitHub Release, приложит установщики и их контрольные суммы.
3. Проверьте черновик и подписи, заполните описание и опубликуйте выпуск вручную. Существующий выпуск с таким тегом workflow не перезаписывает. Если остался неполный черновик, доведите его до готовности вручную или удалите его перед повтором задания. [GitHub CLI · gh release create](https://cli.github.com/manual/gh_release_create)

## Подпись установщиков

Без секретов Windows-установщик остаётся без Authenticode. На macOS применяется подпись ad hoc, в том числе для запуска на Apple Silicon. У системы может появиться предупреждение SmartScreen или Gatekeeper. Для распространения на macOS с подтверждённой личностью и стандартной проверкой Gatekeeper требуется Developer ID и нотарификация. [Подпись Windows в Tauri](https://v2.tauri.app/distribute/sign/windows/), [подпись macOS в Tauri](https://v2.tauri.app/distribute/sign/macos/)

**Windows.** Добавьте в **Settings → Secrets and variables → Actions** два секрета.

- `WINDOWS_PFX_BASE64` — файл PFX с сертификатом Authenticode и закрытым ключом, закодированный в Base64.
- `WINDOWS_PFX_PASSWORD` — пароль PFX.

При необходимости задайте переменную `WINDOWS_TIMESTAMP_URL` с адресом сервера RFC 3161. По умолчанию используется DigiCert. Tauri подписывает исполняемый файл оболочки и NSIS-установщик, а workflow проверяет подпись установщика. Для ключа на токене, HSM или в облачной службе вместо PFX потребуется настроить соответствующий сервис подписи. Наличие корректной подписи само по себе не гарантирует отсутствие предупреждений SmartScreen. [Подпись Windows в Tauri](https://v2.tauri.app/distribute/sign/windows/)

**macOS.** Нужны действующий сертификат **Developer ID Application**, платная учётная запись Apple Developer и ключ App Store Connect для нотарификации. Добавьте все шесть секретов.

- `APPLE_CERTIFICATE` — экспортированный сертификат и закрытый ключ в файле .p12, закодированном в Base64.
- `APPLE_CERTIFICATE_PASSWORD` — пароль .p12.
- `APPLE_SIGNING_IDENTITY` — полное имя сертификата, например `Developer ID Application: Example Company (TEAMID)`.
- `APPLE_API_ISSUER` — Issuer ID из App Store Connect.
- `APPLE_API_KEY` — Key ID.
- `APPLE_API_KEY_P8_BASE64` — файл .p8, закодированный в Base64.

Workflow подписывает нативные файлы .NET до упаковки и добавляет разрешения JIT только исполняемому файлу серверной части. Затем Tauri подписывает и отправляет приложение на нотарификацию. Workflow проверяет подписи приложения и образа и наличие билета нотарификации у приложения. Если задана только часть секретов для платформы, сборка завершится ошибкой. [Руководство Tauri по подписи macOS](https://v2.tauri.app/distribute/sign/macos/), [документация Microsoft по нотарификации .NET](https://learn.microsoft.com/en-us/dotnet/core/install/macos-notarization-issues)

## Загрузка и обновление

Авторизуйтесь в GitHub с доступом к закрытому репозиторию, откройте **Releases** и скачайте установщик для своей ОС и архитектуры вместе с файлом `.sha256`. Если доступен только запуск сборки, скачайте соответствующий архив из **Actions → Artifacts**. Закрытый выпуск доступен сотрудникам, которым выдали доступ к репозиторию. Пользователям с доступом только на чтение нужен опубликованный выпуск. [Доступ к GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)

Проверьте контрольную сумму в каталоге загрузки. На Windows выполните проверку в PowerShell.

```powershell
$file = 'CodeAtlas-windows-x64.exe'
$expected = ((Get-Content -LiteralPath "$file.sha256" -Raw) -split '\s+', 2)[0]
if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
  throw 'Контрольная сумма не совпадает'
}
```

На macOS подставьте имя фактически скачанного файла.

```sh
shasum -a 256 -c CodeAtlas-macos-arm64.dmg.sha256
```

На Windows запустите `.exe`. На macOS откройте `.dmg` и перенесите CodeAtlas в «Программы». Для обновления закройте CodeAtlas, скачайте и проверьте установщик нового выпуска, затем установите новую версию. Этот workflow распространяет обычные установщики. Автоматические обновления потребуют отдельной конфигурации Tauri Updater, подписанных обновлений и авторизованного сервиса загрузки для закрытых выпусков. Храните ключ подписи на стороне CI, а токены доступа к репозиторию — вне устанавливаемого приложения. [Tauri Updater](https://v2.tauri.app/plugin/updater/)
